"""Extraccion adelantada (warm-up) de yt-dlp y su reuso en la descarga.

De los ~6 s de una descarga, ~3 s son la extraccion de yt-dlp. La UI la pide por
adelantado con POST /api/download/warm y `YtDlpSource.download` la reutiliza con
`process_ie_result`. OFFLINE: `yt_dlp` es un doble en `sys.modules`.
"""
from __future__ import annotations

import asyncio
import sys
import threading
import time
import types
from pathlib import Path

import pytest

from backend.app.models import Track

URL = "https://www.youtube.com/watch?v=abcdefghijk"


class YtDlpDoble:
    """Cuenta extracciones y descargas; puede fallar al bajar de lo adelantado."""

    extracciones = 0      # extract_info(download=False, process=False)
    bajadas_directas = 0  # extract_info(download=True)
    bajadas_cache = 0     # process_ie_result(raw, download=True)
    falla_cache = False
    #: Si es un Event, la extraccion completa no termina hasta que se suelte.
    cerrojo: threading.Event | None = None

    def __init__(self, opts):
        self.opts = opts

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def _bajar(self):
        destino = Path(self.opts["paths"]["home"]) / (
            self.opts["outtmpl"].replace("%(ext)s", "mp3"))
        destino.write_bytes(b"ID3\x03\x00\x00\x00\x00\x00\x00" + b"\x00" * 256)
        return {"filepath": str(destino), "title": "Yesterday",
                "uploader": "The Beatles", "duration": 125, "id": "abcdefghijk"}

    def extract_info(self, url, download=True, process=True):
        if not download:
            type(self).extracciones += 1
            if type(self).cerrojo is not None:
                assert type(self).cerrojo.wait(5)
            return {"id": "abcdefghijk", "title": "Yesterday", "formats": []}
        type(self).bajadas_directas += 1
        return self._bajar()

    def process_ie_result(self, raw, download=True):
        type(self).bajadas_cache += 1
        if type(self).falla_cache:
            raise RuntimeError("HTTP Error 403: Forbidden")
        return self._bajar()


@pytest.fixture
def yt(monkeypatch):
    mod = types.ModuleType("yt_dlp")
    mod.YoutubeDL = YtDlpDoble
    monkeypatch.setitem(sys.modules, "yt_dlp", mod)
    from backend.app import ytdlp_source as ys
    YtDlpDoble.extracciones = YtDlpDoble.bajadas_directas = 0
    YtDlpDoble.bajadas_cache = 0
    YtDlpDoble.falla_cache = False
    YtDlpDoble.cerrojo = None
    ys.clear_warm_cache()
    ys._WARM_TASKS.clear()
    ys._LOCKS_POR_RUTA.clear()
    yield YtDlpDoble
    ys.clear_warm_cache()
    ys._WARM_TASKS.clear()


def _track() -> Track:
    return Track(source="ytdlp", source_id="abcdefghijk", title="Yesterday",
                 artist="The Beatles", extra={"webpage_url": URL})


def _descargar(src, *, adelantar: bool):
    from backend.app import ytdlp_source as ys

    async def correr():
        if adelantar:
            assert ys.warm(URL) is True
        job = ys.new_job("Yesterday")
        res = await src.download(_track(), "mp3", job_id=job, query="yesterday")
        return res, ys.get_job(job)

    return asyncio.run(correr())


def test_la_descarga_reutiliza_la_extraccion_adelantada(yt, tmp_path, storage_temporal):
    from backend.app.ytdlp_source import YtDlpSource
    storage_temporal(tmp_path / "lib")
    res, job = _descargar(YtDlpSource(), adelantar=True)
    assert yt.extracciones == 1
    assert yt.bajadas_cache == 1
    assert yt.bajadas_directas == 0, "extrajo de nuevo en vez de reutilizar"
    assert res["key"].endswith("The Beatles - Yesterday.mp3")
    assert job["status"] == "done"
    assert job["phase"] == "saving"  # la ultima fase antes de terminar


def test_sin_adelantar_extrae_como_siempre(yt, tmp_path, storage_temporal):
    from backend.app.ytdlp_source import YtDlpSource
    storage_temporal(tmp_path / "lib")
    _descargar(YtDlpSource(), adelantar=False)
    assert yt.bajadas_cache == 0
    assert yt.bajadas_directas == 1


def test_si_falla_lo_adelantado_extrae_de_nuevo_y_termina(yt, tmp_path, storage_temporal):
    """Una URL de formato rechazada no puede tumbar el job."""
    from backend.app.ytdlp_source import YtDlpSource
    storage_temporal(tmp_path / "lib")
    yt.falla_cache = True
    res, job = _descargar(YtDlpSource(), adelantar=True)
    assert yt.bajadas_cache == 1
    assert yt.bajadas_directas == 1
    assert job["status"] == "done"
    assert res["key"].endswith(".mp3")


