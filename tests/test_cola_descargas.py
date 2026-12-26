"""Cola global de descargas: limite, dedupe, persistencia, cancel, retry y resume.

Todo OFFLINE: `YtDlpSource.download` hace `import yt_dlp` perezoso, asi que
alcanza con un doble en `sys.modules`. Los tests de la cola no pegan a red y
usan un `queue_path` y un `TEMP_DIR` temporales para no tocar los reales.

La mayoria corre `downloads.enqueue` dentro de un `asyncio.run` para que los
workers (asyncio.create_task) se ejecuten; los tests de comandos puros parchean
`_schedule` a no-op para dejar los items quietos en "queued".
"""
from __future__ import annotations

import asyncio
import json
import sys
import threading
import time
import types
from concurrent.futures import wait
from pathlib import Path

import pytest

from backend.app import downloads as d
from backend.app import ytdlp_source as ys
from backend.app.executors import STORAGE_EXECUTOR, STORAGE_WORKERS
from backend.app.models import Track


# --------------------------------------------------------------------- doble
class FakeYoutubeDL:
    """Doble de yt-dlp: escribe .part, llama a los hooks y deja el final.

    Cuenta concurrentes e inicios (para el limite y el FIFO), guarda los opts
    (para `continuedl`) y puede ejecutar `en_tick` en cada paso (para cancelar
    a mitad de bajada desde el progress hook).
    """

    DURACION = 0.06
    TICKS = 8
    activas = 0
    max_activas = 0
    inicios: list[str] = []
    opts_vistas: list[dict] = []
    en_tick = None
    fallar: BaseException | None = None
    escribir_partial = True

    def __init__(self, opts):
        self.opts = opts
        type(self).opts_vistas.append(opts)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def extract_info(self, url, download=True):
        tipo = type(self)
        tipo.activas += 1
        tipo.max_activas = max(tipo.max_activas, tipo.activas)
        tipo.inicios.append(self.opts["outtmpl"])
        try:
            home = Path(self.opts["paths"]["home"])
            home.mkdir(parents=True, exist_ok=True)
            rel = self.opts["outtmpl"].replace("%(ext)s", "mp3")
            final = home / rel
            if tipo.escribir_partial:
                (home / (rel + ".part")).write_bytes(b"parcial")
            for i in range(tipo.TICKS):
                if tipo.en_tick is not None:
                    tipo.en_tick(i)
                for hook in self.opts.get("progress_hooks", []):
                    hook({"status": "downloading",
                          "downloaded_bytes": i * 10,
                          "total_bytes": tipo.TICKS * 10})
                time.sleep(tipo.DURACION / tipo.TICKS)
            if tipo.fallar is not None:
                raise tipo.fallar
            final.write_bytes(b"final" + b"\x00" * 100)
            return {"filepath": str(final), "title": "Tema",
                    "uploader": "Artista", "duration": 10}
        finally:
            tipo.activas -= 1


def _modulo_falso() -> types.ModuleType:
    mod = types.ModuleType("yt_dlp")
    mod.YoutubeDL = FakeYoutubeDL
    return mod


def _limpiar_fake():
    for name, value in (("activas", 0), ("max_activas", 0), ("inicios", []),
                        ("opts_vistas", []), ("en_tick", None), ("fallar", None),
                        ("escribir_partial", True)):
        setattr(FakeYoutubeDL, name, value)
    ys._LOCKS_POR_RUTA.clear()


@pytest.fixture
def fake(monkeypatch):
    monkeypatch.setitem(sys.modules, "yt_dlp", _modulo_falso())
    _limpiar_fake()
    yield FakeYoutubeDL
    # Cerrar el loop no corta los hilos de yt-dlp: se esperan, para que no
    # sigan tocando los contadores en el test siguiente.
    limite = time.monotonic() + 5
    while FakeYoutubeDL.activas and time.monotonic() < limite:
        time.sleep(0.01)
    _limpiar_fake()


@pytest.fixture(autouse=True)
def _aislar(monkeypatch, tmp_path):
    """Cada test con cola, archivo y temp propios; activity vuelve a cero."""
    import backend.app.activity as act
    import backend.app.downloader as dl

    d.reset_for_tests()
    with act._lock:
        act._count = 0
        act._listeners = []
    monkeypatch.setattr(d, "queue_path", lambda: tmp_path / "cola.json")
    monkeypatch.setattr(dl, "TEMP_DIR", tmp_path / "temp")
    (tmp_path / "temp").mkdir(exist_ok=True)
    monkeypatch.setattr(ys, "RETRY_DELAYS_S", (0.0, 0.0))
    yield
    d.reset_for_tests()
    with act._lock:
        act._count = 0
        act._listeners = []


