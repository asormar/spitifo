"""Listas hechas para el usuario y listas de genero (T118). Sin red."""
from __future__ import annotations

import asyncio
import threading
import time
from datetime import date
from types import SimpleNamespace

import pytest
from starlette.testclient import TestClient

from backend.app import main, made, recommend
from backend.app.artistinfo import Enricher
from backend.app.importing import Busy, Offline
from backend.app.made_book import WEEKS_FULL, WEEKS_KEPT, MadeBook
from backend.app.main import create_app
from backend.app.storage import set_storage
from backend.app.storage.local import LocalStorage

TODAY = date(2026, 12, 23)  # miercoles; su lunes es el 21
WEEK, NEXT, LAST = "2026-12-21", "2026-12-28", "2026-12-14"


def uid(n: int) -> str:
    return f"{n:08x}-0000-4000-8000-{n:012x}"


def artist_uid(n: int) -> str:
    return uid(0xA0000 + n)


class FakeLB:
    """ListenBrainz con `artists` artistas de 10 canciones cada uno."""

    def __init__(self, artists: int = 40) -> None:
        self.artists = artists
        self.calls: list[str] = []
        self.fail: Exception | None = None
        self.names: dict[int, str] = {}
        self.titles: dict[str, str] = {}
        self.tag = "cumbia"

    def meta(self, mbid: str) -> dict:
        n = int(mbid[:8], 16)
        a = n // 100
        return {
            "recording": {"name": self.titles.get(mbid, f"Tema {n}"), "length": 200_000},
            "artist": {"name": self.names.get(a, f"Artista {a}"), "artists": [
                {"artist_mbid": artist_uid(a), "name": f"Artista {a}"}]},
            "release": {"name": "Disco", "year": 2020, "caa_id": 7,
                        "caa_release_mbid": uid(9)},
            "tag": {"artist": [{"artist_mbid": artist_uid(a), "tag": self.tag,
                                "count": 3}]}}

    async def call(self, path, params=None, body=None, *, background=False):
        self.calls.append(path)
        if self.fail:
            raise self.fail
        if path == "/lb-radio/tags":
            return [{"recording_mbid": uid(a * 100), "source": "artist",
                     "tag_count": 3} for a in range(1, self.artists + 1)]
        if path.startswith("/lb-radio/artist/"):
            a = int(path.split("/")[3][:8], 16) - 0xA0000
            return {"x": [{"recording_mbid": uid(a * 100 + i)} for i in range(10)]}
        if path == "/metadata/recording/":
            return {i: self.meta(i) for i in body["recording_mbids"]}
        kind = path.rsplit("/", 1)[1]
        return [{f"{kind}_mbid": i, "total_listen_count": 1000 - int(i[:8], 16) % 100}
                for i in body[f"{kind}_mbids"]]


@pytest.fixture
def lb(monkeypatch, tmp_path):
    fake = FakeLB()
    monkeypatch.setattr(made, "api", lambda: fake)
    monkeypatch.setattr(made, "_today", lambda: TODAY)
    monkeypatch.setattr(made, "_data_dir", lambda: tmp_path / "made")
    monkeypatch.setattr(made, "MAKER", made.Maker())
    made._SONGS.clear()
    made._PREVIEWS.clear()
    made._GENRE_TASKS.clear()
    return fake


def store(tmp_path, device: str = "d1") -> LocalStorage:
    root = tmp_path / "lib"
    root.mkdir(exist_ok=True)
    return LocalStorage(root, device_id=device)


def inputs(storage, seeds: int = 6, similar: int = 8) -> made.Inputs:
    library, records = {}, {}
    n = 1
    for s in range(seeds):
        key = f"mio {s}"
        library[key] = {"name": f"Mio {s}", "tracks": 3}
        records[key] = {"name": f"Mio {s}", "mbid": artist_uid(900 + s), "similar": [
            {"name": f"Artista {n + i}", "mbid": artist_uid(n + i), "score": 9 - i}
            for i in range(similar)]}
        n += similar
    return made.Inputs(storage, library, records, {k: 1.0 for k in library}, set())


async def settle() -> None:
    while any(not t.done() for t in made.MAKER.tasks.values()):
        await asyncio.gather(*made.MAKER.tasks.values())