def test_la_extraccion_adelantada_se_usa_una_sola_vez(yt):
    from backend.app import ytdlp_source as ys
    ys._warm_put(URL, {"id": "x"})
    assert ys._warm_take(URL) == {"id": "x"}
    assert ys._warm_take(URL) is None


def test_la_extraccion_adelantada_caduca(yt):
    from backend.app import ytdlp_source as ys
    ys._warm_put(URL, {"id": "x"}, now=1000.0)
    assert ys._warm_get(URL, now=1000.0 + ys.WARM_TTL_S - 1) == {"id": "x"}
    assert ys._warm_get(URL, now=1000.0 + ys.WARM_TTL_S + 1) is None


def test_la_cache_esta_acotada(yt):
    from backend.app import ytdlp_source as ys
    for i in range(ys.WARM_MAX + 5):
        ys._warm_put(f"{URL}{i}", {"i": i}, now=float(i))
    assert len(ys._WARM) == ys.WARM_MAX
    assert ys._warm_get(f"{URL}0", now=10.0) is None  # se fue el mas viejo


# ------------------------------------------------------- POST /api/download/warm
@pytest.mark.parametrize("url", [
    "https://example.com/watch?v=abcdefghijk",
    "https://www.youtube.com/playlist?list=PL0123456789",
    "no es una url",
    None,
])
def test_warm_rechaza_lo_que_no_es_un_video_de_youtube(cliente, url):
    r = cliente.post("/api/download/warm", json={"url": url})
    assert r.status_code == 400


def test_warm_acepta_un_video_y_lo_pasa_canonico(cliente, monkeypatch):
    from backend.app import ytdlp_source as ys
    vistos = []
    monkeypatch.setattr(ys, "warm", lambda u, video=False: vistos.append(u) or True)
    r = cliente.post("/api/download/warm", json={"url": "https://youtu.be/abcdefghijk"})
    assert r.status_code in (202, 204)  # 204 si yt-dlp esta desactivado
    if r.status_code == 202:
        assert r.json() == {"warming": True}
        assert vistos == [URL]


@pytest.mark.parametrize("en_curso, guardada, codigo", [
    # Sin plazas la pista se pierde: un codigo de error hace que la UI repita.
    (["a", "b", "c"], False, 429),
    # Ya se esta extrayendo o ya esta guardada: no hay nada que repetir.
    ([URL, "b", "c"], False, 202),
    (["a", "b", "c"], True, 202),
])
def test_warm_avisa_cuando_lo_descarta_por_falta_de_plazas(
        cliente, monkeypatch, en_curso, guardada, codigo):
    from backend.app import ytdlp_source as ys
    from backend.app.main import BY_NAME
    monkeypatch.setattr(BY_NAME["ytdlp"], "available", lambda: True)
    monkeypatch.setattr(ys, "_WARM_TASKS", dict.fromkeys(en_curso))
    if guardada:
        ys._warm_put(URL, {"id": "x"})
    r = cliente.post("/api/download/warm", json={"url": URL})
    assert r.status_code == codigo
    assert r.json() == {"warming": False}


def test_sin_adelantar_un_audio_usa_la_extraccion_rapida(yt, tmp_path, storage_temporal, monkeypatch):
    from backend.app import stream
    from backend.app.ytdlp_source import YtDlpSource
    pedidas = []

    async def rapida(url):
        pedidas.append(url)
        return {"id": "abcdefghijk", "title": "Yesterday", "formats": [{"format_id": "251"}]}

    monkeypatch.setattr(stream, "fast_raw", rapida)
    storage_temporal(tmp_path / "lib")
    res, job = _descargar(YtDlpSource(), adelantar=False)
    assert pedidas == [URL]
    assert yt.bajadas_cache == 1
    assert yt.bajadas_directas == 0
    assert job["status"] == "done"


def test_si_la_extraccion_rapida_no_sirve_baja_como_siempre(yt, tmp_path, storage_temporal, monkeypatch):
    from backend.app import stream
    from backend.app.ytdlp_source import YtDlpSource

    async def rapida(url):
        return {"id": "abcdefghijk", "formats": [{"format_id": "251"}]}

    monkeypatch.setattr(stream, "fast_raw", rapida)
    yt.falla_cache = True
    storage_temporal(tmp_path / "lib")
    res, job = _descargar(YtDlpSource(), adelantar=False)
    assert yt.bajadas_cache == 1
    assert yt.bajadas_directas == 1
    assert job["status"] == "done"