def spec(titulo: str, *, key: str | None = None) -> dict:
    t = Track(source="ytdlp", source_id="id-" + titulo, title=titulo,
              artist="Artista", extra={"webpage_url": "https://youtu.be/x"})
    payload = t.to_dict()
    payload.pop("downloadable", None)
    return {"source": "ytdlp", "track": payload, "fmt": "mp3", "media": "audio",
            "height": None, "query": None,
            "key_base": key or f"Artista/Artista - {titulo}"}


# -------------------------------------------------------------------- la cola
def test_limite_global_de_dos_y_fifo(fake, storage_temporal, tmp_path,
                                      monkeypatch):
    storage_temporal(tmp_path / "lib")
    # El turno se anota al entrar en la fase limitada, en el loop: entre dos
    # que corren a la vez, cual hilo arranca antes lo decide el sistema.
    turnos: list[str] = []
    descargar = ys.YtDlpSource.download

    async def anotar(self, track, *a, **kw):
        turnos.append(track.title)
        return await descargar(self, track, *a, **kw)

    monkeypatch.setattr(ys.YtDlpSource, "download", anotar)
    # Ninguna avanza hasta que haya dos a la vez: el maximo no depende de lo
    # que tarde en arrancar el segundo hilo.
    pareja = threading.Event()

    def esperar_pareja(i):
        if fake.activas >= 2:
            pareja.set()
        assert pareja.wait(5), "nunca hubo dos descargas a la vez"

    fake.en_tick = esperar_pareja

    async def correr():
        salida = d.enqueue([spec(f"Tema {i}") for i in range(5)])
        # La ultima encolada puede terminar antes que la anterior: todas.
        for item in salida:
            await d.wait_item(item["id"])

    asyncio.run(correr())

    assert fake.max_activas == 2
    # el semaforo es FIFO: arrancaron en el orden en que se encolaron
    assert turnos == [f"Tema {i}" for i in range(5)]
    assert all(it["status"] == "done" for it in d.get_items())


def test_dedupe_por_clave_salida(fake, storage_temporal, tmp_path):
    storage_temporal(tmp_path / "lib")

    async def correr():
        salida = d.enqueue([spec("Misma"), spec("Misma")])
        await d.wait_item(salida[0]["id"])
        return salida

    salida = asyncio.run(correr())
    assert salida[0]["id"] == salida[1]["id"]
    assert len(d.get_items()) == 1


def test_dedupe_no_fusiona_ytdlp_con_directa(monkeypatch):
    """Hallazgo 7 en la cola: igual clave de salida, distinta grabacion.

    Una directa y una de YouTube con el mismo artista y titulo no son el
    mismo item: se bajan las dos y al publicar se apartan con sufijo.
    Dos de yt-dlp con la misma clave si siguen fusionando, como antes.
    """
    monkeypatch.setattr(d, "_schedule", lambda jid: None)
    payload = Track(
        source="archive", source_id="gd1977", title="Misma",
        artist="Artista", extra={"filename": "01.mp3"}).to_dict()
    payload.pop("downloadable", None)
    directa = {"source": "archive", "track": payload, "fmt": "original",
               "media": "audio", "height": None, "query": None,
               "key_base": "Artista/Artista - Misma"}

    out_directa = d.enqueue([directa])
    out_yt = d.enqueue([spec("Misma")])
    out_yt_otra = d.enqueue([spec("Misma")])

    assert out_yt[0]["id"] != out_directa[0]["id"]
    assert out_yt_otra[0]["id"] == out_yt[0]["id"]
    assert len(d.get_items()) == 2


def test_persistencia_round_trip_reanuda_como_queued(fake):
    salida = d.enqueue([spec("Uno"), spec("Dos")])
    d._update(salida[0]["id"], status="downloading", phase="preparing")
    assert (d.queue_path()).is_file(), "save escribio el JSON"

    # simular un reinicio: se pierde la memoria, queda el archivo
    d.reset_for_tests()
    d.load()

    items = {it["id"]: it for it in d.get_items()}
    assert set(items) == {salida[0]["id"], salida[1]["id"]}
    assert all(it["status"] == "queued" for it in items.values())
    assert all(it["phase"] is None for it in items.values())


