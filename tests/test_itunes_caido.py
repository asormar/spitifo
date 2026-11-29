"""Un fallo de iTunes se dice: `failed: true`, no una lista vacia cualquiera.

Ninguna llamada sale a internet: las tres busquedas de iTunes se reemplazan por
dobles que caen (o que responden vacio de verdad) para distinguir los dos casos.
"""
from __future__ import annotations

import asyncio

import pytest

from backend.app.sources import ITunesSource


@pytest.fixture(autouse=True)
def _top_cache_limpio():
    from backend.app import main

    main._ARTIST_TOP_CACHE.clear()
    yield
    main._ARTIST_TOP_CACHE.clear()


def _itunes_caido(monkeypatch):
    async def cae(*args, **kwargs):
        raise RuntimeError("iTunes no responde")

    for nombre in ("search_albums", "search_artists", "artist_top_songs"):
        monkeypatch.setattr(ITunesSource, nombre, cae)


def _itunes_vacio(monkeypatch):
    async def vacio(*args, **kwargs):
        return []

    for nombre in ("search_albums", "search_artists", "artist_top_songs"):
        monkeypatch.setattr(ITunesSource, nombre, vacio)


def test_shelves_caidas_llevan_failed(monkeypatch):
    from backend.app import main

    _itunes_caido(monkeypatch)
    assert asyncio.run(main._search_shelves("queen")) == {
        "artists": [], "albums": [], "failed": True,
    }


def test_shelves_vacias_de_verdad_no_llevan_failed(monkeypatch):
    from backend.app import main

    _itunes_vacio(monkeypatch)
    assert asyncio.run(main._search_shelves("queen")) == {
        "artists": [], "albums": [],
    }


@pytest.mark.parametrize("ruta,clave", [
    ("/api/albums/search", "albums"),
    ("/api/artists/search", "results"),
])
def test_busqueda_caida_lleva_failed(cliente, monkeypatch, ruta, clave):
    _itunes_caido(monkeypatch)
    r = cliente.get(ruta, params={"q": "queen"})

    assert r.status_code == 200
    body = r.json()
    assert body["failed"] is True
    assert body[clave] == []


@pytest.mark.parametrize("ruta,clave", [
    ("/api/albums/search", "albums"),
    ("/api/artists/search", "results"),
])
def test_busqueda_vacia_de_verdad_no_lleva_failed(cliente, monkeypatch, ruta, clave):
    _itunes_vacio(monkeypatch)
    r = cliente.get(ruta, params={"q": "queen"})

    assert r.status_code == 200
    body = r.json()
    assert "failed" not in body
    assert body[clave] == []


def test_top_caido_lleva_failed_y_no_se_cachea(cliente, monkeypatch):
    from backend.app import main

    _itunes_caido(monkeypatch)
    r = cliente.get("/api/artist/777/top")

    assert r.status_code == 200
    assert r.json() == {"id": 777, "name": None, "songs": [], "failed": True}
    assert "777" not in main._ARTIST_TOP_CACHE


def test_top_vacio_de_verdad_no_lleva_failed(cliente, monkeypatch):
    _itunes_vacio(monkeypatch)
    r = cliente.get("/api/artist/777/top")

    assert r.status_code == 200
    body = r.json()
    assert body["songs"] == []
    assert "failed" not in body