def test_sin_visitor_en_memoria_no_hay_extraccion_rapida():
    from backend.app import stream
    stream.clear()
    assert asyncio.run(stream.fast_raw(URL)) is None


# ----------------------------------------------- import de yt_dlp en background
def test_ensure_yt_dlp_imported_no_bloquea_el_loop(monkeypatch):
    """Finding #3/#8 (search-latency, time-to-audio): `import yt_dlp` corre en
    un hilo (`asyncio.to_thread`), no en el loop: una busqueda/play que lo
    espera no congela al resto de la app mientras tanto."""
    from backend.app import ytdlp_source as ys

    llamadas = []

    def _import_lento():
        llamadas.append(1)
        time.sleep(0.2)

    monkeypatch.setattr(ys, "_import_yt_dlp_sync", _import_lento)
    ys._IMPORT_TASK = None
    try:
        async def correr():
            latidos = []

            async def latir():
                for _ in range(8):
                    latidos.append(1)
                    await asyncio.sleep(0.02)

            await asyncio.gather(ys.ensure_yt_dlp_imported(), latir())
            return latidos

        latidos = asyncio.run(correr())
    finally:
        ys._IMPORT_TASK = None

    assert llamadas == [1]
    # el loop sigue latiendo cada ~20ms mientras el import de 200ms corre
    # en un hilo aparte; si bloqueara el loop, latir() no completaria sus 8
    # vueltas antes de que el import (sincrono) termine.
    assert len(latidos) == 8


def test_ensure_yt_dlp_imported_una_sola_vez(monkeypatch):
    """El import se memoiza en la tarea, no hace falta nada mas: la segunda
    espera no vuelve a importar."""
    from backend.app import ytdlp_source as ys

    llamadas = []
    monkeypatch.setattr(ys, "_import_yt_dlp_sync", lambda: llamadas.append(1))
    ys._IMPORT_TASK = None
    try:
        async def correr():
            await ys.ensure_yt_dlp_imported()
            await ys.ensure_yt_dlp_imported()

        asyncio.run(correr())
    finally:
        ys._IMPORT_TASK = None

    assert llamadas == [1]


# ------------------------------------- el adelanto de audio va por la rapida
@pytest.fixture
def rapida(monkeypatch):
    """`stream.fast_raw` de doble: `.info` es lo que contesta (None = nada)."""
    from backend.app import stream

    estado = types.SimpleNamespace(
        pedidas=[], visitor="v",
        info={"id": "abcdefghijk", "title": "Yesterday",
              "formats": [{"format_id": "251"}]})

    async def fast_raw(url):
        estado.pedidas.append(url)
        if estado.visitor is None or estado.info is None:
            return None
        return dict(estado.info)

    monkeypatch.setattr(stream, "fast_raw", fast_raw)
    monkeypatch.setattr(stream, "cached_visitor", lambda: estado.visitor)
    return estado


def _bajar_tras(*adelantos, media="audio", antes=None):
    """Lanza los adelantos (`video=` de cada uno), `antes()` y descarga."""
    from backend.app import ytdlp_source as ys

    async def correr():
        for video in adelantos:
            assert ys.warm(URL, video=video) is True
            await ys._WARM_TASKS[URL]
        if antes is not None:
            await antes()
        job = ys.new_job("Yesterday")
        await ys.YtDlpSource().download(_track(), "mp3", job_id=job,
                                        query="yesterday", media=media)
        return ys.get_job(job)

    return asyncio.run(correr())


def _sin_miniatura(monkeypatch):
    from backend.app import ytdlp_source as ys

    async def nada(*a, **kw):
        return None

    monkeypatch.setattr(ys, "fetch_thumb", nada)


def test_adelantar_audio_no_arranca_la_extraccion_completa(yt, rapida, tmp_path, storage_temporal):
    storage_temporal(tmp_path / "lib")
    job = _bajar_tras(False)
    assert yt.extracciones == 0, "corrio la extraccion completa (y el reto de JS)"
    assert rapida.pedidas == [URL]
    assert yt.bajadas_cache == 1
    assert yt.bajadas_directas == 0
    assert job["status"] == "done"


def test_si_la_rapida_no_da_nada_adelanta_la_completa(yt, rapida, tmp_path, storage_temporal):
    storage_temporal(tmp_path / "lib")
    rapida.info = None
    job = _bajar_tras(False)
    assert yt.extracciones == 1
    assert yt.bajadas_cache == 1
    assert yt.bajadas_directas == 0
    assert rapida.pedidas == [URL], "la descarga no vuelve a probar la rapida"
    assert job["status"] == "done"


