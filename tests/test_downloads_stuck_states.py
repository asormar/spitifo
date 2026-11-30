"""La cola no se queda en curso ni pisa el estado de otro intento (X13, X16).

Todo OFFLINE (FakeDrive, storage local temporal, yt-dlp doble) y sin `sleep`:
el orden de las carreras lo fuerzan eventos.
"""
from __future__ import annotations

import asyncio
import sys
import threading
from pathlib import Path

import pytest

from backend.app import downloads
from backend.app import ytdlp_source as ys
from test_downloads_pipeline import (  # noqa: F401  (fixtures)
    _BASE, _YtDlpDoble, _medios, _numb, _numb_con_portadas, _origen, nube,
    ytdlp)

_AUDIO = f"{_BASE}.m4a"


@pytest.fixture
def local(ytdlp, monkeypatch):
    """La cola completa sobre la biblioteca local: audio y dos portadas."""
    from backend.app import covers

    async def portada(client, url):
        return b"\xff\xd8\xff\xe0" + b"\x00" * 40

    monkeypatch.setattr(covers, "_get", portada)
    monkeypatch.setattr(downloads, "_save", lambda: None)
    return ytdlp


def _spec(portadas: bool = True, **track) -> dict:
    t = _numb_con_portadas() if portadas else _numb()
    datos = t.to_dict()
    datos.update(track)
    return {"source": "itunes" if portadas else "ytdlp", "track": datos,
            "fmt": "original", "media": "audio", "key_base": _BASE}


def _encolar(portadas: bool = True, group: dict | None = None,
             **track) -> str:
    (item,) = downloads.enqueue([_spec(portadas, **track)], group)
    return item["id"]


def _estados(item_id: str) -> tuple[str, str]:
    return (downloads.get_item(item_id)["status"],
            ys.get_job(item_id)["status"])


def _correr(item_id: str) -> tuple[str, str]:
    asyncio.run(downloads._worker(item_id))
    return _estados(item_id)


def _claves(storage) -> list[str]:
    return sorted(f.key for f in storage.list())


# ------------------------------------------------------------ X13: sin salida
@pytest.mark.parametrize("donde", ["local", "nube"])
def test_x13_subida_sin_portadas_que_falla_queda_en_error(donde, request,
                                                          monkeypatch):
    fix = request.getfixturevalue(donde)
    storage = fix if donde == "local" else fix.storage

    def put_files(items, **kw):
        assert len(items) == 1, "sin portadas"
        raise RuntimeError("sin red al subir")

    monkeypatch.setattr(storage, "put_files", put_files)

    assert _correr(_encolar(portadas=False)) == ("error", "error")


def test_x13_pista_sin_url_queda_en_error(local):
    item_id = _encolar(portadas=False, extra={})

    assert _correr(item_id) == ("error", "error")


def test_x13_carpeta_de_trabajo_que_no_se_crea_queda_en_error(
        local, monkeypatch, tmp_path):
    estorbo = tmp_path / "estorbo"
    estorbo.write_bytes(b"")
    monkeypatch.setattr(ys, "partial_dir_for", lambda key: estorbo / "x")

    assert _correr(_encolar()) == ("error", "error")


def test_x13_cancelada_antes_de_empezar_cierra_su_job(local, monkeypatch):
    ids: list[str] = []
    monkeypatch.setattr(downloads, "_group_batch_enter",
                        lambda grupo: downloads.cancel(ids[0]) and None)
    ids.append(_encolar(group={"id": "g1"}))

    assert _correr(ids[0]) == ("cancelled", "cancelled")


def test_x13_un_apagado_a_media_descarga_deja_el_item_para_reanudar(
        local, monkeypatch):
    async def apagado(self, *a, **kw):
        raise asyncio.CancelledError()

    monkeypatch.setattr(ys.YtDlpSource, "download", apagado)

    estado, _job = _correr(_encolar())

    assert estado in downloads.BUSY_STATES


# ----------------------------------- X13: «Descargado» sin el audio nuevo
@pytest.mark.parametrize("queda", ["viejo", "a-medias"])
def test_x13_local_audio_que_no_se_movio_no_se_da_por_bueno(
        queda, local, monkeypatch, tmp_path):
    local.put_files([(_AUDIO, _origen(tmp_path, _AUDIO, b"viejo"))])
    real = local.put_file

    def put_file(key, src):
        if key != _AUDIO:
            return real(key, src)
        if queda == "a-medias":
            (local.root / key).write_bytes(Path(src).read_bytes()[:20])
        raise OSError("disco lleno")

    monkeypatch.setattr(local, "put_file", put_file)

    assert _correr(_encolar()) == ("error", "error")