def test_descarta_terminados_viejos_al_cargar():
    salida = d.enqueue([spec("Viejo"), spec("Reciente")])
    with d._LOCK:
        d._QUEUE[salida[0]["id"]]["status"] = "done"
        d._QUEUE[salida[0]["id"]]["updated_at"] = time.time() - 25 * 3600
    d._save()

    d.reset_for_tests()
    d.load()
    ids = [it["id"] for it in d.get_items()]
    assert salida[0]["id"] not in ids
    assert salida[1]["id"] in ids


def test_cancelar_encolado(monkeypatch):
    monkeypatch.setattr(d, "_schedule", lambda jid: None)
    jid = d.enqueue([spec("En cola")])[0]["id"]
    assert d.get_item(jid)["status"] == "queued"

    assert d.cancel(jid)["status"] == "cancelled"
    assert d.get_item(jid)["status"] == "cancelled"
    with pytest.raises(d.AlreadyFinished):
        d.cancel(jid)
    with pytest.raises(d.NotFound):
        d.cancel("no-existe")


def test_cancelar_en_curso_para_el_hook_y_borra_el_parcial(fake, monkeypatch,
                                                           storage_temporal,
                                                           tmp_path):
    storage_temporal(tmp_path / "lib")
    estado: dict[str, str] = {}

    def en_tick(tick):
        if tick == 2 and estado:
            d.cancel(estado["jid"])

    fake.en_tick = en_tick

    async def correr():
        salida = d.enqueue([spec("Cancelar")])
        estado["jid"] = salida[0]["id"]
        await d.wait_item(estado["jid"])

    asyncio.run(correr())

    item = d.get_item(estado["jid"])
    assert item["status"] == "cancelled"
    work = ys.partial_dir_for("Artista/Artista - Cancelar")
    assert not work.exists(), "el parcial se borra al cancelar"


def test_retry_de_item_terminado(monkeypatch):
    monkeypatch.setattr(d, "_schedule", lambda jid: None)
    jid = d.enqueue([spec("Fallido")])[0]["id"]
    with d._LOCK:
        d._QUEUE[jid]["status"] = "error"
        d._QUEUE[jid]["error"] = "boom"

    salida = d.retry(jid)
    assert salida == {"id": jid, "key": "Artista/Artista - Fallido"}
    item = d.get_item(jid)
    assert item["status"] == "queued"
    assert item["error"] is None
    with pytest.raises(d.AlreadyFinished):
        d.retry(jid)


def test_cancelar_grupo(monkeypatch):
    monkeypatch.setattr(d, "_schedule", lambda jid: None)
    g1 = {"id": "g1", "title": "Grupo", "artwork_url": None}
    g2 = {"id": "g2", "title": "Otro", "artwork_url": None}
    a = d.enqueue([spec("A"), spec("B")], g1)
    b = d.enqueue([spec("C")], g2)

    assert d.cancel_group("g1") == 2
    assert all(d.get_item(x["id"])["status"] == "cancelled" for x in a)
    assert d.get_item(b[0]["id"])["status"] == "queued"
    assert d.cancel_group("g1") == 0, "no cancela dos veces"


def test_activity_balanceado_durante_todo_el_periodo_ocupado(monkeypatch):
    import backend.app.activity as act

    vistos: list[bool] = []
    act.add_listener(vistos.append)
    monkeypatch.setattr(d, "_schedule", lambda jid: None)

    salida = d.enqueue([spec("X"), spec("Y")])
    assert act.is_busy() is True
    assert vistos == [True], "un solo begin para toda la racha ocupada"
    d.cancel(salida[0]["id"])
    assert act.is_busy() is True
    d.cancel(salida[1]["id"])
    assert act.is_busy() is False
    assert vistos == [True, False]
    act.remove_listener(vistos.append)


# -------------------------------------------------------------------- rutas
def test_progress_responde_queued_mientras_espera(cliente, monkeypatch):
    monkeypatch.setattr(d, "_schedule", lambda jid: None)
    jid = d.enqueue([spec("Espera")])[0]["id"]

    r = cliente.get(f"/api/download/progress/{jid}")
    assert r.status_code == 200
    assert r.json()["job_id"] == jid
    assert r.json()["status"] == "queued"


