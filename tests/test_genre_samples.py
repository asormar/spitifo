"""Muestras de genero de Descubrir, todo OFFLINE.

El orden es: lista de exitos del genero de iTunes -> artistas de esa etiqueta
en MusicBrainz con sus canciones en iTunes -> busqueda por texto sin las
canciones que solo nombran el genero. `httpx.MockTransport` reemplaza a iTunes
y `_mb_artists` se dobla: ningun test sale a internet.
"""
from __future__ import annotations

import asyncio
import threading
import time

import httpx
import pytest

from backend.app import genre_samples as gs
from backend.app import sources as s
from backend.app.models import Track


@pytest.fixture(autouse=True)
def _caches_limpias():
    gs.clear_cache()
    s.clear_itunes_cache()
    yield
    gs.clear_cache()
    s.clear_itunes_cache()


# ------------------------------------------------------------------ helpers
def _entry(title: str, artist: str, genre: str = "Pop", *,
           track_id: str = "1", preview: str | None = None) -> dict:
    return {
        "im:name": {"label": title},
        "im:artist": {"label": artist},
        "im:collection": {"im:name": {"label": "Un album"}},
        "im:image": [
            {"label": "https://art.example/60.jpg", "attributes": {"height": "60"}},
            {"label": "https://art.example/170.jpg", "attributes": {"height": "170"}},
        ],
        "link": {"attributes": {"rel": "enclosure", "type": "audio/x-m4a",
                                "href": preview or
                                f"https://audio.example/{track_id}.m4a"}},
        "id": {"label": "https://music.example/item",
               "attributes": {"im:id": track_id}},
        "category": {"attributes": {"term": genre}},
        "im:releaseDate": {"label": "2024-01-01T00:00:00-07:00"},
    }


def _feed(entries) -> dict:
    return {"feed": {"entry": entries}}


def _song(track_id: str, title: str, artist: str, genre: str) -> dict:
    return {
        "wrapperType": "track", "kind": "song", "trackId": track_id,
        "trackName": title, "artistName": artist,
        "collectionName": "Un album", "trackTimeMillis": 200000,
        "artworkUrl100": "https://art.example/100x100bb.jpg",
        "previewUrl": f"https://audio.example/{track_id}.m4a",
        "releaseDate": "2024-01-01T00:00:00Z", "primaryGenreName": genre,
    }


@pytest.fixture
def usar_itunes(monkeypatch):
    """Instala un ITunesSource con transporte falso en BY_NAME["itunes"]."""

    def poner(handler, pedidos: list[str] | None = None):
        fuente = s.ITunesSource()

        def route(request: httpx.Request) -> httpx.Response:
            if pedidos is not None:
                pedidos.append(str(request.url))
            return handler(request)

        fuente._client = httpx.AsyncClient(transport=httpx.MockTransport(route))
        monkeypatch.setitem(gs.BY_NAME, "itunes", fuente)
        return fuente

    return poner


def _pedir(genre: str, limit: int = 25) -> dict:
    return asyncio.run(gs.get_genre_samples(genre, limit))


# -------------------------------------------------------------- generos
def test_la_clave_pliega_acentos_puntuacion_y_ampersand():
    assert gs._genre_key("Hip-Hop/Rap") == "hip hop rap"
    assert gs._genre_key("R&B/Soul") == "r and b soul"
    assert gs._genre_key("  Bossa  Nova ") == "bossa nova"
    assert gs._genre_key("Rock en Espanol") == gs._genre_key("rock en espanol")


def test_los_generos_conocidos_y_sus_alias_tienen_id_de_itunes():
    assert gs.genre_chart_id("Pop") == 14
    assert gs.genre_chart_id("hip hop") == 18
    assert gs.genre_chart_id("Hip-Hop/Rap") == 18
    assert gs.genre_chart_id("R&B") == 15
    assert gs.genre_chart_id("shoegaze") is None


