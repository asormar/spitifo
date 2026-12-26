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