@pytest.mark.parametrize("answers, calls, ok", [
    ([(503, None), (200, [1])], 2, True),
    ([(504, None), (504, None)], 2, False),
    ([(200, None), (200, [1])], 2, True),
])
def test_listenbrainz_reintenta_una_vez(monkeypatch, answers, calls, ok):
    monkeypatch.setattr(made, "LB_RETRY_S", 0)
    seen = []

    async def send(path, params, body):
        seen.append(path)
        status, data = answers[len(seen) - 1]
        return status, {}, data

    async def go():
        client = made.ListenBrainzApi()
        monkeypatch.setattr(client, "_send", send)
        return await client.call("/x")
    if ok:
        assert asyncio.run(go()) == [1]
    else:
        with pytest.raises(Busy):
            asyncio.run(go())
    assert len(seen) == calls


def test_musicbrainz_ocupado_se_reintenta(monkeypatch):
    import httpx
    codes, naps = [503, 503, 200], []

    class Fake:
        def _get(self, path, params):
            code = codes.pop(0)
            if code != 200:
                request = httpx.Request("GET", "https://x")
                raise httpx.HTTPStatusError("busy", request=request,
                                            response=httpx.Response(code))
            return {"ok": True}

    async def nap(s):
        naps.append(s)
    monkeypatch.setattr(made, "shared_musicbrainz", Fake)
    monkeypatch.setattr(made.asyncio, "sleep", nap)
    assert asyncio.run(made._mb("artist/x", {})) == {"ok": True}
    assert naps == [made.MB_RETRY_S] * 2


# ------------------------------------------------------------------- genero
def test_genero_mezcla_artistas_y_pagina_sin_repetir(lb):
    async def go():
        a = await made.genre_songs("Cumbia", 0, 50)
        calls = len(lb.calls)
        b = await made.genre_songs("cumbia", 50, 50)
        assert len(lb.calls) == calls  # la segunda pagina sale del disco
        return a, b
    a, b = asyncio.run(go())
    assert a["state"] == "ready" and a["more"] and not a["stale"]
    assert a["total"] == made.GENRE_ARTISTS * made.GENRE_PER_ARTIST
    first = [s["artist"] for s in a["songs"][:made.GENRE_ARTISTS]]
    assert len(set(first)) == made.GENRE_ARTISTS
    ids = [s["source_id"] for s in a["songs"] + b["songs"]]
    assert len(set(ids)) == 100
    song = a["songs"][0]
    assert song["duration_s"] == 200 and song["extra"]["rank"] > 0
    assert song["artwork_url"].endswith("/7-250.jpg")


def test_genero_descarta_lo_que_no_es_para_escuchar(lb):
    lb.artists = 3
    lb.titles = {uid(100): "Intro", uid(101): "Tema (Live)", uid(102): "Alive"}
    out = asyncio.run(made.genre_songs("cumbia", 0, 200))
    titles = {s["title"] for s in out["songs"]}
    assert "Alive" in titles and not titles & {"Intro", "Tema (Live)"}


def test_genero_sin_red_ensena_lo_guardado(lb, monkeypatch):
    assert asyncio.run(made.genre_songs("cumbia", 0, 5))["state"] == "ready"
    monkeypatch.setattr(made, "GENRE_TTL_S", 0)
    lb.fail = Offline("x")
    out = asyncio.run(made.genre_songs("cumbia", 0, 5))
    assert (out["state"], out["stale"], len(out["songs"])) == ("ready", True, 5)


@pytest.mark.parametrize("exc,state", [(Offline("x"), "offline"), (Busy("x"), "busy")])
def test_genero_sin_nada_dice_por_que(lb, exc, state):
    lb.fail = exc
    assert asyncio.run(made.genre_songs("cumbia", 0, 5))["state"] == state


def test_genero_desconocido_queda_vacio(lb):
    lb.artists = 0
    out = asyncio.run(made.genre_songs("bacardi", 0, 5))
    assert (out["state"], out["songs"], out["more"]) == ("empty", [], False)


def test_dos_pantallas_a_la_vez_piden_el_genero_una_vez(lb):
    async def go():
        await asyncio.gather(*(made.genre_songs("cumbia", 0, 5) for _ in range(3)))
    asyncio.run(go())
    assert lb.calls.count("/lb-radio/tags") == 3  # tres tramos, una sola vez


def test_el_guion_y_las_mayusculas_no_cambian_el_genero(lb):
    lb.tag = "Synth-Pop"
    out = asyncio.run(made.genre_songs("synth pop", 0, 200))
    assert out["total"] == made.GENRE_ARTISTS * made.GENRE_PER_ARTIST