def test_un_titulo_que_es_el_genero_se_reconoce_solo_como_palabra():
    assert gs._title_repeats_genre("Pop", "Pop")
    assert gs._title_repeats_genre("Pop Star", "Pop")
    assert gs._title_repeats_genre("El Rock de la Carcel", "Rock")
    assert not gs._title_repeats_genre("Popcorn", "Pop")
    assert not gs._title_repeats_genre("Rocket Man", "Rock")


def test_una_cancion_que_solo_nombra_el_genero_se_descarta_si_no_coincide():
    assert gs._drops_genre_title("Pop", "Hip-Hop/Rap", "Pop")
    assert not gs._drops_genre_title("Pop", "Pop", "Pop")
    assert not gs._drops_genre_title("Babydoll", "Pop", "Pop")


def test_el_feed_sin_entradas_o_sin_preview_no_rompe():
    assert gs.parse_chart_feed({}) == []
    assert gs.parse_chart_feed({"feed": {}}) == []
    assert gs.parse_chart_feed({"feed": {"entry": []}}) == []
    sin_preview = _entry("Sin audio", "Nadie")
    sin_preview.pop("link")
    assert gs.parse_chart_feed(_feed([sin_preview])) == []


def test_el_feed_de_una_sola_entrada_se_normaliza_a_lista():
    pistas = gs.parse_chart_feed(_feed(_entry("Babydoll", "Jamie Miller")))
    assert [t.title for t in pistas] == ["Babydoll"]
    assert pistas[0].preview_url == "https://audio.example/1.m4a"
    assert pistas[0].artwork_url == "https://art.example/170.jpg"
    assert pistas[0].extra["genre"] == "Pop"


# ------------------------------------------------------------- lista iTunes
def test_un_genero_de_itunes_usa_la_lista_de_exitos(usar_itunes):
    pedidos: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        assert "/rss/topsongs/" in str(request.url)
        return httpx.Response(200, json=_feed([
            _entry("Babydoll", "Jamie Miller", "Pop", track_id="1"),
            _entry("Espresso", "Sabrina Carpenter", "Pop", track_id="2"),
        ]))

    usar_itunes(handler, pedidos)
    out = _pedir("Pop")

    assert out["source"] == "itunes-chart"
    assert [t["title"] for t in out["results"]] == ["Babydoll", "Espresso"]
    assert out["count"] == 2
    assert out["results"][0]["preview_url"] == "https://audio.example/1.m4a"
    assert out["results"][0]["extra"]["genre"] == "Pop"
    assert len(pedidos) == 1
    assert "/us/rss/topsongs/limit=50/genre=14/json" in pedidos[0]


def test_un_alias_usa_el_id_del_genero_y_una_entrada_suelta(usar_itunes):
    pedidos: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=_feed(
            _entry("Not Like Us", "Kendrick Lamar", "Hip-Hop/Rap")))

    usar_itunes(handler, pedidos)
    out = _pedir("Hip Hop")

    assert out["source"] == "itunes-chart"
    assert [t["title"] for t in out["results"]] == ["Not Like Us"]
    assert "genre=18/json" in pedidos[0]


def test_la_muestra_se_cachea_por_genero(usar_itunes):
    pedidos: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=_feed(
            _entry("Babydoll", "Jamie Miller", "Pop")))

    usar_itunes(handler, pedidos)
    a = _pedir("Pop")
    b = _pedir("pop")

    assert a["results"] == b["results"]
    assert a["source"] == b["source"] == "itunes-chart"
    assert len(pedidos) == 1, "el segundo pedido sale de la cache"


def test_la_cache_respeta_el_limite_pedido(usar_itunes):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=_feed([
            _entry(f"Cancion {i}", f"Artista {i}", "Pop", track_id=str(i))
            for i in range(5)
        ]))

    usar_itunes(handler)
    assert _pedir("Pop", 2)["count"] == 2
    assert _pedir("Pop", 4)["count"] == 4


