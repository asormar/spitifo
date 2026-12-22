"""«Traer tu musica de otra app» (T115): API, completado, fuentes y borrado.

OFFLINE: los catalogos y YouTube son falsos (`importing.HTTP_GET`, `OPEN_LOOKUP` y
`main._import_find_source`). La biblioteca es un `LocalStorage` temporal.
"""
from __future__ import annotations

import io
import json
import tempfile
import time
import zipfile
from pathlib import Path

import pytest
from starlette.testclient import TestClient

from backend.app import importing, main
from backend.app.main import create_app
from backend.app.saved import SavedBook
from backend.app.storage import set_storage
from backend.app.storage.local import LocalStorage

from tests.test_importers import PLAYLIST1, SOUNDIIZ, YOUR_LIBRARY, YT_LIBRARY, YT_PLAYLIST


def _zip(files: dict) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for name, data in files.items():
            zf.writestr(name, json.dumps(data, ensure_ascii=False)
                        if not isinstance(data, (str, bytes)) else data)
    return buf.getvalue()


SPOTIFY_ZIP = _zip({"Spotify Account Data/YourLibrary.json": YOUR_LIBRARY,
                    "Spotify Account Data/Playlist1.json": PLAYLIST1})


def _itunes_item(title, artist, album, dur, cover="https://cdn.example/c.jpg"):
    return {"kind": "song", "trackName": title, "artistName": artist,
            "collectionName": album, "trackTimeMillis": dur * 1000,
            "artworkUrl100": cover}


async def open_none(songs):
    """ListenBrainz no conoce ninguna: todas van a iTunes."""
    return [None] * len(songs)


class FakeNet:
    """iTunes y oEmbed falsos. Cuenta las llamadas."""

    def __init__(self):
        self.calls: list[tuple[str, dict | None]] = []
        self.offline = False

    async def __call__(self, url, params=None):
        self.calls.append((url, params))
        if self.offline:
            raise importing.Offline("sin red")
        if (params or {}).get("entity") == "album":
            return {"results": [{"collectionId": 99, "collectionName": "Sal y Ceniza",
                                 "artistName": "Marta Quiroga",
                                 "artworkUrl100": "https://cdn.example/sal.jpg"}]}
        if url.endswith("/lookup"):
            assert params["id"] == 99
            return {"results": [{"wrapperType": "collection"}] + [
                _itunes_item(t, "Marta Quiroga", "Sal y Ceniza", d)
                for t, d in (("Faro", 180), ("Mar, sal y ceniza", 214))]}
        if "oembed" in url:
            return {"title": "Tema de lista", "author_name": "Banda Rara - Topic"}
        q = (params or {}).get("term", "")
        if "Bailar sin ti" in q:
            return {"results": [_itunes_item("Bailar sin ti", "The Paper Lanterns",
                                          "Paper Skies", 187)]}
        if "Luz de octubre" in q:
            return {"results": [_itunes_item("Luz de octubre", "Los Faroles Azules",
                                          "Noches de Cobre", 201)]}
        if "Mar, sal y ceniza" in q:
            return {"results": [_itunes_item("Mar, sal y ceniza (en vivo)", "Marta Quiroga",
                                          "En vivo en Rosario", 230)]}
        return {"results": []}


@pytest.fixture
def api(tmp_path, monkeypatch):
    root = tmp_path / "lib"
    root.mkdir()
    set_storage(LocalStorage(root))
    monkeypatch.setattr(importing, "_data_dir", lambda: tmp_path / "imports")
    monkeypatch.setattr(importing, "WORKER", importing.Worker())
    net = FakeNet()
    monkeypatch.setattr(importing, "HTTP_GET", net)
    monkeypatch.setattr(importing, "OPEN_LOOKUP", open_none)
    monkeypatch.setattr(importing, "ITUNES_MAX_PER_WINDOW", 100000)
    found = {}

    async def finder(song, priority):
        return found.get(song.title, None)

    monkeypatch.setattr(main, "_import_find_source", finder)
    try:
        with TestClient(create_app()) as c:
            yield c, net, found
    finally:
        set_storage(None)


