"""Abrir la app con Drive sale de la copia de la sesion anterior.

Cada "arranque" es un `DriveStorage` nuevo sobre la misma carpeta de datos,
como al reabrir la app (cloud/launch_copy.py). Todo offline sobre FakeDrive.
"""
from __future__ import annotations

import asyncio
import json
import threading
import time
from contextlib import contextmanager

import httpx
import pytest
from starlette.testclient import TestClient

from backend.app import main, silence
from backend.app.cloud import launch_copy
from backend.app.cloud.drive import DriveStorage
from backend.app.cloud.snapshot import SmallFileSnapshot
from backend.app.cloud.tokens import ReconnectRequired, new_account_epoch
from backend.app.storage import set_storage
from fake_drive import FakeDrive

PENDING = "x-spitifo-library-pending"
A, B = "A/uno.mp3", "B/dos.mp3"


class Tokens:
    revocado = False

    def access_token(self) -> str:
        if self.revocado:
            raise ReconnectRequired("google: el token quedo revocado")
        return "tok"

    def invalidate(self) -> None:
        pass


class World:
    def __init__(self, tmp_path) -> None:
        self.tmp = tmp_path
        self.fake = FakeDrive()
        self.copy = tmp_path / "snap" / "library-files.bin"
        self.storage: DriveStorage | None = None

    def adapter(self, device="dev") -> DriveStorage:
        storage = DriveStorage(
            Tokens(), httpx.Client(transport=httpx.MockTransport(self.fake)),
            device, sleep=lambda s: None,
            snapshot=SmallFileSnapshot(self.tmp / ("snap" if device == "dev"
                                                   else device)),
            journal_dir=self.tmp / "journal" / device)
        storage._schedule_silence = lambda key: None
        return storage

    def put(self, storage, *keys) -> None:
        src = self.tmp / "src.mp3"
        for key in keys:
            src.write_bytes(b"0123456789")
            storage.put_file(key, src)

    @contextmanager
    def app(self):
        """Un arranque: adapter nuevo y app nueva."""
        self.storage = self.adapter()
        set_storage(self.storage)
        try:
            with TestClient(main.create_app()) as client:
                yield client
        finally:
            set_storage(None)

    def first_session(self, *keys) -> None:
        """Otro dispositivo sube `keys`; este abre una vez y guarda la copia."""
        self.put(self.adapter("other"), *keys)
        with self.app() as client:
            assert keys_of(client.get("/api/library")) == sorted(keys)
            wait_for(self.copy.exists)

    def offline(self) -> None:
        def fail(request):
            raise httpx.ConnectError("sin red", request=request)

        self.fake.fail_with = fail

    def block_network(self) -> threading.Event:
        """Cada `files.list` se queda sin contestar hasta `set()`."""
        release = threading.Event()
        self.fake.on_list = lambda _q: release.wait(10)
        return release


@pytest.fixture
def world(tmp_path, monkeypatch):
    monkeypatch.setattr(silence, "BACKFILL_DELAY_S", 0.0)
    # Con la red parada a proposito, el reintento no tiene por que esperar 10 s.
    monkeypatch.setattr(main, "LIBRARY_LAUNCH_WAIT_S", 0.2)
    return World(tmp_path)


def keys_of(response) -> list[str]:
    assert response.status_code == 200, response.text
    return sorted(f["key"] for f in response.json()["files"])


def wait_for(condition, seconds=5.0) -> None:
    deadline = time.monotonic() + seconds
    while not condition():
        assert time.monotonic() < deadline
        time.sleep(0.005)


def wait_load(client) -> None:
    """La carga por detras lanzada por la copia."""
    async def run():
        launch = getattr(client.app.state, "library_launch", None)
        if launch is not None:
            await asyncio.wait([launch[1]])

    client.portal.call(run)


class Call:
    def __init__(self, fn) -> None:
        self.value = None
        self.thread = threading.Thread(
            target=lambda: setattr(self, "value", fn()), daemon=True)
        self.thread.start()

    def returned(self, wait=5.0) -> bool:
        self.thread.join(wait)
        return not self.thread.is_alive()

    def result(self):
        assert self.returned(10)
        return self.value