# ------------------------------------------------------------------ semanal
def test_semana_se_hace_una_vez_y_se_guarda(lb, tmp_path):
    data = inputs(store(tmp_path))

    async def go():
        first = await made.MAKER.weekly(data)
        await settle()
        ready = await made.MAKER.weekly(data)
        calls = len(lb.calls)
        again = await made.MAKER.weekly(data)
        assert len(lb.calls) == calls
        return first, ready, again
    first, ready, again = asyncio.run(go())
    assert first["state"] == "building"
    assert (ready["state"], ready["week"], ready["next"]) == ("ready", WEEK, NEXT)
    assert ready["count"] == made.WEEK_SONGS and again == ready
    songs = [s for g in ready["groups"] for s in g["songs"]]
    assert len({s["artist"] for s in songs}) == made.WEEK_SONGS
    assert {g["because"] for g in ready["groups"]} == {f"Mio {i}" for i in range(6)}


def test_semana_no_trae_canciones_de_tus_artistas(lb, tmp_path):
    lb.names[1] = "Artista 1 feat. Mio 3"
    book = asyncio.run(made.build_week(inputs(store(tmp_path)), MadeBook(), WEEK))
    artists = {s["artist"] for g in book["groups"] for s in g["songs"]}
    assert "Artista 1 feat. Mio 3" not in artists


def test_semana_siguiente_no_repite_canciones(lb, tmp_path):
    data = inputs(store(tmp_path), similar=6)

    async def go():
        a = await made.build_week(data, MadeBook(), LAST)
        b = await made.build_week(data, MadeBook({LAST: a}), WEEK)
        return a, b
    a, b = asyncio.run(go())
    assert not set(a["ids"]) & set(b["ids"])


def test_semana_con_pocos_artistas(lb, tmp_path):
    out = asyncio.run(made.MAKER.weekly(inputs(store(tmp_path), seeds=2)))
    assert (out["state"], out["have"], out["need"]) == ("few", 2, 5)
    assert not lb.calls


def test_semana_espera_al_perfil(lb, tmp_path):
    data = inputs(store(tmp_path))
    data.profiling = True
    records, data.records = data.records, {}

    async def go():
        assert (await made.MAKER.weekly(data))["state"] == "building"
        assert not lb.calls
        data.records = records  # ya estan los de la biblioteca; el hilo sigue
        await made.MAKER.weekly(data)
        await settle()
        return await made.MAKER.weekly(data)
    assert asyncio.run(go())["state"] == "ready"


def test_sin_fichas_por_un_fallo_no_dice_que_no_hay_nada(news, tmp_path):
    data = inputs(store(tmp_path))
    records, data.records = data.records, {}

    async def go():
        async def both():
            return ((await made.MAKER.weekly(data))["state"],
                    (await made.MAKER.news_now(data))["state"])
        await both()
        await settle()
        failed = await both()
        data.records = records  # MusicBrainz ya contesta
        made.MAKER.failed.clear()
        await both()
        await settle()
        return failed, await both()
    assert asyncio.run(go()) == (("busy", "busy"), ("ready", "ready"))


def test_artistas_que_no_existen_en_el_catalogo_si_es_no_hay_nada(lb, tmp_path):
    data = inputs(store(tmp_path))
    data.records = {k: {"mbid": None, "status": "unknown"} for k in data.library}

    async def go():
        await made.MAKER.weekly(data)
        await settle()
        return await made.MAKER.weekly(data)
    assert asyncio.run(go())["state"] == "empty"


def test_novedades_con_un_artista_nuevo_se_miran_antes(news, tmp_path, monkeypatch):
    few, more = inputs(store(tmp_path), seeds=1), inputs(store(tmp_path), seeds=2)

    async def go():
        await made.MAKER.news_now(few)
        await settle()
        calls = len(news["mb"])
        await made.MAKER.news_now(more)  # recien mirado: espera
        assert len(news["mb"]) == calls and not made.MAKER.running(
            next(iter(made.MAKER.tasks)))
        monkeypatch.setattr(made, "NEWS_AGAIN_S", 0)
        await made.MAKER.news_now(more)
        await settle()
        again = len(news["mb"])
        await made.MAKER.news_now(more)
        await settle()
        return calls, again, len(news["mb"])
    calls, again, last = asyncio.run(go())
    assert again > calls and last == again