def test_post_download_devuelve_job_id_y_wait(cliente, monkeypatch,
                                               storage_temporal, tmp_path):
    storage_temporal(tmp_path / "lib")
    monkeypatch.setenv("YTDLP_ENABLED", "1")
    monkeypatch.setitem(sys.modules, "yt_dlp", _modulo_falso())
    from backend.app.sources import _register_ytdlp
    _register_ytdlp()

    body = {"source": "ytdlp", "fmt": "mp3",
            "track": {"source": "ytdlp", "source_id": "1", "title": "Normal",
                      "artist": "Artista",
                      "extra": {"webpage_url": "https://youtu.be/x"}}}
    r = cliente.post("/api/download", json=body)
    assert r.status_code == 200
    datos = r.json()
    assert datos["ok"] is True and datos["source"] == "ytdlp"
    assert isinstance(datos["job_id"], str) and datos["job_id"] in ys.JOBS
    # el trabajo background termina y libera el contador
    deadline = time.time() + 5
    while (time.time() < deadline
           and d.get_item(datos["job_id"])["status"] not in d.FINISHED):
        time.sleep(0.02)

    body["track"]["title"] = "ConWait"
    r = cliente.post("/api/download?wait=1", json=body)
    assert r.status_code == 200
    datos = r.json()
    assert datos["ok"] is True and datos["job_id"]
    assert datos["key"].endswith(".mp3"), "wait devuelve el resultado completo"


def test_wait_vence_el_plazo_y_no_se_cuelga(cliente, monkeypatch, fake,
                                            storage_temporal, tmp_path):
    """P-backend-async-11: si el job tarda mas que `WAIT_ITEM_TIMEOUT_S`,
    `wait=1` no debe colgar la conexion para siempre: responde igual que sin
    wait (ok + job_id, sin resultado inventado) y la UI sigue el progreso por
    ese job_id, como ya hace para una descarga sin wait."""
    storage_temporal(tmp_path / "lib")
    monkeypatch.setattr(d, "WAIT_ITEM_TIMEOUT_S", 0.05)
    # Con monkeypatch: asignado a mano se quedaba para los tests siguientes.
    monkeypatch.setattr(fake, "DURACION", 0.6)
    monkeypatch.setenv("YTDLP_ENABLED", "1")
    monkeypatch.setitem(sys.modules, "yt_dlp", _modulo_falso())
    from backend.app.sources import _register_ytdlp
    _register_ytdlp()

    body = {"source": "ytdlp", "fmt": "mp3",
            "track": {"source": "ytdlp", "source_id": "2", "title": "Lenta",
                      "artist": "Artista",
                      "extra": {"webpage_url": "https://youtu.be/x"}}}

    t0 = time.time()
    r = cliente.post("/api/download?wait=1", json=body)
    tardo = time.time() - t0
    assert r.status_code == 200
    datos = r.json()
    assert datos["ok"] is True and datos["job_id"]
    assert "key" not in datos, "no debe inventar un resultado: el job sigue corriendo"
    assert tardo < 0.6, "la respuesta no debe esperar a que el job termine"

    deadline = time.time() + 5
    while (time.time() < deadline
           and d.get_item(datos["job_id"])["status"] not in d.FINISHED):
        time.sleep(0.02)
    assert d.get_item(datos["job_id"])["status"] == "done"


# ------------------------------------------------------------------- resume
def test_carpeta_estable_continuedl_y_borrado_al_terminar(fake, monkeypatch,
                                                          storage_temporal,
                                                          tmp_path):
    storage_temporal(tmp_path / "lib")
    key = "Artista/Artista - Resume"
    work = ys.partial_dir_for(key)
    assert ys.partial_dir_for(key) == work, "misma clave, misma carpeta"
    assert ys.partial_dir_for(key + " otra") != work
    assert work.parent == tmp_path / "temp"
    assert work.name.startswith("partial-")

    async def correr():
        salida = d.enqueue([spec("Resume", key=key)])
        await d.wait_item(salida[0]["id"])

    asyncio.run(correr())

    assert fake.opts_vistas[0]["continuedl"] is True
    assert not work.exists(), "se borra al terminar con exito"