# ------------------------------------------------------------- MusicBrainz
def test_un_genero_de_nicho_usa_artistas_de_musicbrainz(usar_itunes, monkeypatch):
    monkeypatch.setattr(gs, "_mb_artists", lambda genre, timeout=None: ["Slowdive",
                                                          "My Bloody Valentine"])
    pedidos: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        term = request.url.params.get("term")
        if term == "Slowdive":
            return httpx.Response(200, json={"results": [
                _song("1", "Alison", "Slowdive", "Shoegaze"),
                _song("2", "Alison (Version)", "Slowdive Tribute Band", "Shoegaze"),
            ]})
        return httpx.Response(200, json={"results": [
            _song("3", "Only Shallow", "My Bloody Valentine", "Shoegaze"),
        ]})

    usar_itunes(handler, pedidos)
    out = _pedir("shoegaze")

    assert out["source"] == "musicbrainz-artists"
    assert [t["title"] for t in out["results"]] == ["Alison", "Only Shallow"]
    assert all("entity=song" in url for url in pedidos)


def test_las_muestras_usan_el_musicbrainz_compartido(monkeypatch):
    from backend.app import artistinfo as ai
    calls: list[tuple] = []

    class FakeMB:
        def artists_by_tag(self, tag, limit=5, *, timeout=None):
            calls.append((tag, limit, timeout))
            return ["Slowdive"]

    fake = FakeMB()
    # Se usa el singleton de artistinfo: el mismo cliente que las fichas.
    monkeypatch.setattr(ai, "_SHARED_MB", fake)
    assert gs._mb_artists("shoegaze", timeout=2.0) == ["Slowdive"]
    assert gs._mb_artists("dream pop") == ["Slowdive"]
    assert calls == [("shoegaze", gs.MUSICBRAINZ_ARTISTS, 2.0),
                     ("dream pop", gs.MUSICBRAINZ_ARTISTS, None)]


def test_una_consulta_vencida_no_toca_musicbrainz_ni_el_throttle(monkeypatch):
    llamadas: list[str] = []
    monkeypatch.setattr(gs, "_mb_artists",
                        lambda genre, timeout=None: llamadas.append(genre) or [])
    assert gs._mb_artists_until("shoegaze", time.monotonic() - 1) == []
    assert llamadas == []


def test_el_tiempo_de_espera_de_musicbrainz_cancela_la_consulta(monkeypatch):
    started = threading.Event()
    release = threading.Event()
    genres: list[str] = []

    def lento(genre: str, timeout=None):
        genres.append(genre)
        started.set()
        release.wait(2.0)
        return ["Slowdive"]

    monkeypatch.setattr(gs, "_mb_artists", lento)
    monkeypatch.setattr(gs, "MB_TIMEOUT_S", 0.05)

    async def correr():
        primera = asyncio.create_task(
            gs._fetch_musicbrainz_songs(None, "shoegaze"))
        while not started.is_set():
            await asyncio.sleep(0.005)
        segunda = asyncio.create_task(
            gs._fetch_musicbrainz_songs(None, "dream pop"))
        return await asyncio.gather(primera, segunda, return_exceptions=True)

    resultados = asyncio.run(correr())
    assert all(isinstance(r, asyncio.TimeoutError) for r in resultados)
    # La segunda esperaba en la cola del unico hilo: su plazo vencio y se fue
    # sin llegar a MusicBrainz (ni al throttle compartido, 1 pet./s).
    assert genres == ["shoegaze"]
    release.set()
    # El hilo unico sigue disponible para la siguiente consulta.
    monkeypatch.setattr(gs, "_mb_artists",
                        lambda genre, timeout=None: ["Slowdive"])
    assert gs._mb_artists_until("otra", time.monotonic() + 1) == ["Slowdive"]
    assert gs._MB_POOL.submit(
        gs._mb_artists_until, "otra", time.monotonic() + 1).result(
            timeout=2.0) == ["Slowdive"]
    # La consulta cancelada nunca corrio al liberarse el hilo.
    assert genres == ["shoegaze"]