def test_semana_sin_red_no_guarda_nada_y_no_insiste(lb, tmp_path):
    data = inputs(store(tmp_path))
    lb.fail = Offline("x")

    async def go():
        await made.MAKER.weekly(data)
        await settle()
        calls = len(lb.calls)
        out = await made.MAKER.weekly(data)
        assert len(lb.calls) == calls
        return out
    assert asyncio.run(go())["state"] == "offline"
    assert data.storage.load_made().weeks == {}


def week(at: float, ident: str) -> dict:
    return {"at": at, "ids": [ident], "artists": [], "groups": [
        {"because": "X", "songs": [made.make_song(ident, "t", "a")]}]}


def test_dos_dispositivos_ven_la_misma_semana(tmp_path):
    a, b = store(tmp_path, "a"), store(tmp_path, "b")
    a.save_made_week(WEEK, week(20.0, "tarde"))
    b.save_made_week(WEEK, week(10.0, "pronto"))
    assert a.load_made().weeks[WEEK]["ids"] == ["pronto"]
    assert b.load_made().weeks[WEEK]["ids"] == ["pronto"]


def test_el_libro_recorta_semanas_viejas(tmp_path):
    storage = store(tmp_path)
    keys = [f"2026-{m:02d}-01" for m in range(1, 13)]
    for i, key in enumerate(keys):
        storage.save_made_week(key, week(float(i), key))
    weeks = storage.load_made().weeks
    assert sorted(weeks) == keys[-WEEKS_KEPT:]
    assert sorted(k for k, w in weeks.items() if w["groups"]) == keys[-WEEKS_FULL:]
    assert all(w["ids"] for w in weeks.values())


def test_un_archivo_roto_no_rompe_la_lista(tmp_path):
    storage = store(tmp_path)
    storage._made_write("made-otro.json", b"{no")
    storage._made_write("made-d1.json", b"[]")
    storage.save_made_week(WEEK, week(1.0, "x"))
    assert list(storage.load_made().weeks) == [WEEK]


# ---------------------------------------------------------------- novedades
def apple(cid: int, name: str, title: str, day: str, **more) -> dict:
    return {"wrapperType": "collection", "collectionId": cid, "artistName": name,
            "collectionName": title, "releaseDate": f"{day}T08:00:00Z",
            "trackCount": 3, "artworkUrl100": "https://x/100x100bb.jpg", **more}


def group(n: int, title: str, day: str, *, kind="Single", second=(), artist=900) -> dict:
    return {"id": uid(n), "title": title, "first-release-date": day,
            "primary-type": kind, "secondary-types": list(second),
            "artist-credit": [{"name": "Mio 0", "artist": {"id": artist_uid(artist)}}]}


def test_novedades_de_musicbrainz_filtra():
    since, wanted = date(2026, 11, 23), {artist_uid(900)}
    rows = made.releases_from({"release-groups": [
        group(1, "Buena", "2026-12-20"), group(2, "Vieja", "2026-01-01"),
        group(3, "Sin dia", "2026-12"), group(4, "Futura", "2026-12-30"),
        group(5, "Directo", "2026-12-20", second=["Live"]),
        group(6, "Remezcla", "2026-12-20", second=["Remix"]),
        group(7, "De otro", "2026-12-20", artist=1),
        group(8, "Programa", "2026-12-20", kind="Broadcast")]}, wanted, since, TODAY)
    assert [r["title"] for r in rows] == ["Buena", "Remezcla"]


def test_novedades_de_itunes_y_union():
    since = date(2026, 11, 23)
    a = made.releases_from_itunes([
        apple(1, "Mio 0 & Otra", "Buena - Single", "2026-12-20"),
        apple(2, "Mio 0", "Corto - EP", "2026-12-21"),
        apple(3, "Mio 0", "Largo", "2026-12-01"),
        apple(4, "Mio 0", "Viejo", "2020-12-01"),
        apple(5, "Varios", "Mezcla", "2026-12-01", collectionType="Compilation"),
    ], since, TODAY)
    assert [(r["title"], r["type"]) for r in a] == [
        ("Buena", "single"), ("Corto", "ep"), ("Largo", "album")]
    b = made.releases_from({"release-groups": [
        group(1, "BUENA", "2026-12-20"), group(2, "Solo MB", "2026-12-22")]},
        {artist_uid(900)}, since, TODAY)
    rows = made.merge_releases(a, b)
    assert [r["title"] for r in rows] == ["Solo MB", "Corto", "Buena", "Largo"]
    assert rows[2]["id"] == "1"  # ante lo mismo, la de iTunes