def test_error_conserva_la_carpeta_para_el_reintento(fake, monkeypatch,
                                                     storage_temporal, tmp_path):
    storage_temporal(tmp_path / "lib")
    fake.fallar = RuntimeError("HTTP Error 503: Service Unavailable")
    key = "Artista/Artista - ErrorParcial"
    work = ys.partial_dir_for(key)

    async def correr():
        salida = d.enqueue([spec("ErrorParcial", key=key)])
        await d.wait_item(salida[0]["id"])
        return salida[0]["id"]

    jid = asyncio.run(correr())

    assert d.get_item(jid)["status"] == "error"
    assert work.is_dir(), "en error se conserva el .part para continuedl"
    assert any(p.name.endswith(".part") for p in work.iterdir())


def test_limpia_carpetas_parciales_viejas_al_arrancar(monkeypatch, tmp_path):
    import backend.app.downloader as dl

    temp = tmp_path / "temp"
    vieja = temp / "partial-vieja"
    fresca = temp / "partial-fresca"
    ajena = temp / "otra-carpeta"
    for carpeta in (vieja, fresca, ajena):
        carpeta.mkdir(parents=True)
    ahora = time.time()
    import os
    os.utime(vieja, (ahora - 25 * 3600, ahora - 25 * 3600))
    os.utime(fresca, (ahora, ahora))

    borradas = ys.cleanup_partials(now=ahora)

    assert borradas == 1
    assert not vieja.exists()
    assert fresca.exists() and ajena.exists(), "no toca las nuevas ni las ajenas"


def test_el_progreso_del_job_llega_al_item(monkeypatch):
    """GET /api/downloads lee el item: sin copiar `progress` mostraba 0 %."""
    monkeypatch.setattr(d, "_schedule", lambda jid: None)
    jid = d.enqueue([spec("Progreso")])[0]["id"]
    d._sync_from_job(jid, {"status": "downloading", "progress": 42.0})
    assert d.get_item(jid)["progress"] == 42.0


def test_un_aviso_tardio_no_deshace_la_cancelacion(monkeypatch):
    """El hook puede avisar progreso justo despues de cancelar."""
    monkeypatch.setattr(d, "_schedule", lambda jid: None)
    jid = d.enqueue([spec("Tardio")])[0]["id"]
    d.cancel(jid)
    d._sync_from_job(jid, {"status": "downloading", "phase": "downloading",
                           "progress": 50.0})
    assert d.get_item(jid)["status"] == "cancelled"
    d._sync_from_job(jid, {"status": "cancelled"})
    assert d.get_item(jid)["status"] == "cancelled"


# -------------------------------------------------- persistencia del progreso
def _item_con_job(monkeypatch):
    """Item quieto en cola + job 'downloading' para disparar el callback."""
    monkeypatch.setattr(d, "_schedule", lambda jid: None)
    jid = d.enqueue([spec("Progreso")])[0]["id"]
    ys.JOBS[jid] = {"status": "downloading", "phase": "downloading",
                    "progress": 1.0, "speed": None, "eta": None,
                    "title": "Progreso", "finished_at": None}
    return jid


def _reloj_y_guardados(monkeypatch):
    """Reloj falso para `downloads` y contador de `_save` (sin tocar el disco)."""
    ahora = [1000.0]

    class Reloj:
        @staticmethod
        def time():
            return ahora[0]

    monkeypatch.setattr(d, "time", Reloj)
    guardados: list[int] = []
    monkeypatch.setattr(d, "_save", lambda: guardados.append(1))
    return ahora, guardados


def test_varios_ticks_dentro_de_5s_no_reescriben_el_json(monkeypatch):
    jid = _item_con_job(monkeypatch)
    ahora, guardados = _reloj_y_guardados(monkeypatch)
    cb = d._progress_cb(jid)

    cb()  # primer tick: cambio de estado, guarda
    assert len(guardados) == 1
    ys.JOBS[jid]["progress"] = 50.0
    ahora[0] = 1001.1
    cb()  # avance en memoria, sin guardar
    assert d.get_item(jid)["progress"] == 50.0
    ahora[0] = 1002.2
    cb()
    ahora[0] = 1003.3
    cb()
    assert len(guardados) == 1, "los ticks dentro de 5s no tocan el JSON"


def test_cambio_de_status_o_phase_guarda_en_el_acto(monkeypatch):
    jid = _item_con_job(monkeypatch)
    ahora, guardados = _reloj_y_guardados(monkeypatch)
    cb = d._progress_cb(jid)

    cb()
    assert len(guardados) == 1
    ys.JOBS[jid]["phase"] = "converting"
    ahora[0] = 1000.5
    cb()  # el cambio de fase no espera ni al gate de 1s
    assert len(guardados) == 2, "el cambio de phase guarda sin esperar 5s"
    assert d.get_item(jid)["phase"] == "converting"