def test_adelantar_video_va_directo_a_la_completa(yt, rapida, tmp_path, storage_temporal, monkeypatch):
    _sin_miniatura(monkeypatch)
    storage_temporal(tmp_path / "lib")
    _bajar_tras(True, media="both")
    assert rapida.pedidas == []
    assert yt.extracciones == 1
    assert yt.bajadas_cache == 1
    assert yt.bajadas_directas == 0


@pytest.mark.parametrize("media", ["both", "video"])
def test_un_video_no_usa_la_extraccion_rapida(yt, rapida, tmp_path, storage_temporal, monkeypatch, media):
    from backend.app import ytdlp_source as ys
    _sin_miniatura(monkeypatch)
    storage_temporal(tmp_path / "lib")
    _bajar_tras(False, media=media)
    assert yt.bajadas_cache == 0
    assert yt.bajadas_directas == 1
    # La rapida sigue ahi para el audio de la misma cancion.
    assert ys._warm_get(URL) is not None


def test_adelantar_video_completa_una_rapida_ya_guardada(yt, rapida):
    from backend.app import ytdlp_source as ys

    async def correr():
        for video in (False, True):
            assert ys.warm(URL, video=video) is True
            await ys._WARM_TASKS[URL]
        assert ys.warm(URL) is False
        assert ys.warm(URL, video=True) is False

    asyncio.run(correr())
    assert yt.extracciones == 1
    assert ys._warm_get(URL, video=True) is not None


@pytest.mark.parametrize("sin_visitor", [False, True])
def test_el_audio_no_espera_una_completa_que_sigue_en_curso(
        yt, rapida, tmp_path, storage_temporal, sin_visitor):
    """La completa se lanzo para video, o sin visitor_data todavia."""
    from backend.app import ytdlp_source as ys
    storage_temporal(tmp_path / "lib")
    yt.cerrojo = threading.Event()

    async def correr():
        if sin_visitor:
            rapida.visitor = None
        assert ys.warm(URL, video=not sin_visitor) is True
        await asyncio.sleep(0.05)
        rapida.visitor = "v"
        job = ys.new_job("Yesterday")
        try:
            await asyncio.wait_for(ys.YtDlpSource().download(
                _track(), "mp3", job_id=job, query="yesterday"), 3)
            return URL in ys._WARM_TASKS, ys.get_job(job)
        finally:
            yt.cerrojo.set()
            tarea = ys._WARM_TASKS.get(URL)
            if tarea is not None:
                await tarea

    seguia, job = asyncio.run(correr())
    assert seguia, "la descarga espero a la extraccion completa"
    assert job["status"] == "done"
    assert yt.bajadas_cache == 1
    assert yt.bajadas_directas == 0
    assert not ys._WARM_SIN_RAPIDA


def test_si_la_rapida_no_contesta_el_audio_espera_la_de_video(yt, rapida, tmp_path, storage_temporal):
    from backend.app import ytdlp_source as ys
    storage_temporal(tmp_path / "lib")
    rapida.info = None
    yt.cerrojo = threading.Event()

    async def correr():
        assert ys.warm(URL, video=True) is True
        asyncio.get_running_loop().call_later(0.2, yt.cerrojo.set)
        job = ys.new_job("Yesterday")
        await ys.YtDlpSource().download(_track(), "mp3", job_id=job, query="yesterday")

    asyncio.run(correr())
    assert yt.extracciones == 1
    assert yt.bajadas_cache == 1
    assert yt.bajadas_directas == 0


def test_un_corte_durante_el_adelanto_no_guarda_nada(yt, rapida, monkeypatch):
    from backend.app import ytdlp_source as ys
    rapida.info = None

    def corte(url):
        raise OSError("Connection reset by peer")

    monkeypatch.setattr(ys, "_extract_raw", corte)

    async def correr():
        assert ys.warm(URL) is True
        return await ys.warmed_info(URL)

    assert asyncio.run(correr()) is None
    assert not ys._WARM and not ys._WARM_TASKS and not ys._WARM_SIN_RAPIDA


@pytest.mark.parametrize("cuerpo, video", [
    ({}, False), ({"media": "audio"}, False),
    ({"media": "both"}, True), ({"media": "video"}, True),
])
def test_warm_sabe_si_se_va_a_bajar_video(cliente, monkeypatch, cuerpo, video):
    from backend.app import ytdlp_source as ys
    from backend.app.main import BY_NAME
    monkeypatch.setattr(BY_NAME["ytdlp"], "available", lambda: True)
    vistos = []
    monkeypatch.setattr(ys, "warm", lambda u, video=False: vistos.append(video) or True)
    r = cliente.post("/api/download/warm", json={"url": URL, **cuerpo})
    assert r.status_code == 202
    assert vistos == [video]