@pytest.fixture
def news(lb, monkeypatch):
    seen = {"mb": [], "apple": [], "fail": None}

    async def mb(path, params):
        seen["mb"].append(path)
        if seen["fail"]:
            raise seen["fail"]
        if path.startswith("artist/"):
            return {"relations": [
                {"url": {"resource": "https://open.spotify.com/artist/abc"}},
                {"url": {"resource": "https://music.apple.com/us/artist/77"}}]}
        if path == "release":
            return {"releases": [{"title": "R", "media": [{"tracks": [
                {"title": "A", "recording": {
                    "id": uid(5), "title": "A", "length": 100_000,
                    "artist-credit": [{"name": "Mio 0"}]}}]}]}]}
        return {"release-groups": [group(1, "De MB", "2026-12-20")]}

    async def lookup(params):
        seen["apple"].append(params)
        if seen["fail"]:
            raise seen["fail"]
        return [apple(9, "Mio 0", "De iTunes - Single", "2026-12-22")]

    monkeypatch.setattr(made, "_mb", mb)
    monkeypatch.setattr(made, "_itunes_lookup", lookup)
    return seen


def test_novedades_una_revision_al_dia(news, tmp_path):
    data = inputs(store(tmp_path), seeds=1)

    async def go():
        first = await made.MAKER.news_now(data)
        await settle()
        ready = await made.MAKER.news_now(data)
        calls = len(news["mb"])
        made.MAKER = made.Maker()  # reabrir la app: sale del disco
        again = await made.MAKER.news_now(data)
        assert len(news["mb"]) == calls and not made.MAKER.tasks
        return first, ready, again
    first, ready, again = asyncio.run(go())
    assert first["state"] == "building"
    assert [(r["title"], r["tracks"]) for r in ready["releases"]] == [
        ("De iTunes", 3), ("De MB", 1)]
    assert again["releases"] == ready["releases"]
    assert news["apple"][0]["id"] == "77"


def test_novedades_no_dice_que_no_hay_nada_antes_de_mirar_itunes(
        news, tmp_path, monkeypatch):
    data = inputs(store(tmp_path), seeds=1)
    real, gate, seen = made._mb, asyncio.Event(), []

    async def slow(path, params):
        if path == "release-group":
            return {"release-groups": []}
        if path.startswith("artist/"):
            seen.append(path)
            await gate.wait()
        return await real(path, params)
    monkeypatch.setattr(made, "_mb", slow)

    async def go():
        await made.MAKER.news_now(data)
        while not seen:
            await asyncio.sleep(0)
        half = await made.MAKER.news_now(data)
        gate.set()
        await settle()
        return half, await made.MAKER.news_now(data)
    half, done = asyncio.run(go())
    assert half["state"] == "building"
    assert [r["title"] for r in done["releases"]] == ["De iTunes"]


def test_novedades_sin_red_conserva_las_ultimas(news, tmp_path, monkeypatch):
    data = inputs(store(tmp_path), seeds=1)

    async def go():
        await made.MAKER.news_now(data)
        await settle()
        monkeypatch.setattr(made, "NEWS_TTL_S", 0)
        news["fail"] = Offline("x")
        await made.MAKER.news_now(data)
        await settle()
        return await made.MAKER.news_now(data)
    out = asyncio.run(go())
    assert out["state"] == "ready" and len(out["releases"]) == 2


def test_novedades_basta_con_que_conteste_uno(news, tmp_path, monkeypatch):
    data = inputs(store(tmp_path), seeds=1)

    async def go():
        await made.MAKER.news_now(data)
        await settle()
        monkeypatch.setattr(made, "NEWS_TTL_S", 0)

        async def down(path, params):
            raise Busy("503")
        monkeypatch.setattr(made, "_mb", down)
        await made.MAKER.news_now(data)
        await settle()
        return await made.MAKER.news_now(data)
    assert [r["title"] for r in asyncio.run(go())["releases"]] == ["De iTunes"]