def test_tick_despues_de_5s_guarda(monkeypatch):
    jid = _item_con_job(monkeypatch)
    ahora, guardados = _reloj_y_guardados(monkeypatch)
    cb = d._progress_cb(jid)

    cb()  # guardado a t=1000
    ahora[0] = 1002.0
    cb()
    ahora[0] = 1003.0
    cb()
    assert len(guardados) == 1
    ahora[0] = 1000.0 + d.PROGRESS_SAVE_S + 0.1
    cb()
    assert len(guardados) == 2, "pasados 5s el tick vuelve a persistir"


# ------------------------------------------- red desconocida tras un reinicio
@pytest.fixture
def bajadas(monkeypatch):
    """Doble de la descarga: anota que items llegaron a pedir bytes."""
    llamadas: list[str] = []

    async def falso(self, track, fmt, **kw):
        llamadas.append(kw["job_id"])
        return {"key": None, "filename": "x.mp3"}

    monkeypatch.setattr(ys.YtDlpSource, "download", falso)
    monkeypatch.setattr(d, "NETWORK_CHECK_S", 0.01)
    return llamadas


def _vaciar_pool_de_storage() -> None:
    """Espera los guardados que dejo el test anterior: si corren tarde, pisan
    el archivo de este con la cola ya vacia."""
    barrera = threading.Barrier(STORAGE_WORKERS)
    wait([STORAGE_EXECUTOR.submit(barrera.wait, 5)
          for _ in range(STORAGE_WORKERS)])


def _cola_guardada(monkeypatch) -> str:
    """Deja un item en cola en disco y borra la memoria: un reinicio."""
    _vaciar_pool_de_storage()
    with monkeypatch.context() as m:
        m.setattr(d, "_schedule", lambda jid: None)
        jid = d.enqueue([spec("Pendiente")])[0]["id"]
    d.reset_for_tests()
    return jid


async def _hasta_fase(jid: str, fase: str, bajadas: list[str]) -> None:
    """Espera a que el item espere en `fase`; si en cambio baja, falla."""
    async def mirar():
        while d.get_item(jid)["phase"] != fase:
            assert bajadas == [], "arranco sin esperar la red"
            await asyncio.sleep(0.005)

    await asyncio.wait_for(mirar(), 5)


def test_android_no_reanuda_hasta_conocer_la_red(monkeypatch, bajadas):
    """«Solo Wi-Fi» y datos moviles: la cola recuperada no baja un byte."""
    monkeypatch.setenv("SPITIFO_PLATFORM", "android")
    jid = _cola_guardada(monkeypatch)

    async def correr():
        await d.load_async()
        await _hasta_fase(jid, "waiting_report", bajadas)
        d.set_network(type="cellular", online=True, wifi_only=True,
                      roaming_allowed=True)
        await _hasta_fase(jid, "waiting_wifi", bajadas)
        assert bajadas == []
        d.set_network(type="wifi")
        assert await d.wait_item(jid, timeout=5)

    asyncio.run(correr())
    assert bajadas == [jid]


def test_android_una_descarga_nueva_tambien_espera_el_informe(monkeypatch,
                                                             bajadas):
    """La UI puede encolar antes de informar; sin tipo de red no cuenta."""
    monkeypatch.setenv("SPITIFO_PLATFORM", "android")

    async def correr():
        jid = d.enqueue([spec("Nueva")])[0]["id"]
        await _hasta_fase(jid, "waiting_report", bajadas)
        d.set_network(wifi_only=False)
        assert d._network_wait() == "waiting_report"
        assert bajadas == []
        d.set_network(type="cellular", wifi_only=False)
        assert await d.wait_item(jid, timeout=5)
        return jid

    jid = asyncio.run(correr())
    assert bajadas == [jid]


def test_pc_reanuda_sin_esperar_ningun_informe(monkeypatch, bajadas):
    monkeypatch.delenv("SPITIFO_PLATFORM", raising=False)
    jid = _cola_guardada(monkeypatch)

    async def correr():
        await d.load_async()
        assert await d.wait_item(jid, timeout=5)

    asyncio.run(correr())
    assert bajadas == [jid]


