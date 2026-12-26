"""`/api/audio` y `/api/library` con la biblioteca en Google Drive (falso).

Lo mismo que test_api_audio_range.py pero con `DriveStorage`: el backend hace
de proxy, agrega el token y reenvia el `Range` (ADR 0002, seccion 5). Mas los
errores del conector traducidos a respuestas que la UI entiende (seccion 8).
Todo OFFLINE sobre `tests/fake_drive.py`.
"""
from __future__ import annotations

import threading
import time

import httpx
import pytest
from starlette.testclient import TestClient

from backend.app import silence
from backend.app.cloud.cache import AudioCache
from backend.app.cloud.drive import DriveStorage
from backend.app.cloud.tokens import ReconnectRequired
from backend.app.executors import STORAGE_WORKERS
from backend.app.main import create_app
from backend.app.storage import set_storage
from conftest import esperar_precalentado
from fake_drive import FakeDrive

CONTENIDO = bytes(range(256)) * 4  # 1 KiB, cada offset se distingue


class Tokens:
    def __init__(self) -> None:
        self.revocado = False

    def access_token(self) -> str:
        if self.revocado:
            raise ReconnectRequired("google: el token quedo revocado")
        return "tok"

    def invalidate(self) -> None:
        pass


@pytest.fixture
def api(tmp_path, monkeypatch):
    # La tarea que espera `esperar_precalentado` termina con el relleno de
    # silencios: sus 60 s de cortesia eran 8 de los 11 minutos de la suite.
    monkeypatch.setattr(silence, "BACKFILL_DELAY_S", 0.0)
    fake = FakeDrive()
    tokens = Tokens()
    storage = DriveStorage(tokens, httpx.Client(transport=httpx.MockTransport(fake)),
                           "dev", sleep=lambda s: None)
    src = tmp_path / "src.mp3"
    src.write_bytes(CONTENIDO)
    storage.put_file("Artista/Artista - Tema.mp3", src)
    set_storage(storage)
    try:
        with TestClient(create_app()) as c:
            esperar_precalentado(c)
            yield c, fake, tokens
    finally:
        set_storage(None)


def test_library_lista_desde_el_indice(api):
    c, _, _ = api
    r = c.get("/api/library")
    assert r.status_code == 200
    body = r.json()
    assert body["library"] == "Google Drive: Spitifo"
    assert [f["key"] for f in body["files"]] == ["Artista/Artista - Tema.mp3"]


def test_audio_completo(api):
    c, _, _ = api
    r = c.get("/api/audio", params={"key": "Artista/Artista - Tema.mp3"})
    assert r.status_code == 200
    assert r.content == CONTENIDO
    assert r.headers["content-length"] == str(len(CONTENIDO))


def test_audio_rango_reenvia_el_range_a_drive(api):
    c, fake, _ = api
    fake.reset_calls()
    r = c.get("/api/audio", params={"key": "Artista/Artista - Tema.mp3"},
              headers={"Range": "bytes=500-599"})
    assert r.status_code == 206
    assert r.headers["content-range"] == f"bytes 500-599/{len(CONTENIDO)}"
    assert r.content == CONTENIDO[500:600]
    # Una sola request a Drive: el stat salio del indice en memoria.
    assert len(fake.calls) == 1


def test_audio_lleva_etag_y_cache_control_privado(api):
    c, _, _ = api
    r = c.get("/api/audio", params={"key": "Artista/Artista - Tema.mp3"})
    etag = r.headers["etag"]
    assert etag.startswith('"') and etag.endswith('"')
    assert r.headers["cache-control"] == "private, max-age=86400"


def test_if_none_match_contesta_304_sin_abrir_el_archivo(api):
    c, fake, _ = api
    r = c.get("/api/audio", params={"key": "Artista/Artista - Tema.mp3"})
    etag = r.headers["etag"]
    fake.reset_calls()
    r2 = c.get("/api/audio", params={"key": "Artista/Artista - Tema.mp3"},
               headers={"If-None-Match": etag})
    assert r2.status_code == 304
    assert r2.content == b""
    assert fake.calls == []