def test_novedades_de_otra_biblioteca_no_se_ven(news, tmp_path):
    async def go():
        await made.MAKER.news_now(inputs(store(tmp_path), seeds=1))
        await settle()
        news["fail"] = Offline("x")
        other = inputs(SimpleNamespace(describe=lambda: "otra"), seeds=1)
        await made.MAKER.news_now(other)
        await settle()
        return await made.MAKER.news_now(other)
    out = asyncio.run(go())
    assert (out["state"], out["releases"]) == ("offline", [])


# -------------------------------------------------------------------- rutas
@pytest.fixture
def api(lb, tmp_path, monkeypatch):
    storage = store(tmp_path)
    set_storage(storage)
    monkeypatch.setattr(main, "_enricher", SimpleNamespace(
        ensure_started=lambda: None, status=lambda: {"running": False}))
    monkeypatch.setattr(main, "_register_ytdlp", lambda: None)
    monkeypatch.setitem(main.BY_NAME, "ytdlp", SimpleNamespace(available=lambda: True))
    try:
        with TestClient(create_app(), follow_redirects=False) as client:
            yield client
    finally:
        set_storage(None)


def found(monkeypatch, result):
    async def search(raw, ysrc, **_):
        return {} if result == "busy" else {raw["trackId"]: result}
    monkeypatch.setattr(main, "_buscar_pista_suelta", search)


FULL = {"video": {"id": "dQw4w9WgXcQ", "title": "v", "uploader": "u"},
        "webpage_url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ"}


def test_ruta_resumen_con_biblioteca_vacia(api):
    body = api.get("/api/made").json()
    assert body["weekly"]["state"] == "few" and body["news"]["state"] == "empty"
    assert body["weekly"]["covers"] == [] and body["news"]["count"] == 0


def test_ruta_match(api, monkeypatch):
    found(monkeypatch, FULL)
    track = api.get(f"/api/made/match/{uid(101)}").json()["track"]
    assert track["title"] == "Tema 101" and track["extra"]["match_state"] == "full"
    assert track["extra"]["webpage_url"] == FULL["webpage_url"]
    assert track["artwork_url"].endswith("/7-500.jpg")
    found(monkeypatch, {})
    track = api.get(f"/api/made/match/{uid(101)}").json()["track"]
    assert track["extra"]["match_state"] == "none"
    found(monkeypatch, "busy")
    r = api.get(f"/api/made/match/{uid(101)}")
    assert (r.status_code, r.json()["code"]) == (503, "youtube_busy")


def test_ruta_stream(api, monkeypatch):
    found(monkeypatch, FULL)
    r = api.get(f"/api/made/stream/{uid(101)}?quality=low")
    assert r.status_code == 307
    assert r.headers["location"].startswith("/api/stream?url=")
    assert "dQw4w9WgXcQ" in r.headers["location"] and "quality=low" in r.headers["location"]
    found(monkeypatch, {})
    r = api.get(f"/api/made/stream/{uid(101)}")
    assert (r.status_code, r.json()["code"]) == (404, "not_found")
    found(monkeypatch, "busy")
    assert api.get(f"/api/made/stream/{uid(101)}").status_code == 503


def test_ruta_avance(api, monkeypatch):
    rows = [{"trackName": "Otra", "artistName": "Artista 1", "previewUrl": "https://x/no"},
            {"trackName": "Tema 101 (Bis)", "artistName": "Artista 1", "previewUrl": "https://x/si"}]

    async def search(q, limit):
        return rows
    monkeypatch.setitem(main.BY_NAME, "itunes", SimpleNamespace(_raw_search=search))
    r = api.get(f"/api/made/preview/{uid(101)}")
    assert (r.status_code, r.headers["location"]) == (307, "https://x/si")
    assert api.get(f"/api/made/preview/{uid(102)}").status_code == 404


@pytest.mark.parametrize("path", ["match/x", "stream/x..y", "preview/abc", "release/-1",
                                  "weekly?week=siempre"])
def test_rutas_rechazan_ids_raros(api, path):
    assert api.get(f"/api/made/{path}").status_code in (404, 422)


# ------------------------------------------- calculo fuera del bucle (10wh)
class Gate:
    """Envuelve una funcion de calculo: se para en su thread hasta `open`."""

    def __init__(self, monkeypatch, module, name: str) -> None:
        self.real = getattr(module, name)
        self.inside, self.release = threading.Event(), threading.Event()
        self.calls = 0
        self.freed: list[bool] = []
        monkeypatch.setattr(module, name, self)

    def __call__(self, *args, **kwargs):
        self.calls += 1
        self.inside.set()
        # Si corre en el bucle, nadie puede abrir: vence y queda anotado.
        self.freed.append(self.release.wait(2))
        return self.real(*args, **kwargs)

    async def reached(self) -> None:
        assert await asyncio.to_thread(self.inside.wait, 2)

    async def open(self) -> None:
        self.release.set()


