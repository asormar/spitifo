"""Las esperas que quedaban antes del primer `/api/library`.

- El recorrido de la carpeta (`fast_signature`) no puede retrasar la primera
  respuesta cuando hay instantanea guardada (P-cold-start-1).
- La comprobacion del zip de yt-dlp va despues de la primera biblioteca
  (P-cold-start-4).
- `httpx` y el conector de Drive no se importan al arrancar con la biblioteca
  local, y construir Drive no retrasa el READY (P-cold-start-5).
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import subprocess
import sys
import threading
import time
import zipfile
from pathlib import Path

import pytest
from starlette.testclient import TestClient

from backend.app import main
from backend.app.cloud.settings import set_active_storage
from backend.app.storage import reset_storage, set_storage
from backend.app.storage.local import LocalStorage

RAIZ = Path(__file__).resolve().parents[1]


@pytest.fixture
def library(tmp_path):
    root = tmp_path / "lib"
    (root / "A").mkdir(parents=True)
    (root / "A" / "a.mp3").write_bytes(b"x" * 8)
    set_storage(LocalStorage(root, device_id="d1"))
    try:
        yield root
    finally:
        set_storage(None)


def _guardar_instantanea() -> None:
    with TestClient(main.create_app()) as c:
        assert _hasta_final(c).json()["count"] == 1


def _recorrido_lento(monkeypatch, segundos: float = 1.0) -> list[float]:
    real = LocalStorage._scan_files
    recorridos: list[float] = []

    def lento(self):
        recorridos.append(time.monotonic())
        time.sleep(segundos)
        return real(self)

    monkeypatch.setattr(LocalStorage, "_scan_files", lento)
    return recorridos


def _hasta_final(c, segundos: float = 10.0):
    """Repite como el frontend hasta una respuesta sin marca de pendiente."""
    limite = time.monotonic() + segundos
    while True:
        respuesta = c.get("/api/library")
        if main.LIBRARY_PENDING_HEADER not in respuesta.headers:
            return respuesta
        assert time.monotonic() < limite, "la biblioteca quedo pendiente"
        time.sleep(0.05)


class _SinFirma:
    """Un storage sin firma barata, como Drive."""

    def __init__(self, real):
        self._real = real

    def __getattr__(self, nombre):
        if nombre == "fast_signature":
            raise AttributeError(nombre)
        return getattr(self._real, nombre)


# ------------------------------------------------------------- P-cold-start-1
def test_sin_instantanea_la_respuesta_espera_al_escaneo(library, monkeypatch):
    """Un `files: []` pendiente se pintaria como biblioteca vacia: sin nada que
    ensenar, la respuesta llega cuando hay canciones. Tambien la del segundo
    pedido que llega con ese escaneo en marcha."""
    escaneos: list = []
    real = main.library_scan

    def lento(storage):
        escaneos.append(storage)
        time.sleep(0.8)  # mas que el plazo de la primera respuesta
        return real(storage)

    monkeypatch.setattr(main, "library_scan", lento)

    with TestClient(main.create_app()) as c:
        respuestas: list = []
        hilos = [threading.Thread(
            target=lambda: respuestas.append(c.get("/api/library")))
            for _ in range(2)]
        for hilo in hilos:
            hilo.start()
        for hilo in hilos:
            hilo.join(10)

    assert [r.json()["count"] for r in respuestas] == [1, 1]
    for respuesta in respuestas:
        assert main.LIBRARY_PENDING_HEADER not in respuesta.headers
    assert len(escaneos) == 1, f"{len(escaneos)} escaneos"


def test_sin_instantanea_un_escaneo_roto_no_se_sirve_como_vacia(library,
                                                                monkeypatch):
    def roto(storage):
        time.sleep(0.5)
        raise OSError("disco roto")

    monkeypatch.setattr(main, "library_scan", roto)

    with TestClient(main.create_app(), raise_server_exceptions=False) as c:
        assert c.get("/api/library").status_code == 500


def test_sin_instantanea_un_escaneo_roto_se_reintenta_como_mucho_una_vez(
        library, monkeypatch):
    escaneos: list = []

    def roto(storage):
        escaneos.append(storage)
        time.sleep(0.2)
        raise OSError("disco roto")

    monkeypatch.setattr(main, "library_scan", roto)

    with TestClient(main.create_app(), raise_server_exceptions=False) as c:
        assert c.get("/api/library").status_code == 500
        assert 1 <= len(escaneos) <= 2, f"{len(escaneos)} escaneos"
        # "Reintentar" vuelve a escanear.
        antes = len(escaneos)
        assert c.get("/api/library").status_code == 500
        assert len(escaneos) == antes + 1, f"{len(escaneos) - antes} escaneos"


def test_sin_instantanea_el_reintento_que_sale_bien_contesta(library,
                                                             monkeypatch):
    escaneos: list = []
    real = main.library_scan

    def falla_una_vez(storage):
        escaneos.append(storage)
        time.sleep(0.4)  # el pedido llega con este en marcha
        if len(escaneos) == 1:
            raise OSError("disco roto")
        return real(storage)

    monkeypatch.setattr(main, "library_scan", falla_una_vez)

    with TestClient(main.create_app(), raise_server_exceptions=False) as c:
        respuesta = c.get("/api/library")

    assert (respuesta.status_code, respuesta.json()["count"]) == (200, 1)
    assert len(escaneos) == 2, f"{len(escaneos)} escaneos"


# ------------------------------------------------------- instantanea sin nada
def _guardar_instantanea_vacia(library: Path) -> None:
    (library / "A" / "a.mp3").unlink()
    with TestClient(main.create_app()) as c:
        assert _hasta_final(c).json()["count"] == 0


def _escaneo_lento(monkeypatch, segundos: float = 0.8) -> list:
    escaneos: list = []
    real = main.library_scan

    def lento(storage):
        escaneos.append(storage)
        time.sleep(segundos)  # mas que el plazo de la primera respuesta
        return real(storage)

    monkeypatch.setattr(main, "library_scan", lento)
    return escaneos


def test_una_instantanea_vacia_espera_al_escaneo(library, monkeypatch):
    """Guardada con cero canciones es como no tener ninguna: servirla pendiente
    pintaria la biblioteca vacia con canciones ya en la carpeta."""
    _guardar_instantanea_vacia(library)
    (library / "A" / "b.mp3").write_bytes(b"y" * 8)
    escaneos = _escaneo_lento(monkeypatch)

    with TestClient(main.create_app()) as c:
        primera = c.get("/api/library")

    assert primera.json()["count"] == 1
    assert main.LIBRARY_PENDING_HEADER not in primera.headers
    assert len(escaneos) == 1, f"{len(escaneos)} escaneos"


def test_con_la_app_abierta_lo_nuevo_en_una_carpeta_vacia_se_espera(
        library, monkeypatch):
    (library / "A" / "a.mp3").unlink()
    with TestClient(main.create_app()) as c:
        assert _hasta_final(c).json()["count"] == 0
        _escaneo_lento(monkeypatch)
        (library / "A" / "b.mp3").write_bytes(b"y" * 8)
        siguiente = c.get("/api/library")

    assert siguiente.json()["count"] == 1
    assert main.LIBRARY_PENDING_HEADER not in siguiente.headers


def test_una_biblioteca_vacia_de_verdad_contesta_sin_esperas_extra(
        library, monkeypatch):
    """La primera vez contesta vacia al terminar el escaneo; despues, sin
    cambios, contesta sin escanear y sin marca de pendiente."""
    (library / "A" / "a.mp3").unlink()
    escaneos = _escaneo_lento(monkeypatch)

    with TestClient(main.create_app()) as c:
        primera = c.get("/api/library")
    assert primera.json()["count"] == 0
    assert main.LIBRARY_PENDING_HEADER not in primera.headers
    assert len(escaneos) == 1, f"{len(escaneos)} escaneos"

    with TestClient(main.create_app()) as c:
        for _ in range(2):  # al abrir y en la siguiente recarga
            antes = time.monotonic()
            otra = c.get("/api/library")
            tardo = time.monotonic() - antes
            assert otra.json()["count"] == 0
            assert main.LIBRARY_PENDING_HEADER not in otra.headers
            assert tardo < 0.5, f"{tardo:.2f} s"
    assert len(escaneos) == 1, f"{len(escaneos)} escaneos"


def test_una_instantanea_vacia_con_el_escaneo_roto_da_error(library,
                                                            monkeypatch):
    _guardar_instantanea_vacia(library)
    (library / "A" / "b.mp3").write_bytes(b"y" * 8)
    escaneos: list = []

    def roto(storage):
        escaneos.append(storage)
        time.sleep(0.4)
        raise OSError("disco roto")

    monkeypatch.setattr(main, "library_scan", roto)

    with TestClient(main.create_app(), raise_server_exceptions=False) as c:
        assert c.get("/api/library").status_code == 500
    assert len(escaneos) <= 2, f"{len(escaneos)} escaneos"


def test_con_instantanea_responde_sin_esperar_al_escaneo(library, monkeypatch):
    _guardar_instantanea()
    (library / "A" / "b.mp3").write_bytes(b"y" * 8)
    soltar = threading.Event()
    real = main.library_scan

    def retenido(storage):
        soltar.wait(10)
        return real(storage)

    monkeypatch.setattr(main, "library_scan", retenido)

    with TestClient(main.create_app()) as c:
        try:
            antes = time.monotonic()
            primera = c.get("/api/library")
            tardo = time.monotonic() - antes
        finally:
            soltar.set()
        assert tardo < 0.5, f"{tardo:.2f} s"
        assert primera.headers.get(main.LIBRARY_PENDING_HEADER) == "1"
        assert primera.json()["count"] == 1


def test_volver_a_la_misma_carpeta_reutiliza_el_estado(tmp_path, library,
                                                       monkeypatch):
    """Pasar a Drive y volver no abre otro estado ni escanea en paralelo la
    carpeta que ya se esta escaneando."""
    _guardar_instantanea()
    (library / "A" / "b.mp3").write_bytes(b"y" * 8)
    monkeypatch.setenv("SPITIFO_LIBRARY", str(library))
    monkeypatch.setenv("SPITIFO_DATA_DIR", str(tmp_path / "datos"))
    nube = tmp_path / "nube"
    nube.mkdir()
    soltar = threading.Event()
    escaneos: list = []
    real = main.library_scan

    def retenido(storage):
        if storage.root == library:
            escaneos.append(storage)
            soltar.wait(10)
        return real(storage)

    monkeypatch.setattr(main, "library_scan", retenido)

    with TestClient(main.create_app()) as c:
        try:
            assert c.get("/api/library").json()["count"] == 1
            estado = c.app.state.library_state
            set_storage(_SinFirma(LocalStorage(nube, device_id="d1")))
            assert c.get("/api/library").json()["count"] == 0
            reset_storage()
            de_vuelta = c.get("/api/library")
            assert de_vuelta.json()["count"] == 1
            assert de_vuelta.headers.get(main.LIBRARY_PENDING_HEADER) == "1"
            time.sleep(0.3)  # un segundo escaneo ya habria arrancado
            assert c.app.state.library_state is estado, "otro estado"
            assert estado.storage is not escaneos[0], "no cambio el adapter"
            assert len(escaneos) == 1, f"{len(escaneos)} escaneos a la vez"
        finally:
            soltar.set()
        assert _hasta_final(c).json()["count"] == 2
        assert len(escaneos) == 1, f"{len(escaneos)} escaneos"


def test_quien_esperaba_recibe_el_storage_activo(tmp_path, library,
                                                 monkeypatch):
    """Si el storage cambia mientras un pedido espera el primer escaneo, no
    contesta con la carpeta anterior: llegaria despues que la nueva."""
    nube = tmp_path / "nube"
    nube.mkdir()
    empezo = threading.Event()
    soltar = threading.Event()
    real = main.library_scan

    def retenido(storage):
        if storage.root == library:
            empezo.set()
            soltar.wait(10)
        return real(storage)

    monkeypatch.setattr(main, "library_scan", retenido)

    with TestClient(main.create_app()) as c:
        respuestas: list = []
        hilo = threading.Thread(
            target=lambda: respuestas.append(c.get("/api/library")))
        hilo.start()
        try:
            assert empezo.wait(5)
            time.sleep(0.4)  # el pedido ya esta esperando
            set_storage(_SinFirma(LocalStorage(nube, device_id="d1")))
        finally:
            soltar.set()
        hilo.join(10)

    assert respuestas[0].json()["count"] == 0


def test_un_recorrido_lento_no_retrasa_la_primera_respuesta(library,
                                                            monkeypatch):
    _guardar_instantanea()
    (library / "A" / "b.mp3").write_bytes(b"y" * 8)
    # El recorrido no avanza hasta que el test lo suelta: que la respuesta
    # llegue antes no depende de lo cargada que este la maquina.
    soltar = threading.Event()
    terminados: list[bool] = []
    real = LocalStorage._scan_files

    def retenido(self):
        soltar.wait(10)
        terminados.append(True)
        return real(self)

    monkeypatch.setattr(LocalStorage, "_scan_files", retenido)

    with TestClient(main.create_app()) as c:
        try:
            primera = c.get("/api/library")
            assert not terminados, "espero al recorrido"
        finally:
            soltar.set()
        assert primera.headers.get(main.LIBRARY_PENDING_HEADER) == "1"
        assert primera.json()["count"] == 1  # la instantanea

        assert _hasta_final(c).json()["count"] == 2


def test_sin_cambios_el_reintento_no_queda_pendiente(library, monkeypatch):
    """Con un recorrido mas lento que el plazo, la primera respuesta sale
    pendiente, pero el reintento tiene que cerrar: si no, el frontend pediria
    cada 1,2 s para siempre."""
    _guardar_instantanea()
    _recorrido_lento(monkeypatch, 0.6)

    with TestClient(main.create_app()) as c:
        assert c.get("/api/library").headers.get(
            main.LIBRARY_PENDING_HEADER) == "1"
        segunda = c.get("/api/library")
        assert segunda.json()["count"] == 1
        assert main.LIBRARY_PENDING_HEADER not in segunda.headers


def test_un_cambio_durante_un_recorrido_no_se_da_por_final(library,
                                                           monkeypatch):
    """Un pedido que llega con un recorrido en marcha no se contesta con ese
    resultado como definitivo: lo que cambio despues tiene que aparecer."""
    _guardar_instantanea()
    real = LocalStorage._scan_files

    def lento(self):
        found = real(self)  # la foto es de ANTES de la espera
        time.sleep(0.6)
        return found

    monkeypatch.setattr(LocalStorage, "_scan_files", lento)

    with TestClient(main.create_app()) as c:
        c.get("/api/library")  # pendiente: el recorrido sigue
        (library / "A" / "b.mp3").write_bytes(b"y" * 8)
        assert _hasta_final(c).json()["count"] == 2


def test_el_refresco_no_repite_recorridos(library, monkeypatch):
    _guardar_instantanea()
    (library / "A" / "b.mp3").write_bytes(b"y" * 8)
    recorridos = _recorrido_lento(monkeypatch, 0.0)
    monkeypatch.setattr(main, "LIBRARY_SNAPSHOT_WAIT_S", 10)  # sin reintentos

    with TestClient(main.create_app()) as c:
        assert c.get("/api/library").json()["count"] == 2

    # Arranque: firma + escaneo. El primer pedido: su propia firma.
    assert len(recorridos) <= 3, f"{len(recorridos)} recorridos"


def test_el_refresco_sigue_al_storage_activo(tmp_path, library):
    """Si la app arranca con un storage sin firma (Drive) y se cambia a la
    carpeta local, el refresco tiene que escanear la local."""
    otra = tmp_path / "otra"
    otra.mkdir()
    set_storage(_SinFirma(LocalStorage(otra, device_id="d1")))
    with TestClient(main.create_app()) as c:
        assert c.get("/api/library").json()["count"] == 0
        set_storage(LocalStorage(library, device_id="d1"))
        assert _hasta_final(c, 3).json()["count"] == 1


# ------------------------------------------------------------ N136-drive-local
def _drive_que_falla(monkeypatch, tmp_path) -> None:
    """El ajuste dice Drive y el adapter revienta al construirse."""
    from backend.app.cloud import drive

    def falla():
        raise RuntimeError("Drive roto")

    monkeypatch.setenv("SPITIFO_DATA_DIR", str(tmp_path / "datos"))
    monkeypatch.setattr(drive, "drive_storage_from_env", falla)
    monkeypatch.setattr(main, "_connect_flow", None)
    set_active_storage("google")
    set_storage(None)


def _contar_escaneos(monkeypatch) -> list:
    escaneos: list = []
    real = main.library_scan

    def contado(storage):
        escaneos.append(storage)
        return real(storage)

    monkeypatch.setattr(main, "library_scan", contado)
    return escaneos


def test_tras_un_drive_roto_la_biblioteca_local_usa_la_instantanea(
        tmp_path, library, monkeypatch):
    monkeypatch.setenv("SPITIFO_LIBRARY", str(library))
    _drive_que_falla(monkeypatch, tmp_path)
    try:
        with TestClient(main.create_app(),
                        raise_server_exceptions=False) as c:
            assert c.get("/api/library").status_code == 500
            assert c.post("/api/storage/use",
                          json={"provider": "local"}).status_code == 200
            assert _hasta_final(c).json()["count"] == 1

            escaneos = _contar_escaneos(monkeypatch)
            segunda = c.get("/api/library")
            assert segunda.json()["count"] == 1
            assert not escaneos, "recorrio la carpeta sin cambios"

            # Y un cambio se avisa como pendiente mientras se escanea. El
            # cambio es de fuera de la app: se vence a mano la ventana de
            # reutilizacion de la firma (T84) para que este pedido si firme.
            c.app.state.library_state._signature_checked_at = 0.0
            (library / "A" / "b.mp3").write_bytes(b"y" * 8)
            soltar = threading.Event()
            real = main.library_scan

            def retenido(storage):
                soltar.wait(10)
                return real(storage)

            monkeypatch.setattr(main, "library_scan", retenido)
            try:
                tercera = c.get("/api/library")
            finally:
                soltar.set()
            assert tercera.headers.get(main.LIBRARY_PENDING_HEADER) == "1"
            assert tercera.json()["count"] == 1
            assert _hasta_final(c).json()["count"] == 2
    finally:
        set_storage(None)


def test_dos_pedidos_a_la_vez_crean_un_solo_estado(tmp_path, library,
                                                   monkeypatch):
    _drive_que_falla(monkeypatch, tmp_path)
    abiertos: list = []
    real = main._open_library_state

    def lento(storage):
        abiertos.append(storage)
        time.sleep(0.3)  # el segundo pedido llega con este a medias
        return real(storage)

    monkeypatch.setattr(main, "_open_library_state", lento)
    try:
        with TestClient(main.create_app(),
                        raise_server_exceptions=False) as c:
            assert c.get("/api/library").status_code == 500
            set_storage(LocalStorage(library, device_id="d1"))
            respuestas: list = []
            hilos = [threading.Thread(
                target=lambda: respuestas.append(c.get("/api/library")))
                for _ in range(2)]
            for hilo in hilos:
                hilo.start()
            for hilo in hilos:
                hilo.join(10)
            assert [r.status_code for r in respuestas] == [200, 200]
            assert len(abiertos) == 1, f"{len(abiertos)} estados"
    finally:
        set_storage(None)


def test_al_cambiar_de_storage_no_se_sirve_la_instantanea_anterior(
        tmp_path, library, monkeypatch):
    otra = tmp_path / "otra"
    (otra / "B").mkdir(parents=True)
    (otra / "B" / "b.mp3").write_bytes(b"y" * 8)
    (otra / "B" / "c.mp3").write_bytes(b"z" * 8)
    with TestClient(main.create_app()) as c:
        assert _hasta_final(c).json()["count"] == 1
        monkeypatch.setenv("SPITIFO_LIBRARY", str(otra))
        reset_storage()
        primera = c.get("/api/library")
        assert "A/a.mp3" not in primera.text
        assert primera.json()["count"] == 2

    # Cada carpeta guarda SU instantanea: la de la anterior queda intacta.
    anterior = main._open_library_state(LocalStorage(library, device_id="d1"))
    assert b"A/a.mp3" in anterior.body_files
    assert b"B/b.mp3" not in anterior.body_files


# ------------------------------------------------------------- P-cold-start-4
_SCRIPT_ZIP = """
import sys, time
from starlette.testclient import TestClient
from backend.app import main, runtime, stream