def test_audio_clave_inexistente_es_404(api):
    c, _, _ = api
    r = c.get("/api/audio", params={"key": "Artista/no-esta.mp3"})
    assert r.status_code == 404


def test_token_revocado_pide_reconectar(api):
    c, _, tokens = api
    tokens.revocado = True
    r = c.get("/api/audio", params={"key": "Artista/Artista - Tema.mp3"},
              headers={"Range": "bytes=0-9"})
    assert r.status_code == 503
    assert r.json()["code"] == "reconnect_required"


def test_drive_caido_es_502(api):
    c, fake, _ = api

    def caido(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("sin red", request=request)

    fake.fail_with = caido
    r = c.get("/api/audio", params={"key": "Artista/Artista - Tema.mp3"},
              headers={"Range": "bytes=0-9"})
    assert r.status_code == 502
    assert r.json()["code"] == "storage_unreachable"


# ----------------------------------------- un tema en cache con la red parada
@pytest.fixture
def cached_api(tmp_path, monkeypatch):
    """Un tema ya en la cache y ocho portadas que solo estan en Drive."""
    monkeypatch.setattr(silence, "BACKFILL_DELAY_S", 0.0)
    fake = FakeDrive()
    storage = DriveStorage(Tokens(), httpx.Client(transport=httpx.MockTransport(fake)),
                           "dev", sleep=lambda s: None,
                           cache=AudioCache(tmp_path / "cache", 1 << 30))
    storage._schedule_silence = lambda key: None
    keys = ["Artista/Tema.mp3"] + [f"Artista/Tema {i}.jpg" for i in range(8)]
    for n, key in enumerate(keys):
        src = tmp_path / f"src{n}"
        src.write_bytes(CONTENIDO)
        storage.put_file(key, src)
    set_storage(storage)
    release = threading.Event()
    try:
        with TestClient(create_app()) as c:
            esperar_precalentado(c)
            assert c.get("/api/audio", params={"key": keys[0]}).content == CONTENIDO
            entry = storage.stat(keys[0])
            deadline = time.monotonic() + 5
            while not storage.cache.has(storage._index.entries[keys[0]].remote_id,
                                        entry.etag):
                assert time.monotonic() < deadline
                time.sleep(0.01)
            try:
                yield c, fake, storage, keys, release
            finally:
                release.set()
    finally:
        set_storage(None)


def _play_in_thread(client, key):
    got = []
    thread = threading.Thread(daemon=True, target=lambda: got.append(
        client.get("/api/audio", params={"key": key},
                   headers={"Range": "bytes=500-599"})))
    thread.start()
    thread.join(5)
    return got


def test_audio_en_cache_no_espera_la_relectura(cached_api):
    c, fake, storage, keys, release = cached_api
    entered = threading.Event()

    def gate(_q):
        entered.set()
        release.wait(10)

    fake.on_list = gate
    storage._index_at = storage._small_warm_at = float("-inf")
    refresh = threading.Thread(target=storage.list, daemon=True)
    refresh.start()
    try:
        assert entered.wait(5)
        got = _play_in_thread(c, keys[0])
        assert got and got[0].content == CONTENIDO[500:600]
        assert refresh.is_alive()
    finally:
        release.set()
        refresh.join(10)


def test_portadas_sin_red_no_frenan_un_tema_en_cache(cached_api):
    c, fake, _storage_, keys, release = cached_api
    stuck = []
    full = threading.Event()

    def gate(file_id):
        stuck.append(file_id)
        if len(stuck) >= STORAGE_WORKERS:
            full.set()
        release.wait(10)

    fake.on_download = gate
    covers = [threading.Thread(daemon=True, target=c.get, args=("/api/audio",),
                               kwargs={"params": {"key": key}})
              for key in keys[1:]]
    for thread in covers:
        thread.start()
    try:
        assert full.wait(5)
        got = _play_in_thread(c, keys[0])
        assert got and got[0].content == CONTENIDO[500:600]
    finally:
        release.set()
        for thread in covers:
            thread.join(10)