async def opener(gate: Gate) -> None:
    """Solo abre si el bucle sigue vivo mientras se calcula."""
    while not gate.inside.is_set():
        await asyncio.sleep(0.001)
    await gate.open()


def test_la_semana_se_puntua_sin_parar_el_bucle(lb, tmp_path, monkeypatch):
    gate = Gate(monkeypatch, recommend, "candidates")

    async def go():
        book, _ = await asyncio.gather(
            made.build_week(inputs(store(tmp_path)), MadeBook(), WEEK), opener(gate))
        return book
    assert asyncio.run(go())["ids"]
    assert gate.freed == [True]


def test_el_genero_se_clasifica_sin_parar_el_bucle(lb, monkeypatch):
    gate = Gate(monkeypatch, made, "tagged_artists")

    async def go():
        first = asyncio.ensure_future(made.genre_songs("cumbia", 0, 5))
        second = asyncio.ensure_future(made.genre_songs("cumbia", 0, 5))
        await gate.reached()
        first.cancel()  # quien cierra la pantalla no corta al otro
        await gate.open()
        return await second
    assert asyncio.run(go())["state"] == "ready"
    assert gate.freed == [True] and gate.calls == 1


def test_dos_peticiones_a_la_vez_puntuan_la_semana_una_vez(lb, tmp_path, monkeypatch):
    gate = Gate(monkeypatch, recommend, "candidates")
    data = inputs(store(tmp_path))

    async def go():
        assert (await made.MAKER.weekly(data))["state"] == "building"
        await gate.reached()
        assert (await made.MAKER.weekly(data))["state"] == "building"
        await gate.open()
        await settle()
        return await made.MAKER.weekly(data)
    assert asyncio.run(go())["state"] == "ready"
    assert gate.calls == 1


def test_semana_cancelada_al_puntuar_no_guarda_y_se_rehace(lb, tmp_path, monkeypatch):
    gate = Gate(monkeypatch, recommend, "candidates")
    data = inputs(store(tmp_path))

    async def go():
        await made.MAKER.weekly(data)
        await gate.reached()
        (task,) = made.MAKER.tasks.values()
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        assert task.cancelled() and not made.MAKER.failed
        await gate.open()
        assert not data.storage.load_made().weeks
        await made.MAKER.weekly(data)
        await settle()
        return await made.MAKER.weekly(data)
    assert asyncio.run(go())["state"] == "ready"
    assert gate.calls == 2


def test_cambiar_de_storage_al_puntuar_no_mezcla_semanas(lb, tmp_path, monkeypatch):
    gate = Gate(monkeypatch, recommend, "candidates")
    (tmp_path / "a").mkdir(), (tmp_path / "b").mkdir()
    old, new = inputs(store(tmp_path / "a")), inputs(store(tmp_path / "b"), seeds=5)

    async def go():
        await made.MAKER.weekly(old)
        await gate.reached()
        assert (await made.MAKER.weekly(new))["state"] == "building"
        await gate.open()
        await settle()
        return await made.MAKER.weekly(old), await made.MAKER.weekly(new)
    a, b = asyncio.run(go())
    assert {g["because"] for g in a["groups"]} == {f"Mio {i}" for i in range(6)}
    assert {g["because"] for g in b["groups"]} == {f"Mio {i}" for i in range(5)}


def test_lo_que_se_puntua_en_un_thread_no_lo_cambia_nadie(monkeypatch):
    """Descartar y perfilar sustituyen o copian: no tocan lo ya entregado."""
    owner = object()
    before = {"uno"}
    monkeypatch.setattr(main, "_cache_owner", owner)
    monkeypatch.setattr(main, "_cache_values", {"discover": before})
    main._apply_dismissal(owner, "Dos", False)
    assert before == {"uno"} and main._cache_values["discover"] == {"uno", "dos"}
    enricher = Enricher()
    enricher._records = {"a": {}}
    snapshot = enricher.records()
    enricher._remember(enricher._records, "b", {})
    assert snapshot == {"a": {}}