def _read(c, data, service="spotify", name="my_spotify_data.zip", session=None):
    params = {"service": service, "name": name}
    if session:
        params["session"] = session
    return c.post("/api/import/read", params=params, content=data)


def _wait(c, cond, timeout=10.0):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        st = c.get("/api/import/status").json()
        if cond(st):
            return st
        time.sleep(0.05)
    raise AssertionError(f"no llego: {st}")


def _saved(c):
    return {s["id"]: s for s in c.get("/api/saved").json()["songs"]}


# ------------------------------------------------------------ leer y traer
def test_vista_previa_de_spotify(api):
    c, _, _ = api
    r = _read(c, SPOTIFY_ZIP)
    assert r.status_code == 200, r.text
    p = r.json()
    assert p["likes"] == 3 and p["albums"] == 1 and p["artists"] == 2
    assert [(lst["name"], lst["songs"]) for lst in p["lists"]] == [
        ("Para la carretera", 1), ("Vacía", 0)]
    assert p["local"] == 1 and p["in_library"] == 0
    assert p["new_songs"] == 3


def test_el_archivo_subido_no_queda_en_disco(api):
    c, _, _ = api
    tmp = Path(tempfile.gettempdir())
    before = {p.name for p in tmp.glob("spitifo-import-*")}
    assert _read(c, SPOTIFY_ZIP).status_code == 200
    assert _read(c, b"PK\x03\x04roto").status_code == 422
    assert {p.name for p in tmp.glob("spitifo-import-*")} == before


@pytest.mark.parametrize("data,service,code,detected", [
    (b"PK\x03\x04roto", "spotify", "danado", None),
    (YT_LIBRARY.encode(), "spotify", "otro", "youtube"),
    (_zip({"a/StreamingHistory_music_0.json": [{"endTime": "x", "msPlayed": 1}]}),
     "spotify", "incompleto", None),
])
def test_errores_con_codigo(api, data, service, code, detected):
    c, _, _ = api
    r = _read(c, data, service=service)
    assert r.status_code == 422
    assert (r.json()["code"], r.json()["detected"]) == (code, detected)


def test_traer_mete_todo_al_momento_y_completa_en_segundo_plano(api):
    c, net, found = api
    # Una lista propia con el mismo nombre: la importada se renombra.
    c.put("/api/playlists/mia", json={"name": "Para la carretera", "keys": []})
    p = _read(c, SPOTIFY_ZIP).json()
    assert p["lists"][0]["rename"] == "Para la carretera (de Spotify)"
    r = c.post("/api/import/commit", json={"session": p["session"],
                                            "lists": [0, 1]})
    assert r.status_code == 200, r.text
    out = r.json()
    assert out["counts"] == {"likes": 3, "lists": 2, "albums": 1, "artists": 2,
                             "songs": 3}
    # En el acto: las tres canciones, pendientes, con los textos del archivo.
    assert {s["title"] for s in out["songs"]} == {
        "Luz de octubre", "Mar, sal y ceniza (feat. Ñandú Club)",
        "Bailar sin ti - Remastered 2011"}
    assert all(s["id"].startswith("imp:") and s["source"] == "import"
               for s in out["songs"])
    lists = {pl["name"]: pl for pl in c.get("/api/playlists").json()["playlists"]}
    imported = lists["Para la carretera (de Spotify)"]
    assert imported["keys"] == [next(s["id"] for s in out["songs"]
                                     if s["title"] == "Luz de octubre")]
    assert "Vacía" in lists

    st = _wait(c, lambda st: not st["running"])
    batch = st["batches"][0]
    assert batch["service"] == "spotify"
    assert batch["counts"]["songs"] == 4  # + «Faro» del album guardado
    songs = {s["title"]: s for s in _saved(c).values()}
    bailar = songs["Bailar sin ti"]
    assert bailar["imp"]["meta"] == "ok"
    assert bailar["imp"]["orig"]["title"] == "Bailar sin ti - Remastered 2011"
    assert bailar["artwork_url"] == "https://cdn.example/c.jpg"
    assert bailar["duration"] == 187
    # Coincidencia parcial: se pregunta, no se acepta sola.
    mar = songs["Mar, sal y ceniza (feat. Ñandú Club)"]
    assert mar["imp"]["meta"] == "doubt"
    assert mar["imp"]["cand"]["album"] == "En vivo en Rosario"
    # El album guardado se expande en sus canciones (sin duplicar la que ya
    # estaba en me gusta).
    assert songs["Faro"]["album"] == "Sal y Ceniza"
    assert "Mar, sal y ceniza" not in songs
    # El id NO cambia al completarse: la lista sigue apuntando igual.
    lists = {pl["name"]: pl for pl in c.get("/api/playlists").json()["playlists"]}
    assert lists["Para la carretera (de Spotify)"]["keys"] == imported["keys"]
    assert c.get("/api/import/artists").json()["artists"][0]["name"] == "Los Faroles Azules"


