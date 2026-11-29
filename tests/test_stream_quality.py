"""La preparacion adelanta la MISMA clave de cache que luego pide el stream.

Todo offline: el pool de yt-dlp y el upstream son falsos.
"""
from __future__ import annotations

import asyncio
import time
from contextlib import contextmanager

import httpx
import pytest
from starlette.testclient import TestClient

from backend.app import stream
from backend.app.main import create_app

URL = "https://www.youtube.com/watch?v=abcdefghijk"
VID = "abcdefghijk"


@pytest.fixture(autouse=True)
def limpio(monkeypatch):
    stream.clear()

    async def no_op():
        return None

    monkeypatch.setattr(stream, "warm_visitor", no_op)
    yield
    stream.clear()


@pytest.fixture
def api(monkeypatch):
    monkeypatch.setenv("YTDLP_ENABLED", "1")
    with TestClient(create_app()) as c:
        yield c


@pytest.fixture
def extracciones(monkeypatch):
    """Cuenta las extracciones del camino rapido y sirve el audio en local."""
    calls: list[str] = []

    @contextmanager
    def pooled(visitor):
        class Ydl:
            def extract_info(self, url, download=False, process=True):
                calls.append(url)
                expira = int(time.time()) + 3600
                return {"url": f"https://googlevideo.test/a.webm?expire={expira}",
                        "ext": "webm", "filesize": 4}

        yield Ydl()

    async def visitor():
        return "v"

    def upstream(request):
        return httpx.Response(206, content=b"abcd",
                              headers={"Content-Range": "bytes 0-3/4"})

    monkeypatch.setattr(stream, "_pooled", pooled)
    monkeypatch.setattr(stream, "ensure_visitor", visitor)
    monkeypatch.setattr(stream, "make_client", lambda: httpx.AsyncClient(
        transport=httpx.MockTransport(upstream)))
    return calls


def esperar(condicion) -> None:
    """La preparacion corre en background, en el loop del TestClient."""
    limite = time.time() + 3
    while not condicion() and time.time() < limite:
        time.sleep(0.01)


@pytest.mark.parametrize("calidad", ["saver", "high"])
def test_prepare_y_stream_comparten_la_clave_de_la_calidad(api, extracciones, calidad):
    r = api.post("/api/stream/prepare", json={"url": URL, "quality": calidad})
    assert r.status_code == 202
    esperar(lambda: stream._cache)
    assert list(stream._cache) == [f"{VID}:{calidad}"]

    r = api.get("/api/stream", params={"url": URL, "quality": calidad})
    assert r.status_code == 200
    assert len(extracciones) == 1


@pytest.mark.parametrize("cuerpo", [{}, {"quality": "auto"}, {"quality": "raro"},
                                    {"quality": ["saver"]}])
def test_prepare_sin_calidad_valida_usa_la_clave_de_siempre(api, extracciones, cuerpo):
    r = api.post("/api/stream/prepare", json={"url": URL, **cuerpo})
    assert r.status_code == 202
    esperar(lambda: stream._cache)
    assert list(stream._cache) == [VID]
    assert api.get("/api/stream", params={"url": URL}).status_code == 200
    assert len(extracciones) == 1


def test_prepare_renueva_la_clave_de_su_calidad(api, extracciones, monkeypatch):
    renovadas = []
    monkeypatch.setattr(stream, "maybe_refresh",
                        lambda url, quality=None: renovadas.append(quality))
    api.post("/api/stream/prepare", json={"url": URL, "quality": "saver"})
    esperar(lambda: renovadas)
    assert renovadas == ["saver"]


def test_resolve_y_stream_comparten_la_clave_de_la_calidad(api, extracciones):
    body = {"source": "ytdlp", "source_id": VID, "title": "Cancion",
            "artist": "Artista", "extra": {"webpage_url": URL}}
    r = api.post("/api/resolve", params={"quality": "saver"}, json=body)
    assert r.status_code == 200
    assert list(stream._cache) == [f"{VID}:saver"]
    r = api.get("/api/stream", params={"url": URL, "quality": "saver"})
    assert r.status_code == 200
    assert len(extracciones) == 1


def test_invalidate_conserva_el_ultimo_visitor_bueno(monkeypatch):
    monkeypatch.setattr(stream, "_fetch_visitor_sync", lambda: "bueno")
    assert asyncio.run(stream.ensure_visitor()) == "bueno"
    # Un video que falla en el camino rapido invalida; si ademas la home no
    # contesta, el ultimo visitor que funciono sigue valiendo.
    stream.invalidate()
    assert stream.cached_visitor() is None
    monkeypatch.setattr(stream, "_fetch_visitor_sync", lambda: None)
    assert asyncio.run(stream.ensure_visitor()) == "bueno"


def test_invalidate_suelta_el_respaldo_si_es_el_que_fallo(monkeypatch):
    monkeypatch.setattr(stream, "_fetch_visitor_sync", lambda: "bueno")
    asyncio.run(stream.ensure_visitor())
    stream.invalidate()
    # La home ya no da uno nuevo: se usa el respaldo, y es ese el que falla.
    monkeypatch.setattr(stream, "_fetch_visitor_sync", lambda: None)
    assert asyncio.run(stream.ensure_visitor()) == "bueno"
    stream.invalidate("bueno")
    assert stream._visitor_stale is None
    assert asyncio.run(stream.ensure_visitor()) is None


def test_un_video_que_falla_con_el_visitor_fresco_no_suelta_el_respaldo(monkeypatch):
    monkeypatch.setattr(stream, "_fetch_visitor_sync", lambda: "bueno")
    asyncio.run(stream.ensure_visitor())
    stream.invalidate("bueno")
    assert stream._visitor_stale == "bueno"


def test_clear_si_borra_el_ultimo_visitor(monkeypatch):
    monkeypatch.setattr(stream, "_fetch_visitor_sync", lambda: "bueno")
    asyncio.run(stream.ensure_visitor())
    stream.clear()
    assert stream._visitor_stale is None