async def nada(*a, **k):
    return None

stream.warm_visitor = nada          # sin red
main._prewarm_search = nada
assert runtime._zip_pendiente, "no quedo un zip por probar"
with TestClient(main.create_app()) as c:
    time.sleep(0.8)                 # lo que arranque solo, que arranque
    assert "yt_dlp" not in sys.modules, "yt_dlp importado antes de la biblioteca"
    assert c.get("/api/library").status_code == 200
    limite = time.monotonic() + 15
    while runtime._zip_pendiente or "yt_dlp" not in sys.modules:
        assert time.monotonic() < limite, "el zip no se comprobo"
        time.sleep(0.05)
    assert sys.modules["yt_dlp"].__file__.startswith(sys.path[0])
print("OK")
"""


def _entorno(tmp_path, **extra) -> dict[str, str]:
    return {**os.environ,
            "SPITIFO_LIBRARY": str(tmp_path / "lib"),
            "SPITIFO_DATA_DIR": str(tmp_path / "datos"),
            "SPITIFO_CACHE_DIR": str(tmp_path / "cache"),
            "SPITIFO_TEMP_DIR": str(tmp_path / "tmp"),
            "SPITIFO_YTDLP_AUTOUPDATE": "0", **extra}


def _python(codigo: str, env: dict[str, str]) -> str:
    r = subprocess.run([sys.executable, "-c", codigo], cwd=RAIZ, env=env,
                       capture_output=True, text=True, timeout=60)
    assert r.returncode == 0, r.stderr[-3000:]
    return r.stdout.strip()


@pytest.mark.parametrize("habilitado", ["0", "1"])
def test_el_zip_de_ytdlp_se_comprueba_despues_de_la_biblioteca(tmp_path,
                                                               habilitado):
    carpeta = tmp_path / "ytdlp"
    carpeta.mkdir()
    (tmp_path / "lib").mkdir()
    zip_path = carpeta / "yt-dlp-9999.1.1.zip"
    with zipfile.ZipFile(zip_path, "w") as z:
        z.writestr("yt_dlp/__init__.py", "class YoutubeDL:\n    pass\n")
        z.writestr("yt_dlp/version.py", "__version__ = '9999.1.1'\n")
    (carpeta / "current.json").write_text(json.dumps({
        "version": "9999.1.1", "file": zip_path.name,
        "sha256": hashlib.sha256(zip_path.read_bytes()).hexdigest(),
    }), encoding="utf-8")
    env = _entorno(tmp_path, SPITIFO_YTDLP_DIR=str(carpeta),
                   YTDLP_ENABLED=habilitado)
    assert _python(_SCRIPT_ZIP, env).endswith("OK")


def test_una_biblioteca_que_falla_tambien_libera_la_comprobacion(monkeypatch):
    monkeypatch.setattr(main, "FIRST_LIBRARY_SERVED", asyncio.Event())

    def falla():
        raise RuntimeError("sin storage")

    app = main.create_app()
    with TestClient(app, raise_server_exceptions=False) as c:
        monkeypatch.setattr(main, "get_storage", falla)
        assert c.get("/api/library").status_code == 500
        assert main.FIRST_LIBRARY_SERVED.is_set()
        monkeypatch.undo()


# ------------------------------------------------------------- P-cold-start-5
def test_importar_el_backend_no_importa_httpx_ni_drive(tmp_path):
    salida = _python(
        "import backend.app.main, sys; "
        "print('httpx' in sys.modules, 'backend.app.cloud.drive' in sys.modules)",
        _entorno(tmp_path))
    assert salida == "False False"


def test_los_errores_de_la_nube_siguen_traducidos():
    from starlette.routing import Route

    import httpx
    from backend.app.cloud.base import QuotaExceeded

    def ruta(path, exc):
        async def endpoint(request):
            raise exc
        return Route(path, endpoint)

    app = main.create_app()
    app.router.routes[:0] = [
        ruta("/x/red", httpx.ConnectError("sin red")),
        ruta("/x/cuota", QuotaExceeded("lleno")),
    ]
    c = TestClient(app)
    r = c.get("/x/red", headers={"Origin": "http://otro"})
    assert (r.status_code, r.json()["code"]) == (502, "storage_unreachable")
    assert r.headers["access-control-allow-origin"] == "*"
    r = c.get("/x/cuota")
    assert (r.status_code, r.json()["code"]) == (507, "quota_exceeded")


def test_construir_drive_no_retrasa_el_arranque(tmp_path, monkeypatch):
    from backend.app.cloud import drive

    root = tmp_path / "nube"
    (root / "A").mkdir(parents=True)
    (root / "A" / "a.mp3").write_bytes(b"x" * 8)
    construidos: list[str] = []

    soltar = threading.Event()

    def lento():
        soltar.wait(10)
        construidos.append(threading.current_thread().name)
        return LocalStorage(root, device_id="d1")

    monkeypatch.setattr(drive, "drive_storage_from_env", lento)
    monkeypatch.setenv("SPITIFO_STORAGE", "google")
    set_storage(None)
    try:
        with TestClient(main.create_app()) as c:
            try:
                assert not construidos, "READY espero a Drive"
            finally:
                soltar.set()
            assert _hasta_final(c).json()["count"] == 1
        assert len(construidos) == 1
    finally:
        set_storage(None)