def test_x13_nube_audio_que_no_subio_no_se_da_por_bueno(nube, monkeypatch,
                                                        tmp_path):
    nube.storage.put_files([(_AUDIO, _origen(tmp_path, _AUDIO, b"viejo"))],
                           journal=True)
    real = nube.storage._upload

    def subir(key, *args):
        if key == _AUDIO:
            raise OSError("se cayo la red")
        return real(key, *args)

    monkeypatch.setattr(nube.storage, "_upload", subir)

    assert _correr(_encolar()) == ("error", "error")


@pytest.mark.parametrize("donde", ["local", "nube"])
def test_x13_si_solo_fallan_las_portadas_la_descarga_vale(donde, request,
                                                          monkeypatch):
    fix = request.getfixturevalue(donde)
    storage = fix if donde == "local" else fix.storage
    nombre = "put_file" if donde == "local" else "_upload"
    real = getattr(storage, nombre)

    def solo_audio(key, *args):
        if key.endswith(".jpg"):
            raise OSError("portada rota")
        return real(key, *args)

    monkeypatch.setattr(storage, nombre, solo_audio)

    assert _correr(_encolar()) == ("done", "done")
    assert _claves(storage) == [_AUDIO]


# --------------------------------------- X16b: cancelar mientras se mueve
@pytest.mark.parametrize("cual", [1, 3], ids=["tras-el-audio",
                                              "tras-el-ultimo"])
def test_x16_local_cancelar_mientras_se_mueve_no_deja_nada(cual, local,
                                                           monkeypatch):
    item_id = _encolar()
    movidos: list[str] = []
    real = local.put_file

    def put_file(key, src):
        out = real(key, src)
        movidos.append(key)
        if len(movidos) == cual:
            downloads.cancel(item_id)
        return out

    monkeypatch.setattr(local, "put_file", put_file)

    assert _correr(item_id) == ("cancelled", "cancelled")
    assert len(movidos) == cual, "se corta entre archivos"
    assert _claves(local) == []


def test_x16_local_cancelar_justo_antes_de_mover_no_toca_lo_que_habia(
        local, monkeypatch, tmp_path):
    local.put_files([(_AUDIO, _origen(tmp_path, _AUDIO, b"viejo"))])
    item_id = _encolar()
    real = local.put_files

    def put_files(items, **kw):
        downloads.cancel(item_id)
        return real(items, **kw)

    monkeypatch.setattr(local, "put_files", put_files)

    assert _correr(item_id) == ("cancelled", "cancelled")
    assert (local.root / _AUDIO).read_bytes() == b"viejo"
    assert _claves(local) == [_AUDIO]


def test_x16_local_cancelar_al_pisar_no_borra_la_clave_que_ya_estaba(
        local, monkeypatch, tmp_path):
    local.put_files([(_AUDIO, _origen(tmp_path, _AUDIO, b"viejo"))])
    item_id = _encolar()
    real = local.put_file

    def put_file(key, src):
        out = real(key, src)
        downloads.cancel(item_id)
        return out

    monkeypatch.setattr(local, "put_file", put_file)

    assert _correr(item_id) == ("cancelled", "cancelled")
    assert _claves(local) == [_AUDIO]


def test_x16_local_si_no_se_puede_quitar_lo_movido_se_conserva(local,
                                                              monkeypatch):
    item_id = _encolar()
    real = local.put_file

    def put_file(key, src):
        out = real(key, src)
        downloads.cancel(item_id)
        return out

    def sin_borrar(key):
        raise PermissionError("el sistema no dejo borrar")

    monkeypatch.setattr(local, "put_file", put_file)
    monkeypatch.setattr(local, "delete", sin_borrar)

    assert _correr(item_id) == ("cancelled", "cancelled")
    assert _claves(local) == [_AUDIO]


# ---------------------------------- X16a: reintentar con el viejo cerrandose
class _Compuerta:
    """Detiene la N-esima llegada hasta que el test la suelte."""

    def __init__(self, n: int = 2) -> None:
        self.dentro = [threading.Event() for _ in range(n)]
        self.suelta = [threading.Event() for _ in range(n)]
        self._llegadas = 0
        self._lock = threading.Lock()

    def pasar(self) -> None:
        with self._lock:
            i = self._llegadas
            self._llegadas += 1
        if i >= len(self.dentro):
            return
        self.dentro[i].set()
        assert self.suelta[i].wait(10), "el test no solto el intento"

    async def llego(self, i: int) -> None:
        assert await asyncio.to_thread(self.dentro[i].wait, 10), (
            f"el intento {i} no llego")

    def abrir(self) -> None:
        for ev in self.suelta:
            ev.set()