def test_la_primera_biblioteca_no_espera_a_la_red(world):
    world.first_session(A, B)
    release = world.block_network()
    with world.app() as client:
        try:
            first = Call(lambda: client.get("/api/library"))
            assert first.returned(3), "espero a Drive"
            assert keys_of(first.value) == [A, B]
            assert first.value.headers[PENDING] == "1"
            # La etiqueta vale: el WebView no vuelve a bajar lo que ya tiene.
            again = client.get("/api/library", headers={
                "If-None-Match": first.value.headers["etag"]})
            assert again.status_code == 304
            assert again.headers[PENDING] == "1"
        finally:
            release.set()


def test_lo_de_otro_dispositivo_aparece_al_terminar_la_carga(world):
    world.first_session(A, B)
    other = world.adapter("other")
    other.list()
    other.delete(B)
    world.put(other, "C/tres.mp3")
    with world.app() as client:
        assert keys_of(client.get("/api/library")) == [A, B]
        wait_load(client)
        fresh = client.get("/api/library")
        assert keys_of(fresh) == [A, "C/tres.mp3"]
        assert PENDING not in fresh.headers
        # La copia se renovo: el proximo arranque ya no trae lo borrado.
        wait_for(lambda: world.copy.exists() and b"tres" in world.copy.read_bytes())


def test_borrar_antes_de_cargar_espera_y_no_pisa_lo_de_otros(world):
    world.first_session(A, B)
    other = world.adapter("other")
    world.put(other, "C/tres.mp3")
    release = world.block_network()
    with world.app() as client:
        assert keys_of(client.get("/api/library")) == [A, B]
        delete = Call(lambda: client.post("/api/library/delete",
                                          json={"keys": [B]}))
        try:
            assert not delete.returned(0.3), "borro sin el indice de la nube"
        finally:
            release.set()
        assert delete.result().status_code == 200
        wait_load(client)
        after = client.get("/api/library")
        assert keys_of(after) == [A, "C/tres.mp3"]
        assert PENDING not in after.headers
    assert [f.key for f in world.adapter("third").list()] == [A, "C/tres.mp3"]


def test_una_escritura_tira_la_copia(world):
    """Borrar y cerrar sin volver a pedir la biblioteca: el proximo arranque
    no puede ensenar lo borrado."""
    world.first_session(A, B)
    with world.app():
        world.storage.delete(B)
        assert not world.copy.exists()
    world.offline()
    with world.app() as client:
        assert client.get("/api/library").status_code == 502


def test_no_se_guarda_un_cuerpo_anterior_a_una_escritura(world):
    world.first_session(A, B)
    storage = world.adapter()
    storage.list()
    stamp = storage.launch_stamp()
    storage.delete(B)
    storage.keep_launch_library(stamp, False, b"{}", 'W/"x"', False)
    assert not world.copy.exists()


def test_token_revocado_acaba_pidiendo_reconectar(world, monkeypatch):
    world.first_session(A)
    monkeypatch.setattr(Tokens, "revocado", True)
    with world.app() as client:
        assert keys_of(client.get("/api/library")) == [A]
        wait_load(client)
        for _ in range(2):
            later = client.get("/api/library")
            assert later.status_code == 503
            assert later.json()["code"] == "reconnect_required"


def test_sin_red_abre_y_reintenta_hasta_que_vuelve(world):
    world.first_session(A)
    world.offline()
    with world.app() as client:
        for _ in range(3):
            response = client.get("/api/library")
            assert keys_of(response) == [A]
            assert response.headers[PENDING] == "1"
            wait_load(client)
        world.fake.fail_with = None
        client.get("/api/library")
        wait_load(client)
        fresh = client.get("/api/library")
        assert keys_of(fresh) == [A] and PENDING not in fresh.headers


def test_sin_red_y_sin_copia_falla_como_antes(world):
    world.first_session(A)
    world.copy.unlink()
    world.offline()
    with world.app() as client:
        response = client.get("/api/library")
        assert response.status_code == 502
        assert response.json()["code"] == "storage_unreachable"


def _rewrite(path, **changes) -> None:
    head, _, body = path.read_bytes().partition(b"\n")
    path.write_bytes(json.dumps({**json.loads(head), **changes}).encode()
                     + b"\n" + body)