def test_android_la_cola_retenida_no_cuenta_como_actividad(monkeypatch):
    """Proceso sin WebView: nadie informa, asi que no hay que levantar el
    servicio de descargas ni su wake lock, aunque haya mas items que huecos."""
    import backend.app.activity as act

    monkeypatch.setenv("SPITIFO_PLATFORM", "android")
    monkeypatch.setattr(d, "NETWORK_CHECK_S", 0.01)
    _vaciar_pool_de_storage()
    with monkeypatch.context() as m:
        m.setattr(d, "_schedule", lambda jid: None)
        ids = [x["id"] for x in d.enqueue(
            [spec(f"Retenida {n}") for n in range(d.MAX_NETWORK + 2)])]
    d.reset_for_tests()
    avisos: list[bool] = []
    act.add_listener(avisos.append)

    async def correr():
        soltar = asyncio.Event()

        async def falso(self, track, fmt, **kw):
            await soltar.wait()
            ys.get_job(kw["job_id"])["status"] = "done"
            return {"key": None, "filename": "x.mp3"}

        monkeypatch.setattr(ys.YtDlpSource, "download", falso)

        async def hasta(condicion):
            while not condicion():
                await asyncio.sleep(0.005)

        await d.load_async()
        await asyncio.wait_for(hasta(lambda: sum(
            it["phase"] == "waiting_report" for it in d.get_items())
            == d.MAX_NETWORK), 5)
        d.enqueue([spec("Otra")])
        assert avisos == []
        assert act._count == 0
        d.set_network(type="wifi")
        await asyncio.wait_for(hasta(lambda: act._count == 1), 5)
        soltar.set()
        for jid in ids:
            assert await d.wait_item(jid, timeout=5)
        await asyncio.wait_for(hasta(lambda: act._count == 0), 5)

    asyncio.run(correr())
    assert avisos == [True, False]


# ------------------------------------- el primer GET espera la recuperacion
def _con_lifespan(monkeypatch, load_async, prueba) -> None:
    """Corre `prueba(app, pedir)` dentro del lifespan, con `load_async` doble;
    `pedir()` lanza GET /api/downloads como tarea."""
    from backend.app import main

    monkeypatch.setenv("YTDLP_ENABLED", "0")
    monkeypatch.setattr(d, "load_async", load_async)

    async def correr():
        app = main.create_app()
        async with main.lifespan(app):
            peticion = types.SimpleNamespace(app=app)
            await prueba(app, lambda: asyncio.create_task(
                main.downloads_list(peticion)))

    asyncio.run(correr())


def _ids(respuesta) -> list[str]:
    return [it["id"] for it in json.loads(respuesta.body)["items"]]


def test_el_get_de_la_cola_espera_a_que_se_recupere(monkeypatch, bajadas):
    jid = _cola_guardada(monkeypatch)
    real = d.load_async
    puerta = asyncio.Event()

    async def lenta():
        await puerta.wait()
        await real()

    async def prueba(app, pedir):
        get = pedir()
        for _ in range(20):
            await asyncio.sleep(0)
        assert not get.done(), "contesto antes de recuperar la cola"
        puerta.set()
        assert _ids(await asyncio.wait_for(get, 30)) == [jid]
        assert await d.wait_item(jid, timeout=5)

    _con_lifespan(monkeypatch, lenta, prueba)


def test_una_recuperacion_fallida_no_retiene_el_get(monkeypatch):
    async def rota():
        raise RuntimeError("disco roto")

    async def prueba(app, pedir):
        await asyncio.wait_for(app.state.queue_recovered.wait(), 5)
        assert _ids(await pedir()) == []

    _con_lifespan(monkeypatch, rota, prueba)


def test_el_get_de_la_cola_no_espera_mas_que_el_tope(monkeypatch):
    from backend.app import main

    monkeypatch.setattr(main, "QUEUE_RECOVERY_WAIT_S", 0.01)
    nunca = asyncio.Event()

    async def colgada():
        await nunca.wait()

    async def prueba(app, pedir):
        assert _ids(await asyncio.wait_for(pedir(), 30)) == []
        assert not app.state.queue_recovered.is_set()
        # Agotado el tope una vez, los siguientes GET no vuelven a esperar.
        monkeypatch.setattr(main, "QUEUE_RECOVERY_WAIT_S", 30)
        assert _ids(await asyncio.wait_for(pedir(), 5)) == []
        nunca.set()

    _con_lifespan(monkeypatch, colgada, prueba)
