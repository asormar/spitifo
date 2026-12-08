"""`POST /api/prefetch` con Drive (falso) y con disco local.

La UI lo dispara al empezar un tema para adelantar el siguiente. Con Drive la
descarga arranca en background (202); con disco local no hay cache que llenar
(204). Todo OFFLINE sobre `tests/fake_drive.py`.
"""
from __future__ import annotations

import threading
import time

import httpx
import pytest
from starlette.testclient import TestClient

from backend.app import main
from backend.app.cloud.cache import INDEX_NAME, AudioCache
from backend.app.cloud.drive import DriveStorage
from backend.app.main import create_app
from backend.app.storage import set_storage
from fake_drive import FakeDrive

CONTENIDO = bytes(range(256)) * 4
CLAVE = "Artista/Artista - Tema.mp3"


class Tokens:
    def __init__(self) -> None:
        self.revocado = False

    def access_token(self) -> str:
        if self.revocado:
            raise RuntimeError("google: el token quedo revocado")
        return "tok"

    def invalidate(self) -> None:
        pass


@pytest.fixture
def api(tmp_path):
    """Drive falso SIN cache: el endpoint solo despacha, no espera la descarga."""
    fake = FakeDrive()
    storage = DriveStorage(
        Tokens(), httpx.Client(transport=httpx.MockTransport(fake)),
        "dev", sleep=lambda _s: None)
    src = tmp_path / "src.mp3"
    src.write_bytes(CONTENIDO)
    storage.put_file(CLAVE, src)
    set_storage(storage)
    try:
        with TestClient(create_app()) as c:
            yield c, fake
    finally:
        set_storage(None)


def test_prefetch_con_drive_devuelve_202(api):
    c, _ = api
    r = c.post("/api/prefetch", json={"key": CLAVE})
    assert r.status_code == 202
    assert r.json() == {"key": CLAVE}


def test_prefetch_clave_inexistente_es_404(api):
    c, _ = api
    r = c.post("/api/prefetch", json={"key": "Artista/no-esta.mp3"})
    assert r.status_code == 404


def test_prefetch_clave_no_audio_es_400(api):
    c, _ = api
    r = c.post("/api/prefetch", json={"key": "Artista/notas.txt"})
    assert r.status_code == 400


def test_prefetch_sin_key_es_400(api):
    c, _ = api
    r = c.post("/api/prefetch", json={})
    assert r.status_code == 400


def test_prefetch_con_disco_local_devuelve_204(storage_temporal, tmp_path):
    """`LocalStorage` no tiene `prefetch` (ni cache): 204 sin hacer nada."""
    root = tmp_path / "lib"
    storage_temporal(root)
    (root / "A").mkdir(parents=True, exist_ok=True)
    (root / "A" / "x.mp3").write_bytes(CONTENIDO)

    with TestClient(create_app()) as c:
        r = c.post("/api/prefetch", json={"key": "A/x.mp3"})
        assert r.status_code == 204


# --------------------------------------------- X39: adelantos que se pierden
# El reproductor manda en `keep` las que ya habia pedido y siguen siendo las
# siguientes, junto con la nueva: las que el backend perdio se vuelven a bajar.
CLAVES = [f"A/A - {i}.mp3" for i in range(6)]


def _vaciar(cache):
    """Como una expulsion del LRU: el audio ya no esta en el disco."""
    # Sin filtrar por extension: la cache la guarda en mayusculas (`.MP3`) y
    # un `glob("*.mp3")` solo la encuentra donde el disco no las distingue.
    for archivo in cache.root.iterdir():
        if archivo.name != INDEX_NAME:
            archivo.unlink()


@pytest.fixture
def con_cache(tmp_path):
    storage = DriveStorage(
        Tokens(), httpx.Client(transport=httpx.MockTransport(FakeDrive())),
        "dev", cache=AudioCache(tmp_path / "cache", 1 << 20),
        sleep=lambda _s: None)
    for i, clave in enumerate(CLAVES):
        src = tmp_path / f"src{i}.mp3"
        src.write_bytes(bytes([i]) * 1024)
        storage.put_file(clave, src)
    _vaciar(storage.cache)  # subir tambien cachea: se parte de cache vacia
    real = storage.prefetch
    corridas: list[str] = []
    antes: dict = {}  # {clave: funcion que corre antes de bajarla}

    def prefetch(clave):
        corridas.append(clave)
        antes.pop(clave, lambda: None)()
        return real(clave)

    storage.prefetch = prefetch
    set_storage(storage)
    try:
        with TestClient(create_app()) as c:
            yield c, storage, corridas, antes
    finally:
        set_storage(None)


def _en_reposo():
    limite = time.monotonic() + 5
    while main._prefetch_activo:
        assert time.monotonic() < limite, "se vencio el plazo"
        time.sleep(0.005)


def _pedir(c, clave, keep=None):
    cuerpo = {"key": clave} if keep is None else {"key": clave, "keep": keep}
    r = c.post("/api/prefetch", json=cuerpo)
    assert r.status_code == 202
    assert r.json() == {"key": clave}


def _en_cache(storage, clave):
    entrada = storage._entry(clave)
    return storage.cache.has(entrada.remote_id, entrada.revision)


def test_keep_repone_la_que_fallo_en_segundo_plano(con_cache):
    c, storage, corridas, antes = con_cache

    def falla():
        raise RuntimeError("red")

    antes[CLAVES[1]] = falla
    _pedir(c, CLAVES[1])
    _en_reposo()
    assert not _en_cache(storage, CLAVES[1])

    _pedir(c, CLAVES[2], keep=[CLAVES[1]])
    _en_reposo()

    assert _en_cache(storage, CLAVES[1])
    assert _en_cache(storage, CLAVES[2])


def test_keep_repone_la_que_expulso_la_cache(con_cache):
    c, storage, _corridas, _antes = con_cache
    _pedir(c, CLAVES[1])
    _en_reposo()
    _vaciar(storage.cache)
    assert not _en_cache(storage, CLAVES[1])

    _pedir(c, CLAVES[2], keep=[CLAVES[1]])
    _en_reposo()

    assert _en_cache(storage, CLAVES[1])


def test_keep_repone_la_que_salio_de_la_cola_llena(con_cache):
    c, storage, corridas, antes = con_cache
    empezo, soltar = threading.Event(), threading.Event()

    def colgar():
        empezo.set()
        assert soltar.wait(5)

    antes[CLAVES[0]] = colgar
    try:
        _pedir(c, CLAVES[0])
        assert empezo.wait(5)
        for clave in CLAVES[1:5]:  # cuatro pendientes: la 1 se descarta
            _pedir(c, clave)
        _pedir(c, CLAVES[5], keep=[CLAVES[1]])
    finally:
        soltar.set()
    _en_reposo()

    assert _en_cache(storage, CLAVES[1])
    # Entra delante de la nueva: es la que suena antes.
    assert corridas == [CLAVES[i] for i in (0, 4, 1, 5)]


@pytest.mark.parametrize("keep, de_mas", [
    ("A/A - 1.mp3", []),                                    # no es una lista
    ([None, 7, "A/notas.txt"], []),                         # basura
    ([CLAVES[0]], []),                                      # la propia clave
    (CLAVES[1:6], CLAVES[1:3]),                             # tope de dos
])
def test_keep_se_filtra_y_tiene_tope(con_cache, keep, de_mas):
    c, _storage, corridas, _antes = con_cache

    _pedir(c, CLAVES[0], keep=keep)
    _en_reposo()

    assert sorted(corridas) == sorted([CLAVES[0], *de_mas])