@pytest.mark.parametrize("damage", [
    lambda p: p.write_bytes(b""),
    lambda p: p.write_bytes(b"\x00\xff no es nada"),
    lambda p: p.write_bytes(p.read_bytes()[:-7]),
    lambda p: p.write_bytes(b"[1]\n{}"),
    lambda p: _rewrite(p, v=0),
], ids=["vacia", "basura", "cortada", "otra-forma", "version-vieja"])
def test_una_copia_danada_se_ignora(world, damage):
    world.first_session(A)
    damage(world.copy)
    with world.app() as client:
        response = client.get("/api/library")
        assert keys_of(response) == [A] and PENDING not in response.headers


def test_disco_lleno_al_guardar_no_rompe_nada(world, monkeypatch):
    def full(*_a):
        raise OSError(28, "disco lleno")

    monkeypatch.setattr(launch_copy, "_atomic_write", full)
    world.put(world.adapter("other"), A)
    with world.app() as client:
        assert keys_of(client.get("/api/library")) == [A]
    assert not world.copy.exists()


def test_tras_cambiar_de_cuenta_no_se_sirve_la_anterior(world):
    world.first_session(A)
    new_account_epoch()
    with world.app():
        assert world.storage.launch_library(False) is None


def test_otra_carpeta_de_la_nube_no_sirve_la_copia(world):
    """Segunda prueba de dueno: el id de la carpeta, distinto en cada cuenta
    aunque la marca no haya cambiado (p. ej. tras volver de una version vieja)."""
    world.first_session(A)
    _rewrite(world.copy, library="la-carpeta-de-otra-cuenta")
    with world.app():
        assert world.storage.launch_library(False) is None


def test_un_adapter_retirado_no_guarda(world):
    world.first_session(A)
    world.copy.unlink()
    storage = world.adapter()
    storage.list()
    stamp = storage.launch_stamp()
    storage.retire(wait=0)
    storage.keep_launch_library(stamp, False, b"{}", 'W/"x"', False)
    assert not world.copy.exists()


def test_tocar_una_cancion_que_ya_no_esta_espera_y_da_404(world):
    world.first_session(A, B)
    other = world.adapter("other")
    other.list()
    other.delete(B)
    release = world.block_network()
    with world.app() as client:
        assert keys_of(client.get("/api/library")) == [A, B]
        play = Call(lambda: client.get("/api/audio", params={"key": B}))
        try:
            assert not play.returned(0.3)
        finally:
            release.set()
        assert play.result().status_code == 404


def test_el_reintento_espera_a_la_carga_y_trae_lo_nuevo(world, monkeypatch):
    """Sin esperar, lo nuevo llegaba con el salto del reintento de la UI."""
    world.first_session(A)
    world.put(world.adapter("other"), B)
    monkeypatch.setattr(main, "LIBRARY_LAUNCH_WAIT_S", 8.0)
    release = world.block_network()
    with world.app() as client:
        assert keys_of(client.get("/api/library")) == [A]
        retry = Call(lambda: client.get("/api/library"))
        try:
            assert not retry.returned(0.3)
        finally:
            release.set()
        response = retry.result()
        assert keys_of(response) == [A, B] and PENDING not in response.headers


# ------------------------------------------------------- las cuentas no se mezclan
def test_otra_cuenta_nunca_ve_la_biblioteca_anterior(world):
    """Dos cuentas, mismo nombre de carpeta y misma carpeta de datos."""
    world.first_session(A)
    world.fake = FakeDrive(id_prefix="otra")
    new_account_epoch()  # lo que hace desconectar o iniciar sesion
    world.put(world.adapter("cuenta-b"), B)
    release = world.block_network()
    with world.app() as client:
        first = Call(lambda: client.get("/api/library"))
        try:
            assert not first.returned(0.3), "contesto sin la red de la cuenta B"
        finally:
            release.set()
        assert keys_of(first.result()) == [B]


def test_un_cambio_de_cuenta_a_mitad_de_la_carga_no_guarda_nada(world):
    world.first_session(A)
    world.copy.unlink()
    storage = world.adapter()
    stamp = storage.launch_stamp()
    storage.list()
    new_account_epoch()
    storage.keep_launch_library(stamp, False, b"{}", 'W/"x"', False)
    assert not world.copy.exists()