def test_reimportar_no_duplica(api):
    c, _, _ = api
    p = _read(c, SPOTIFY_ZIP).json()
    c.post("/api/import/commit", json={"session": p["session"], "lists": []})
    p2 = _read(c, SPOTIFY_ZIP).json()
    assert p2["in_library"] == 3 and p2["new_songs"] == 0
    r = c.post("/api/import/commit", json={"session": p2["session"], "lists": [],
                                            "albums": False, "artists": False})
    assert r.status_code == 422 and r.json()["code"] == "nada"


def test_lo_que_ya_estaba_en_la_biblioteca_no_se_duplica(api):
    c, _, _ = api
    c.put("/api/saved", json={"songs": [{
        "id": "yt:dQw4w9WgXcQ", "title": "Luz de octubre",
        "artist": "Los Faroles Azules", "source": "youtube",
        "source_id": "dQw4w9WgXcQ"}]})
    p = _read(c, SPOTIFY_ZIP).json()
    assert p["in_library"] == 1 and p["new_songs"] == 2
    c.post("/api/import/commit", json={"session": p["session"], "lists": [0]})
    lists = {pl["name"]: pl for pl in c.get("/api/playlists").json()["playlists"]}
    assert lists["Para la carretera"]["keys"] == ["yt:dQw4w9WgXcQ"]


def test_youtube_trae_fuente_y_resuelve_el_titulo(api):
    c, net, _ = api
    data = _zip({"Takeout/x/canciones.csv": YT_LIBRARY,
                 "Takeout/x/listas/Para la carretera-videos.csv": YT_PLAYLIST})
    p = _read(c, data, service="youtube", name="takeout.zip").json()
    out = c.post("/api/import/commit", json={"session": p["session"], "lists": [0]}).json()
    by_title = {s["title"]: s for s in out["songs"]}
    assert by_title["Luz de octubre"]["imp"]["stream"] == "yt:aaaaaaaaaa1"
    assert by_title["Luz de octubre"]["imp"]["src"] == "ok"
    # El video de la lista que no estaba en la biblioteca: sin titulo hasta
    # que se completa por oEmbed.
    assert "" in by_title
    _wait(c, lambda st: not st["running"])
    songs = {s["title"]: s for s in _saved(c).values()}
    assert songs["Tema de lista"]["artist"] == "Banda Rara"
    assert songs["Tema de lista"]["imp"]["stream"] == "yt:bbbbbbbbbb9"


def test_otra_app_con_varios_archivos_en_una_sesion(api):
    c, _, _ = api
    p = _read(c, SOUNDIIZ.encode(), service="other", name="Mis listas.csv").json()
    m3u = b"#EXTM3U\n#EXTINF:100,Banda - Uno\nuno.mp3\n"
    p2 = _read(c, m3u, service="other", name="Coche.m3u", session=p["session"]).json()
    assert p2["session"] == p["session"]
    assert p2["likes"] == 3 and [lst["name"] for lst in p2["lists"]] == ["Coche"]
    out = c.post("/api/import/commit", json={"session": p2["session"], "lists": [0]}).json()
    isrcs = {s["title"]: s["imp"].get("isrc") for s in out["songs"]}
    assert isrcs["Luz de octubre"] == "ESTEST2600001"