def _tarea_nueva(antes: set) -> asyncio.Task:
    (tarea,) = downloads._BG_TASKS - antes - {downloads._COMPACTOR}
    return tarea


def _correr_carrera(guion, compuerta: _Compuerta) -> None:
    async def envuelto():
        try:
            await guion()
        finally:
            compuerta.abrir()
            while pendientes := {t for t in downloads._BG_TASKS
                                 if t is not downloads._COMPACTOR
                                 and not t.done()}:
                await asyncio.wait(pendientes)

    asyncio.run(envuelto())


async def _cancelar_y_reintentar(compuerta: _Compuerta):
    """Intento viejo detenido, cancelado y reintentado: (id, viejo, nuevo)."""
    antes = set(downloads._BG_TASKS)
    item_id = _encolar()
    viejo = _tarea_nueva(antes)
    await compuerta.llego(0)
    downloads.cancel(item_id)
    antes = set(downloads._BG_TASKS)
    downloads.retry(item_id)
    return item_id, viejo, _tarea_nueva(antes)


def _detener_en_tags(monkeypatch) -> _Compuerta:
    from backend.app import downloader as dl
    compuerta = _Compuerta()
    real = dl._write_tags

    def tags(path, track):
        real(path, track)
        compuerta.pasar()

    monkeypatch.setattr(dl, "_write_tags", tags)
    return compuerta


def test_x16_el_viejo_al_cerrarse_no_pisa_al_nuevo(local, monkeypatch):
    compuerta = _detener_en_tags(monkeypatch)

    async def guion():
        item_id, viejo, nuevo = await _cancelar_y_reintentar(compuerta)
        evento = downloads._CANCELS[item_id]
        compuerta.suelta[0].set()
        await viejo
        await compuerta.llego(1)

        estado, job = _estados(item_id)
        assert estado in downloads.ACTIVE
        assert job != "cancelled"
        assert downloads._CANCELS.get(item_id) is evento
        assert not downloads._DONE[item_id].is_set()

        compuerta.suelta[1].set()
        await nuevo
        assert _estados(item_id) == ("done", "done")

    _correr_carrera(guion, compuerta)


def test_x16_el_reintento_se_sigue_pudiendo_cancelar(local, monkeypatch):
    compuerta = _detener_en_tags(monkeypatch)

    async def guion():
        item_id, viejo, nuevo = await _cancelar_y_reintentar(compuerta)
        compuerta.suelta[0].set()
        await viejo
        await compuerta.llego(1)
        # Si el viejo lo dejo en estado final, cancelar ya no se puede.
        downloads.cancel(item_id)
        compuerta.suelta[1].set()
        await nuevo
        assert _estados(item_id) == ("cancelled", "cancelled")
        assert _claves(local) == []

    _correr_carrera(guion, compuerta)


def test_x16_los_avisos_tardios_del_viejo_no_llegan_al_nuevo(local,
                                                             monkeypatch):
    """El postprocesador no mira la cancelacion: su aviso llega igual."""
    compuerta = _Compuerta(1)
    avisado = threading.Event()
    seguir = threading.Event()

    class Doble(_YtDlpDoble):
        def extract_info(self, url, download=True):
            info = super().extract_info(url, download)
            compuerta.pasar()
            for hook in self.opts["postprocessor_hooks"]:
                hook({"status": "started"})
            avisado.set()
            assert seguir.wait(10)
            return info

    monkeypatch.setattr(sys.modules["yt_dlp"], "YoutubeDL", Doble)

    async def guion():
        item_id, viejo, _nuevo = await _cancelar_y_reintentar(compuerta)
        # El nuevo espera el lock de la clave, que aun es del viejo.
        compuerta.suelta[0].set()
        try:
            assert await asyncio.to_thread(avisado.wait, 10)
            estado, job = _estados(item_id)
            assert "processing" not in (estado, job)
            assert downloads.get_item(item_id)["phase"] != "converting"
        finally:
            seguir.set()
        await viejo

    _correr_carrera(guion, compuerta)