def test_iniciar_sesion_desde_la_consola_cambia_la_marca(tmp_path, monkeypatch):
    from backend.app.cloud import connect
    from backend.app.cloud.tokens import account_mark

    class Receiver:
        redirect_uri = "http://127.0.0.1:1"

        def __init__(self, _host):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            return False

        def wait(self, _state, timeout):
            return "code"

    class Store:
        def load(self, _name):
            return None

        def save(self, _name, _tokens):
            pass

    monkeypatch.setattr(connect, "LoopbackReceiver", Receiver)
    monkeypatch.setattr(connect, "authorize_url", lambda *a: "url")
    monkeypatch.setattr(connect, "exchange_code", lambda *a: object())
    before = account_mark()
    provider = type("P", (), {"redirect_host": "127.0.0.1"})()
    connect.sign_in(provider, Store(), "google", browser=lambda url: None,
                    out=lambda line: None)
    assert account_mark() != before


# ------------------------------- ninguna escritura parte de la copia ni la pisa
def test_servir_la_copia_no_llena_el_indice(world):
    world.first_session(A)
    release = world.block_network()
    with world.app() as client:
        try:
            assert keys_of(client.get("/api/library")) == [A]
            assert world.storage._index is None
            assert world.storage._own.entries == {}
        finally:
            release.set()


def test_una_subida_antes_de_cargar_espera_y_no_pisa_nada(world):
    world.first_session(A)
    other = world.adapter("other")
    other.list()
    other.delete(A)
    world.put(other, B)
    release = world.block_network()
    with world.app() as client:
        assert keys_of(client.get("/api/library")) == [A]
        upload = Call(lambda: world.put(world.storage, "C/tres.mp3") or True)
        try:
            assert not upload.returned(0.3), "subio sin el indice de la nube"
        finally:
            release.set()
        assert upload.result()
    # Ni revive lo que el otro borro ni se lleva lo que anadio.
    assert [f.key for f in world.adapter("third").list()] == [B, "C/tres.mp3"]


def test_una_copia_vieja_no_llega_a_la_nube(world):
    """Aunque el borrado de la copia fallara y quedara una antigua, lo que se
    escribe parte del indice de la nube, tambien del propio."""
    world.first_session(A)
    old = world.copy.read_bytes()
    world.put(world.adapter(), B)  # este dispositivo, despues de la copia
    world.put(world.adapter("other"), "C/tres.mp3")
    world.copy.write_bytes(old)
    with world.app() as client:
        assert keys_of(client.get("/api/library")) == [A]
        assert client.post("/api/library/delete",
                           json={"keys": [A]}).status_code == 200
        assert keys_of(client.get("/api/library")) == [B, "C/tres.mp3"]
    assert [f.key for f in world.adapter("third").list()] == [B, "C/tres.mp3"]


def test_borrar_sin_red_falla_y_no_pierde_nada(world):
    world.first_session(A, B)
    world.offline()
    with world.app() as client:
        assert keys_of(client.get("/api/library")) == [A, B]
        assert client.post("/api/library/delete",
                           json={"keys": [B]}).status_code == 502
        world.fake.fail_with = None
        client.get("/api/library")
        wait_load(client)
        assert keys_of(client.get("/api/library")) == [A, B]
    assert [f.key for f in world.adapter("third").list()] == [A, B]


def test_una_lista_a_medias_no_reemplaza_la_copia(world):
    """La red se corta al bajar un indice: esa lista incompleta no se guarda."""
    world.first_session(A, B)
    before = world.copy.read_bytes()
    world.put(world.adapter("other"), "C/tres.mp3")

    def fail(*_args):
        raise httpx.ReadError("corte")

    world.fake.on_download = fail
    with world.app() as client:
        saved = threading.Event()
        keep = world.storage.keep_launch_library
        world.storage.keep_launch_library = lambda *a: (keep(*a), saved.set())
        assert keys_of(client.get("/api/library")) == [A, B]
        wait_load(client)
        client.get("/api/library")
        assert saved.wait(5)
        assert world.copy.read_bytes() == before
    world.fake.on_download = None
    with world.app() as client:
        assert keys_of(client.get("/api/library")) == [A, B]
        wait_load(client)
        assert keys_of(client.get("/api/library")) == [A, B, "C/tres.mp3"]
        wait_for(lambda: b"tres" in world.copy.read_bytes())
