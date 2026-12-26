"""El primer GET /api/discover de un arranque, sobre Drive (`tests/fake_drive.py`).

Un "arranque" es un `DriveStorage` nuevo sobre la copia local que dejo el
proceso anterior: tiene los ids de carpeta y los bytes, pero cada prefijo de
archivos chicos se vuelve a listar. Estos tests cuentan esos `files.list`.
"""
from __future__ import annotations

import functools
import os
import time

import httpx
import pytest
from starlette.testclient import TestClient

from backend.app import main
from backend.app.artistinfo import MATCH_RULE, Enricher
from backend.app.cloud.drive import DriveStorage
from backend.app.cloud.snapshot import SmallFileSnapshot
from backend.app.main import create_app
from backend.app.storage import set_storage
from fake_drive import FakeDrive

#: Lo que lista un GET frio: el `lifespan` precalienta TODOS los prefijos
#: chicos en un solo `files.list` (P-drive-io-4) antes de servir ningun
#: pedido, asi que el indice, las guardadas, las fichas, los descartes y los
#: meses/agregados de escucha salen de ese mismo listado, no de uno cada uno.
COLD_LISTINGS = 1
#: Y la busqueda de la carpeta `Spitifo` guardada, una por sesion (X43).
ROOT_CHECK = 1


class _Tokens:
    def access_token(self) -> str:
        return "token-de-prueba"

    def invalidate(self) -> None:
        pass


class FakeEnricher:
    """Doble sin hilo ni fichas propias: Discover lee las del storage."""

    def ensure_started(self) -> None:
        pass

    def status(self) -> dict:
        return {"done": 0, "total": 0, "running": False, "offline": False}


class NoNetwork:
    """`ArtistSource` que no se puede usar: todas las fichas estan frescas."""

    def fetch(self, name):
        raise AssertionError(f"el enricher no debia buscar {name}")

    fetch_genres = fetch


def _storage(fake, snap_dir) -> DriveStorage:
    client = httpx.Client(transport=httpx.MockTransport(fake))
    return DriveStorage(_Tokens(), client, "devA",
                        snapshot=SmallFileSnapshot(snap_dir),
                        sleep=lambda s: None)


def _record(name: str, **extra) -> dict:
    return {"name": name, "mbid": f"m-{name}", "genres": [], "similar": [],
            "fetched_at": time.time(), "status": "ok", "rule": MATCH_RULE,
            **extra}


@pytest.fixture
def launch(tmp_path, monkeypatch):
    """Biblioteca sembrada por un proceso anterior; devuelve el Drive y el
    storage del arranque nuevo, ya activo y sin requests contadas."""
    fake = FakeDrive()
    snap = tmp_path / "snap"
    before = _storage(fake, snap)
    src = tmp_path / "src.mp3"
    src.write_bytes(os.urandom(64))
    before.put_file("Alfa/Alfa - Uno.mp3", src)
    before.save_artistinfo({
        "alfa": _record("Alfa", genres=[["rock", 3]], similar=[
            {"name": "X", "mbid": "m-X", "score": 1.0},
            {"name": "Y", "mbid": "m-Y", "score": 0.5}]),
        "x": _record("X", genres=[["indie", 2]]),
        "y": _record("Y", genres=[["punk", 1]]),
    })
    before.dismiss_artist("Y")
    before.append_listens([{"t": int(time.time()), "k": "Alfa/Alfa - Uno.mp3",
                            "d": 120000, "l": 60000, "p": 60000, "r": "end",
                            "o": "play"}])
    before.flush_listens()

    storage = _storage(fake, snap)
    set_storage(storage)
    fake.reset_calls()
    try:
        yield fake, storage
    finally:
        set_storage(None)


def _artists(body: dict) -> list[str]:
    return [artist["name"] for artist in body["artists"]]


def test_el_get_frio_lista_cada_prefijo_una_sola_vez(launch, monkeypatch):
    fake, _ = launch
    monkeypatch.setattr(main, "_enricher", FakeEnricher())
    with TestClient(create_app()) as client:
        body = client.get("/api/discover").json()

    assert _artists(body) == ["X"]  # Y esta descartado
    assert len(fake.list_queries) == COLD_LISTINGS + ROOT_CHECK
    listed = " | ".join(fake.list_queries)
    for prefix in ("index-", "library-", "artistinfo-", "discover-",
                   "listens-", "listenagg-"):
        assert listed.count(f"'{prefix}'") == 1, prefix
    # Los meses y los agregados de escucha salen del mismo listado.
    assert any("'listens-'" in q and "'listenagg-'" in q
               for q in fake.list_queries)


def test_el_precalentado_cubre_a_cada_registro_sin_listar_de_nuevo(launch):
    """`warm_small_files` (disparado por el `lifespan`, aca llamado a mano
    para no depender de el) deja un listado que cada registro reusa: ninguno
    (indice, guardadas, playlists, fichas, descartes, escuchas) tiene que
    volver a pedirle nada a Drive."""
    fake, storage = launch
    storage.warm_small_files()
    fake.reset_calls()

    storage.list()
    storage.load_saved()
    storage.load_playlists()
    storage.load_artistinfo()
    storage.load_discover()
    storage.load_listens_summary()

    assert fake.list_queries == []


def test_el_enricher_no_vuelve_a_listar_lo_que_leyo_el_get(launch,
                                                          monkeypatch):
    fake, _ = launch
    monkeypatch.setattr(main, "_enricher", None)
    monkeypatch.setattr(main, "Enricher",
                        functools.partial(Enricher, source=NoNetwork()))
    with TestClient(create_app()) as client:
        assert _artists(client.get("/api/discover").json()) == ["X"]
        enricher = main._enricher
        deadline = time.monotonic() + 5
        while enricher.status()["running"] and time.monotonic() < deadline:
            time.sleep(0.01)
        assert not enricher.status()["running"]

    # Las fichas, las escuchas y los descartes salieron de la cache del GET.
    assert len(fake.list_queries) == COLD_LISTINGS + ROOT_CHECK
    assert enricher.records() is not None


def test_el_listado_sigue_las_paginas_de_drive(launch):
    fake, storage = launch
    fake.page_size_cap = 1
    storage.append_listens([{"t": int(time.time()) - 40 * 86400,
                             "k": "Alfa/Alfa - Uno.mp3", "d": 120000,
                             "l": 60000, "p": 60000, "r": "end", "o": "play"}])
    storage.flush_listens()
    fake.reset_calls()

    names = {name for _, name in storage._listens_list()}

    # Dos meses y el agregado: tres paginas de un archivo, un solo `q`.
    assert len(names) == 3
    assert len(fake.list_queries) == 3
    assert len(set(fake.list_queries)) == 1