# ------------------------------------------------------- casado y fuentes
def test_es_esta_si_y_no(api):
    c, _, _ = api
    p = _read(c, SPOTIFY_ZIP).json()
    c.post("/api/import/commit", json={"session": p["session"], "lists": [],
                                        "albums": False})
    _wait(c, lambda st: not st["running"])
    mar = next(s for s in _saved(c).values() if s["imp"]["meta"] == "doubt")
    r = c.post("/api/import/answer", json={"id": mar["id"], "yes": True})
    assert r.json()["song"]["title"] == "Mar, sal y ceniza (en vivo)"
    assert r.json()["song"]["imp"]["meta"] == "ok"
    assert c.post("/api/import/answer", json={"id": mar["id"], "yes": True}).status_code == 404


def test_reproducir_una_pendiente_busca_la_fuente_y_redirige(api):
    c, _, found = api
    p = _read(c, SPOTIFY_ZIP).json()
    out = c.post("/api/import/commit", json={"session": p["session"], "lists": [],
                                              "albums": False}).json()
    luz = next(s for s in out["songs"] if s["title"] == "Luz de octubre")
    found["Luz de octubre"] = "yt:abcdefghijk"
    r = c.get(f"/api/import/stream/{luz['id'][4:]}?q=high", follow_redirects=False)
    assert r.status_code == 307
    assert r.headers["location"].startswith("/api/stream?url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3Dabcdefghijk")
    assert "q=high" in r.headers["location"]
    assert _saved(c)[luz["id"]]["imp"]["stream"] == "yt:abcdefghijk"
    # La segunda vez ya no busca.
    found.clear()
    assert c.get(f"/api/import/stream/{luz['id'][4:]}", follow_redirects=False).status_code == 307


def test_sin_fuente_queda_no_encontrada_y_se_puede_reintentar(api):
    c, _, found = api
    p = _read(c, SPOTIFY_ZIP).json()
    out = c.post("/api/import/commit", json={"session": p["session"], "lists": [],
                                              "albums": False}).json()
    sid = out["songs"][0]["id"]
    r = c.get(f"/api/import/stream/{sid[4:]}", follow_redirects=False)
    assert r.status_code == 404 and r.json()["code"] == "not_found"
    assert _saved(c)[sid]["imp"]["src"] == "none"
    assert c.post("/api/import/retry", json={}).json()["songs"] >= 1
    assert _saved(c)[sid]["imp"]["src"] == "pending"


def test_sin_red_el_completado_se_para_y_lo_dice(api):
    c, net, _ = api
    net.offline = True
    p = _read(c, SPOTIFY_ZIP).json()
    c.post("/api/import/commit", json={"session": p["session"], "lists": []})
    st = _wait(c, lambda st: st["offline"])
    assert st["running"]
    net.offline = False
    importing.WORKER.kick()


def test_prioridad_y_cambios_desde_rev(api):
    c, _, _ = api
    p = _read(c, SPOTIFY_ZIP).json()
    out = c.post("/api/import/commit", json={"session": p["session"], "lists": [],
                                              "albums": False}).json()
    ids = [s["id"] for s in out["songs"]]
    assert c.post("/api/import/prioritize", json={"ids": ids[:1], "sources": True}).status_code == 200
    assert c.post("/api/import/prioritize", json={"ids": ["yt:dQw4w9WgXcQ"]}).status_code == 422
    _wait(c, lambda st: not st["running"])
    st = c.get("/api/import/status", params={"since": 0}).json()
    assert {s["id"] for s in st.get("songs", [])} >= set(ids) or st.get("reload")