def test_x16_un_exito_tardio_del_viejo_no_da_por_hecho_al_nuevo(
        local, monkeypatch):
    """El viejo ya habia pasado el punto de no retorno."""
    compuerta = _Compuerta()
    real = local.save_fileinfo

    def ficha(*args):
        compuerta.pasar()
        return real(*args)

    monkeypatch.setattr(local, "save_fileinfo", ficha)

    async def guion():
        item_id, viejo, nuevo = await _cancelar_y_reintentar(compuerta)
        compuerta.suelta[0].set()
        await viejo
        await compuerta.llego(1)
        item = downloads.get_item(item_id)
        assert item["status"] in downloads.ACTIVE
        assert item["result"] is None and item["key"] is None
        assert not downloads._DONE[item_id].is_set()
        compuerta.suelta[1].set()
        await nuevo
        assert downloads.get_item(item_id)["status"] == "done"

    _correr_carrera(guion, compuerta)


def test_x16_reintentar_un_error_que_aun_corre_no_lo_pisa(local, monkeypatch):
    """El aviso de error de yt-dlp pone la fila en error antes de que el
    intento termine: «Reintentar» ya se puede pulsar."""
    compuerta = _Compuerta()
    monkeypatch.setattr(ys, "RETRY_DELAYS_S", ())
    intentos: list[int] = []

    class Doble(_YtDlpDoble):
        def extract_info(self, url, download=True):
            intentos.append(1)
            if len(intentos) == 1:
                for hook in self.opts["progress_hooks"]:
                    hook({"status": "error"})
                compuerta.pasar()
                raise RuntimeError("HTTP Error 404")
            compuerta.pasar()
            return super().extract_info(url, download)

    monkeypatch.setattr(sys.modules["yt_dlp"], "YoutubeDL", Doble)

    async def guion():
        antes = set(downloads._BG_TASKS)
        item_id = _encolar()
        viejo = _tarea_nueva(antes)
        await compuerta.llego(0)
        assert downloads.get_item(item_id)["status"] == "error"
        antes = set(downloads._BG_TASKS)
        downloads.retry(item_id)
        nuevo = _tarea_nueva(antes)
        compuerta.suelta[0].set()
        await viejo
        await compuerta.llego(1)
        estado, job = _estados(item_id)
        assert estado in downloads.ACTIVE
        assert job != "error"
        assert downloads.get_item(item_id)["error"] is None
        compuerta.suelta[1].set()
        await nuevo
        assert _estados(item_id) == ("done", "done")

    _correr_carrera(guion, compuerta)


def _contar_descargas(monkeypatch) -> list[str]:
    llamadas: list[str] = []

    async def download(self, track, fmt, *, job_id=None, **kw):
        llamadas.append(job_id)
        ys._finish(job_id, status="done")
        return {}

    monkeypatch.setattr(ys.YtDlpSource, "download", download)
    return llamadas


def test_x16_cancelada_esperando_hueco_no_vuelve_a_bajando(local,
                                                           monkeypatch):
    monkeypatch.setattr(downloads, "MAX_NETWORK", 1)
    llamadas = _contar_descargas(monkeypatch)

    async def correr():
        hueco = downloads._semaphore("network")
        await hueco.acquire()
        antes = set(downloads._BG_TASKS)
        item_id = _encolar()
        tarea = _tarea_nueva(antes)
        await asyncio.sleep(0)  # el worker queda esperando el hueco
        downloads.cancel(item_id)
        hueco.release()
        await tarea
        assert llamadas == []
        assert _estados(item_id) == ("cancelled", "cancelled")

    asyncio.run(correr())


def test_x16_reintentar_lo_que_esperaba_hueco_lo_baja_una_vez(local,
                                                             monkeypatch):
    monkeypatch.setattr(downloads, "MAX_NETWORK", 1)
    llamadas = _contar_descargas(monkeypatch)

    async def correr():
        hueco = downloads._semaphore("network")
        await hueco.acquire()
        antes = set(downloads._BG_TASKS)
        item_id = _encolar()
        viejo = _tarea_nueva(antes)
        await asyncio.sleep(0)
        downloads.cancel(item_id)
        antes = set(downloads._BG_TASKS)
        downloads.retry(item_id)
        nuevo = _tarea_nueva(antes)
        hueco.release()
        await asyncio.gather(viejo, nuevo)
        assert llamadas == [item_id]

    asyncio.run(correr())


def test_x16_un_avance_que_llega_con_la_cancelacion_no_la_pisa(local,
                                                              monkeypatch):
    item_id = _encolar()  # sin loop: no arranca ningun worker
    real = downloads._update

    def update(*args, **kw):
        # La cancelacion entra justo antes de escribir el avance.
        downloads.cancel(item_id)
        return real(*args, **kw)

    monkeypatch.setattr(downloads, "_update", update)
    downloads._sync_from_job(
        item_id, {"status": "downloading", "phase": "downloading"})

    assert downloads.get_item(item_id)["status"] == "cancelled"