def test_si_musicbrainz_falla_cae_a_la_busqueda_por_texto(usar_itunes, monkeypatch):
    def romper(genre: str, timeout=None):
        raise RuntimeError("MusicBrainz no responde")

    monkeypatch.setattr(gs, "_mb_artists", romper)

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"results": [
            _song("1", "Alison", "Slowdive", "Shoegaze"),
        ]})

    usar_itunes(handler)
    out = _pedir("shoegaze")

    assert out["source"] == "itunes-search"
    assert [t["title"] for t in out["results"]] == ["Alison"]


# ----------------------------------------------------------- red caida
def test_la_lista_caida_cae_a_la_busqueda_sin_las_canciones_del_genero(
        usar_itunes, monkeypatch):
    monkeypatch.setattr(gs, "_mb_artists", lambda genre, timeout=None: [])

    def handler(request: httpx.Request) -> httpx.Response:
        if "/rss/topsongs/" in str(request.url):
            return httpx.Response(503)
        return httpx.Response(200, json={"results": [
            _song("1", "Rock", "Stepz", "Hip-Hop/Rap"),
            _song("2", "Everlong", "Foo Fighters", "Alternative"),
        ]})

    usar_itunes(handler)
    out = _pedir("Rock")

    assert out["source"] == "itunes-search"
    assert [t["title"] for t in out["results"]] == ["Everlong"]


def test_sin_red_ni_musicbrainz_devuelve_vacio_sin_romper(usar_itunes, monkeypatch):
    monkeypatch.setattr(gs, "_mb_artists", lambda genre, timeout=None: [])

    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("sin red", request=request)

    usar_itunes(handler)
    out = _pedir("Pop")

    assert out == {"genre": "Pop", "source": "empty", "count": 0, "results": []}


def test_un_genero_vacio_no_toca_la_red(usar_itunes):
    pedidos: list[str] = []
    usar_itunes(lambda request: httpx.Response(500), pedidos)

    out = _pedir("   ")

    assert out["source"] == "empty" and out["results"] == []
    assert pedidos == []


# --------------------------------------------------------------- endpoint
def test_el_endpoint_devuelve_las_muestras(cliente, usar_itunes):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=_feed([
            _entry("Babydoll", "Jamie Miller", "Pop", track_id="1"),
            _entry("Espresso", "Sabrina Carpenter", "Pop", track_id="2"),
        ]))

    usar_itunes(handler)
    r = cliente.get("/api/genre-samples", params={"genre": "Pop", "limit": 2})

    assert r.status_code == 200
    body = r.json()
    assert body["genre"] == "Pop"
    assert body["source"] == "itunes-chart"
    assert body["count"] == 2
    assert [t["title"] for t in body["results"]] == ["Babydoll", "Espresso"]
    assert body["results"][0]["downloadable"] is False


def test_el_endpoint_valida_genero_y_limite(cliente):
    assert cliente.get("/api/genre-samples").status_code == 422
    assert cliente.get("/api/genre-samples",
                       params={"genre": "  "}).status_code == 422
    assert cliente.get("/api/genre-samples",
                       params={"genre": "Pop", "limit": 0}).status_code == 422
    assert cliente.get("/api/genre-samples",
                       params={"genre": "Pop", "limit": 51}).status_code == 422
    assert cliente.get("/api/genre-samples",
                       params={"genre": "Pop", "limit": "x"}).status_code == 422


def test_el_endpoint_no_devuelve_500_si_todo_falla(cliente, usar_itunes,
                                                   monkeypatch):
    monkeypatch.setattr(gs, "_mb_artists", lambda genre, timeout=None: [])

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(503)

    usar_itunes(handler)
    r = cliente.get("/api/genre-samples", params={"genre": "shoegaze"})

    assert r.status_code == 200
    assert r.json() == {"genre": "shoegaze", "source": "empty", "count": 0,
                        "results": []}