# ----------------------------------------------------------------- borrar
def test_borrar_la_importacion_respeta_lo_que_toco_el_usuario(api):
    c, _, _ = api
    p = _read(c, SPOTIFY_ZIP).json()
    out = c.post("/api/import/commit", json={"session": p["session"],
                                              "lists": [0, 1]}).json()
    _wait(c, lambda st: not st["running"])
    songs = {s["title"]: s for s in _saved(c).values()}
    luz, bailar = songs["Luz de octubre"], songs["Bailar sin ti"]
    # El usuario vuelve a guardar «Bailar sin ti»: ya es suya.
    r = c.put("/api/saved", json={"songs": [{k: bailar[k] for k in (
        "id", "title", "artist", "album", "source", "source_id")}]})
    assert r.status_code == 200
    kept = next(s for s in r.json()["songs"] if s["id"] == bailar["id"])
    assert "batch" not in kept["imp"] and kept["imp"]["meta"] == "ok"
    # Y mete «Luz de octubre» en una lista suya.
    c.put("/api/playlists/mia", json={"name": "Mía", "keys": [luz["id"]]})
    # Y cambia la lista «Vacía» importada.
    vacia = next(pl for pl in c.get("/api/playlists").json()["playlists"]
                 if pl["name"] == "Vacía")
    time.sleep(0.6)
    c.put(f"/api/playlists/{vacia['id']}", json={"name": "Vacía", "keys": [luz["id"]]})

    batch = out["batch"]
    r = c.post("/api/import/delete", json={"batch": batch})
    assert r.status_code == 200, r.text
    left = {s["title"] for s in _saved(c).values()}
    assert left == {"Luz de octubre", "Bailar sin ti"}
    names = {pl["name"] for pl in c.get("/api/playlists").json()["playlists"]}
    assert names == {"Mía", "Vacía"}
    assert c.get("/api/import/status").json()["batches"] == []
    assert c.get("/api/import/artists").json()["artists"] == []
    assert c.post("/api/import/delete", json={"batch": batch}).status_code == 404


# --------------------------------------------------------- modelo y Drive
def test_dejar_de_seguir_a_un_artista(api):
    c, _, _ = api
    p = _read(c, SPOTIFY_ZIP).json()
    c.post("/api/import/commit", json={"session": p["session"], "lists": []})
    names = [a["name"] for a in c.get("/api/import/artists").json()["artists"]]
    assert len(names) == 2
    # Sin distinguir mayusculas; repetirlo no falla y el otro sigue.
    r = c.post("/api/import/unfollow", json={"name": names[0].upper()})
    assert r.json() == {"artists": 1}
    assert c.post("/api/import/unfollow", json={"name": names[0]}).json() == {"artists": 0}
    assert [a["name"] for a in c.get("/api/import/artists").json()["artists"]] == names[1:]
    # Las canciones importadas no se tocan.
    assert len(_saved(c)) >= 3
    for bad in ({}, {"name": " "}, {"name": 3}):
        assert c.post("/api/import/unfollow", json=bad).status_code == 422


def test_libro_con_importadas_round_trip_merge_y_tombstone():
    from backend.app.saved import SavedSong
    imp = {"batch": "b1", "meta": "ok", "src": "ok", "stream": "yt:abcdefghijk",
           "orig": {"title": "Tema - Remastered"}, "svc": "spotify"}
    song = SavedSong(id="imp:0123456789abcdef0123", title="Tema", artist="A",
                     album=None, duration=None, artwork_url=None, source="import",
                     source_id="0123456789abcdef0123", itunes={}, file_key=None,
                     added_at=1.0, updated_at=2.0, imp=imp)
    a = SavedBook()
    a.upsert(song)
    back = SavedBook.from_bytes(a.to_bytes())
    assert back.songs[song.id].imp == imp
    # Otro dispositivo la borra despues: gana el tombstone.
    b = SavedBook.from_bytes(a.to_bytes())
    b.remove(song.id, 3.0)
    merged = a.merge(b)
    assert merged.songs[song.id].deleted
    # Un libro sin importadas da los MISMOS bytes que antes (sin "imp").
    plain = SavedBook()
    assert b'"imp"' not in plain.to_bytes()


def test_imp_invalido_se_rechaza():
    from backend.app.saved import SavedBook
    raw = {"version": 1, "songs": [{
        "id": "imp:0123456789abcdef0123", "title": "T", "artist": "A",
        "album": None, "duration": None, "artwork_url": None,
        "source": "import", "source_id": "0123456789abcdef0123", "itunes": {},
        "file_key": None, "added_at": 1, "updated_at": 1,
        "imp": {"meta": "ok", "src": "ok", "stream": "https://evil"}}]}
    assert SavedBook.from_bytes(json.dumps(raw).encode()).songs == {}
