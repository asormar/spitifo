"""Importar musica (T115): las 14 correcciones de la revision.

Cada prueba lleva el numero del hallazgo. OFFLINE: los catalogos y YouTube son falsos.
"""
from __future__ import annotations

import asyncio
import json
import time

import httpx
import pytest
from starlette.testclient import TestClient

from backend.app import importers as im
from backend.app import importing, main
from backend.app.importing import Busy, Offline, SourceUnavailable
from backend.app.main import create_app
from backend.app.saved import SavedBook
from backend.app.storage import set_storage
from backend.app.storage.local import LocalStorage

from tests.test_import_api import (  # noqa: F401  (api es un fixture)
    SPOTIFY_ZIP, FakeNet, _itunes_item, open_none, _read, _saved, _wait, _zip, api)


# ------------------------------------------------------------------ ayudas
class DeviceStorage(LocalStorage):
    """Un LocalStorage que se porta como la nube: `load_saved` mezcla lo de
    otro dispositivo (`foreign`), pero `save_saved` solo cambia lo propio."""

    costly_writes = False

    def __init__(self, root):
        super().__init__(root)
        self.foreign = SavedBook()
        self.own_loads = 0
        self.writes = 0

    def load_saved(self):
        return super().load_saved().merge(self.foreign)

    def load_own_saved(self):
        self.own_loads += 1
        return LocalStorage.load_saved(self)

    def save_saved(self, change):
        self.writes += 1
        return super().save_saved(change)


def _foreign(n=4, batch="bforeign1"):
    book = SavedBook()
    for i in range(n):
        t = im.Track(title=f"Ajena {i}", artist="Otro Disp", album="Disco")
        sid = f"imp:{im.import_song_hash('spotify', t)}"
        book.upsert(importing._song_for(sid, t, "spotify", batch, time.time() - i))
    return book


@pytest.fixture
def device(tmp_path, monkeypatch):
    """Como `api`, pero con un `DeviceStorage` y un buscador que se puede
    programar: `finder.mode` = None | False | "yt:..." y `finder.calls`."""
    root = tmp_path / "lib"
    root.mkdir()
    st = DeviceStorage(root)
    set_storage(st)
    monkeypatch.setattr(importing, "_data_dir", lambda: tmp_path / "imports")
    monkeypatch.setattr(importing, "WORKER", importing.Worker())
    monkeypatch.setattr(importing, "BACKOFF_FIRST_S", 0.05)
    monkeypatch.setattr(importing, "SRC_IDLE_S", 0.2)
    monkeypatch.setattr(importing, "FLUSH_EVERY_S", 0.3)
    monkeypatch.setattr(importing, "SRC_PAUSE_S", 0.1)
    monkeypatch.setattr(importing, "SRC_PAUSE_PRIORITY_S", 0.05)
    monkeypatch.setattr(importing, "ITUNES_MAX_PER_WINDOW", 100000)
    net = FakeNet()
    monkeypatch.setattr(importing, "HTTP_GET", net)
    monkeypatch.setattr(importing, "OPEN_LOOKUP", open_none)

    class Finder:
        mode = None
        calls: list = []

        async def __call__(self, song, priority):
            self.calls.append(song.id)
            if isinstance(self.mode, Exception):
                raise self.mode
            return self.mode

    finder = Finder()
    finder.calls = []
    monkeypatch.setattr(main, "_import_find_source", finder)
    try:
        with TestClient(create_app()) as c:
            yield c, net, finder, st
    finally:
        set_storage(None)


def _commit(c, zipped=SPOTIFY_ZIP, **kw):
    p = _read(c, zipped).json()
    body = {"session": p["session"], "lists": [], **kw}
    r = c.post("/api/import/commit", json=body)
    assert r.status_code == 200, r.text
    return r.json()


def _csv_zip(n):
    return _zip({"Spotify Account Data/YourLibrary.json": {
        "tracks": [{"artist": f"Artista {i}", "album": f"Disco {i}", "track": f"Tema {i}",
                    "uri": f"spotify:track:T{i:020d}"} for i in range(n)],
        "albums": [], "shows": [], "episodes": [], "bannedTracks": [],
        "artists": [], "bannedArtists": [], "other": []}})


# ---------------------------------------------------- 1. trabajo de otro dispositivo
def test_1_el_trabajo_ajeno_no_se_procesa_ni_hace_bucle(device):
    c, net, finder, st = device
    st.foreign = _foreign(5)
    ids = [s.id for s in st.foreign.songs.values()]
    assert any(s["imp"]["meta"] == "pending" for s in c.get("/api/saved").json()["songs"])
    assert c.post("/api/import/prioritize", json={"ids": ids, "sources": True}).status_code == 200
    time.sleep(0.4)                 # dos vueltas del worker
    assert net.calls == []          # ni los catalogos
    assert finder.calls == []       # ni YouTube
    assert st.writes == 0           # nada que escribir
    assert st.own_loads <= 8        # sin bucle caliente sobre el libro
    stt = c.get("/api/import/status").json()
    assert not stt["running"] and not stt["sources"]
    assert importing.WORKER.progress == {}   # ni un progreso de un lote ajeno


def test_1_reproducir_una_ajena_la_copia_al_libro_propio(device):
    c, _, finder, st = device
    st.foreign = _foreign(1)
    song = next(iter(st.foreign.songs.values()))
    finder.mode = "yt:abcdefghijk"
    r = c.get(f"/api/import/stream/{song.id[4:]}", follow_redirects=False)
    assert r.status_code == 307
    own = LocalStorage.load_saved(st)
    assert own.songs[song.id].imp["stream"] == "yt:abcdefghijk"
    assert own.songs[song.id].imp["src"] == "ok"


# ----------------------------------------------------- 2. escrituras agrupadas
class _CountStorage(LocalStorage):
    def __init__(self, root, costly):
        super().__init__(root)
        self.costly_writes = costly
        self.writes = 0

    def save_saved(self, change):
        self.writes += 1
        return super().save_saved(change)


def _worker_with(tmp_path, monkeypatch):
    monkeypatch.setattr(importing, "_data_dir", lambda: tmp_path / "imports")
    return importing.Worker()


def _seed(storage, n):
    t0 = time.time()

    def add(b):
        for i in range(n):
            t = im.Track(title=f"T{i}", artist="A")
            b.upsert(importing._song_for(f"imp:{im.import_song_hash('spotify', t)}", t, "spotify", "b1", t0 - i))
    storage.save_saved(add)
    storage.writes = 0
    return [s.id for s in storage.load_saved().songs.values()]


@pytest.mark.parametrize("costly,gap,due", [(True, 29, False), (True, 31, True),
                                            (False, 2, False), (False, 4, True)])
def test_2_el_umbral_de_escritura_depende_del_almacen(tmp_path, monkeypatch, costly, gap, due):
    w = _worker_with(tmp_path, monkeypatch)
    root = tmp_path / "lib"
    root.mkdir()
    st = _CountStorage(root, costly)
    ids = _seed(st, 3)
    importing.REGISTRY.change(lambda bs: bs.append({"id": "b1", "service": "spotify"}))
    for sid in ids:
        w._pending[sid] = importing._meta_apply("", "", "none", None)

    async def go():
        w._last_flush = time.monotonic() - gap
        await w._flush(st)
        return st.writes

    assert asyncio.run(go()) == (1 if due else 0)
    # Al terminar o pausar (`force`) se escribe sin esperar.
    w2 = _worker_with(tmp_path, monkeypatch)
    for sid in ids:
        w2._pending[sid] = importing._meta_apply("", "", "none", None)
    st.writes = 0
    asyncio.run(w2._flush(st, force=True))
    assert st.writes == 1


def test_2_muchas_fuentes_son_pocas_escrituras_con_nube(tmp_path, monkeypatch):
    root = tmp_path / "lib"
    root.mkdir()
    st = _CountStorage(root, True)
    set_storage(st)
    monkeypatch.setattr(importing, "_data_dir", lambda: tmp_path / "imports")
    monkeypatch.setattr(importing, "WORKER", importing.Worker())
    monkeypatch.setattr(importing, "ITUNES_MAX_PER_WINDOW", 100000)
    monkeypatch.setattr(importing, "SRC_PAUSE_S", 0.0)
    monkeypatch.setattr(importing, "SRC_IDLE_S", 0.1)
    monkeypatch.setattr(importing, "HTTP_GET", FakeNet())
    monkeypatch.setattr(importing, "OPEN_LOOKUP", open_none)

    found: set = set()

    async def finder(song, priority):
        found.add(song.id)
        return "yt:abcdefghijk"
    monkeypatch.setattr(main, "_import_find_source", finder)
    try:
        with TestClient(create_app()) as c:
            _commit(c, _csv_zip(40))
            _wait(c, lambda s: not s["running"], timeout=20)
            _wait(c, lambda s: len(found) == 40, timeout=20)
            # Las fuentes esperan su turno (30 s con nube): se deja pasar.
            importing.WORKER._last_flush -= 31
            _wait(c, lambda s: not s["sources"], timeout=20)
            songs = _saved(c)
            assert len(songs) == 40
            assert all(s["imp"]["stream"] == "yt:abcdefghijk" for s in songs.values())
    finally:
        set_storage(None)
    # Antes: una escritura por cancion (40+). Ahora: la importacion, el
    # completado y las fuentes, juntos.
    assert st.writes <= 5, st.writes


# ------------------------------------------------- 3. respuestas raras de HTTP
def _http(monkeypatch, handler, url):
    async def go():
        client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        monkeypatch.setattr(importing, "_client", lambda: client)
        try:
            return await importing._http_get_json(url, None)
        finally:
            await client.aclose()
    return asyncio.run(go())


def test_3_oembed_que_no_es_json_no_rompe(monkeypatch):
    oembed = importing.OEMBED
    assert _http(monkeypatch, lambda r: httpx.Response(401, text="Unauthorized"), oembed) == {}
    assert _http(monkeypatch, lambda r: httpx.Response(403, text="Forbidden"), oembed) == {}
    assert _http(monkeypatch, lambda r: httpx.Response(404, text="Not Found"), oembed) == {}
    assert _http(monkeypatch, lambda r: httpx.Response(200, text="<html>portal</html>"),
                 oembed)["error"]
    assert _http(monkeypatch, lambda r: httpx.Response(503, text="x"), oembed)["error"]
    # Un 403 de iTunes es su limite, no «no hay».
    assert _http(monkeypatch, lambda r: httpx.Response(403, text="x"),
                 importing.ITUNES_API + "/search")["error"]


@pytest.mark.parametrize("exc", [httpx.RemoteProtocolError("corte"),
                                 httpx.ConnectError("c")])
def test_3_cualquier_error_de_red_es_offline(monkeypatch, exc):
    def boom(request):
        raise exc
    with pytest.raises(Offline):
        _http(monkeypatch, boom, importing.OEMBED)


def test_3_youtube_title_con_error_pasajero_levanta_busy(monkeypatch):
    async def get(url, params=None):
        return {"error": {"code": 4}}
    monkeypatch.setattr(importing, "HTTP_GET", get)
    with pytest.raises(Busy):
        asyncio.run(importing.youtube_title("abcdefghijk"))


def test_3_una_cancion_rara_no_tumba_el_completado(device):
    c, net, _, _ = device
    orig = net.__call__

    class Picky(FakeNet):
        async def __call__(self, url, params=None):
            if "Luz de octubre" in (params or {}).get("term", ""):
                raise ValueError("respuesta rara")
            return await orig(url, params)

    picky = Picky()
    importing.HTTP_GET = picky
    out = _commit(c, albums=False)
    st = _wait(c, lambda s: not s["running"], timeout=20)
    songs = {s["title"]: s for s in _saved(c).values()}
    assert songs["Luz de octubre"]["imp"]["meta"] == "none"     # se rindio al 3.er intento
    assert songs["Bailar sin ti"]["imp"]["meta"] == "ok"        # las demas siguen
    assert importing.WORKER.task is not None and not importing.WORKER.task.done()
    assert st["batches"][0]["progress"]["done"] == st["batches"][0]["progress"]["total"]
    assert out["counts"]["songs"] == 3


# ---------------------------------------------- 4. un corte no es «sin coincidencia»
def _catalog(tmp_path, monkeypatch, clock):
    monkeypatch.setattr(importing, "_data_dir", lambda: tmp_path)
    real = asyncio.sleep

    async def fast(delay, *a, **k):
        await real(0)
    monkeypatch.setattr(importing.asyncio, "sleep", fast)
    monkeypatch.setattr(importing, "OPEN_LOOKUP", open_none)
    return importing.Catalog(clock=clock)


def test_4_un_corte_del_catalogo_no_se_guarda(tmp_path, monkeypatch):
    d = _catalog(tmp_path, monkeypatch, time.time)

    async def down(url, params=None):
        return {"error": {"code": 4, "status": 503}}
    monkeypatch.setattr(importing, "HTTP_GET", down)

    async def go():
        with pytest.raises(Busy):
            await d.lookup("Tema", "Artista")
    asyncio.run(go())
    assert d.cache == {} and not d._dirty


def test_4_sin_coincidencia_se_guarda_pero_caduca(tmp_path, monkeypatch):
    now = [1_000_000.0]
    d = _catalog(tmp_path, monkeypatch, lambda: now[0])
    calls = []

    async def empty(url, params=None):
        calls.append(url)
        return {"results": []}
    monkeypatch.setattr(importing, "HTTP_GET", empty)

    async def go():
        assert await d.lookup("Tema", "Artista") == ("none", None)
        n = len(calls)
        assert await d.lookup("Tema", "Artista") == ("none", None)
        assert len(calls) == n                                   # de la cache
        now[0] += importing.NONE_TTL_S + 1
        assert await d.lookup("Tema", "Artista") == ("none", None)
        assert len(calls) > n                                    # caduco: se busca otra vez
    asyncio.run(go())


def test_4_la_cache_de_deezer_se_borra(tmp_path, monkeypatch):
    d = _catalog(tmp_path, monkeypatch, time.time)
    (tmp_path / "deezer-cache.json").write_text(json.dumps({"a|t|": {"title": "x"}}), encoding="utf-8")
    d.load_cache()
    assert d.cache == {} and not (tmp_path / "deezer-cache.json").exists()


# ------------------------------------------------ 5. el cliente sigue atento a fuentes
def test_5_las_fuentes_pendientes_cuentan_como_trabajo():
    w = importing.Worker()
    assert not w.sources_pending()           # sin buscador no hay trabajo
    w.find_source = lambda *a: None
    assert w.sources_pending()               # hay fuentes por preparar
    w._src_rest = False
    assert not w.sources_pending()
    w.src_priority["imp:x"] = None
    assert w.sources_pending()
    w.src_priority.clear()
    w._pending_src["imp:x"] = lambda s: s
    assert w.sources_pending()


def test_5_el_estado_dice_si_quedan_fuentes_y_termina(device):
    c, _, finder, _ = device
    finder.mode = "yt:abcdefghijk"
    st0 = c.get("/api/import/status").json()
    assert "epoch" in st0 and st0["sources"] is False
    _commit(c, albums=False)
    seen = []
    end = time.monotonic() + 15
    while time.monotonic() < end:
        st = c.get("/api/import/status").json()
        seen.append((st["running"], st["sources"]))
        if not st["running"] and not st["sources"]:
            break
        time.sleep(0.05)
    assert seen[-1] == (False, False)
    assert any(s for _, s in seen)           # se avisa mientras quedan fuentes
    assert all(s["imp"]["stream"] for s in _saved(c).values())


# ------------------------------------------------- 6. «Buscarlas otra vez» avisa
def test_6_buscarlas_otra_vez_dice_que_canciones_cambiaron(api):
    c, _, _ = api
    out = _commit(c, albums=False)
    sid = out["songs"][0]["id"]
    assert c.get(f"/api/import/stream/{sid[4:]}", follow_redirects=False).status_code == 404
    rev = c.get("/api/import/status").json()["rev"]
    assert c.post("/api/import/retry", json={}).json()["songs"] >= 1
    st = c.get("/api/import/status", params={"since": rev}).json()
    assert not st.get("reload")
    got = {s["id"]: s for s in st["songs"]}
    assert got[sid]["imp"]["src"] == "pending"


# ----------------------------------------- 7. sin red expandiendo un album
def test_7_sin_red_al_expandir_un_album_espera_y_sigue(device):
    c, net, _, _ = device
    net.offline = True
    _commit(c)                                # con el album guardado
    _wait(c, lambda s: s["offline"])
    time.sleep(0.4)
    assert importing.WORKER.task is not None and not importing.WORKER.task.done()
    net.offline = False
    _wait(c, lambda s: not s["running"] and not s["offline"], timeout=15)
    assert "Faro" in {s["title"] for s in _saved(c).values()}


# ------------------------------------------ 8. el backend se reinicio
def test_8_otro_arranque_o_un_rev_futuro_piden_recargar():
    w = importing.Worker()
    w._bump("imp:a")
    assert w.changed_since(0) == ["imp:a"]
    assert w.changed_since(1) == []
    assert w.changed_since(800) is None                       # rev que no he tenido
    assert w.changed_since(0, epoch="otro") is None           # otro arranque
    assert w.changed_since(0, epoch=w.epoch) == ["imp:a"]


def test_8_el_estado_manda_recarga_tras_un_reinicio(api):
    c, _, _ = api
    st = c.get("/api/import/status", params={"since": 800}).json()
    assert st["reload"] is True
    epoch = st["epoch"]
    assert not c.get("/api/import/status", params={"since": 0, "epoch": epoch}).json().get("reload")
    assert c.get("/api/import/status", params={"since": 0, "epoch": "viejo"}).json()["reload"] is True


# ------------------------- 9 y 11. sin poder buscar, ni bucle ni «no encontrada»
def test_9_sin_poder_buscar_no_se_insiste_ni_se_marca(device, monkeypatch):
    c, _, finder, st = device
    monkeypatch.setattr(importing, "SRC_BACKOFF_FIRST_S", 30.0)
    finder.mode = False                       # YouTube apagado, cortacircuitos abierto
    _commit(c, albums=False)
    _wait(c, lambda s: not s["running"])
    loads0 = st.own_loads
    time.sleep(0.5)                 # mas de dos vueltas del worker
    assert len(finder.calls) <= importing.SOURCE_CONCURRENCY      # una tanda y a esperar
    assert st.own_loads - loads0 <= 4                             # sin releer el libro sin parar
    assert all(s["imp"]["src"] == "pending" for s in _saved(c).values())
    assert c.get("/api/import/status").json()["sources"] is True  # el trabajo sigue ahi


def test_11_no_se_pudo_buscar_no_es_no_encontrada(device):
    c, _, finder, _ = device
    out = _commit(c, albums=False)
    sid = out["songs"][0]["id"]
    finder.mode = False
    r = c.get(f"/api/import/stream/{sid[4:]}", follow_redirects=False)
    assert r.status_code == 503 and r.json()["code"] == "busy"
    finder.mode = Offline("sin red")
    r = c.get(f"/api/import/stream/{sid[4:]}", follow_redirects=False)
    assert r.status_code == 503 and r.json()["code"] == "offline"
    assert _saved(c)[sid]["imp"]["src"] == "pending"              # sin marcar
    finder.mode = None                                            # ahora si: no existe
    r = c.get(f"/api/import/stream/{sid[4:]}", follow_redirects=False)
    assert r.status_code == 404 and r.json()["code"] == "not_found"
    assert _saved(c)[sid]["imp"]["src"] == "none"


# --------------------------------- 10. borrar mientras se expanden albumes
@pytest.mark.parametrize("how", ["registro", "borrando"])
def test_10_un_album_de_un_lote_borrado_no_deja_huerfanas(tmp_path, monkeypatch, how):
    w = _worker_with(tmp_path, monkeypatch)
    root = tmp_path / "lib"
    root.mkdir()
    st = LocalStorage(root)
    t = im.Track(title="Faro", artist="Marta", album="Sal")
    song = importing._song_for(f"imp:{im.import_song_hash('spotify', t)}", t, "spotify", "b9", time.time())
    w._new_songs = [song]
    w._staged_albums = [("b9", 0, "ok")]
    w._staged_keys = {("b9", 0)}
    if how == "registro":
        importing.REGISTRY.change(lambda bs: bs.clear())          # el lote ya no esta
    else:
        importing.REGISTRY.change(lambda bs: bs.append({"id": "b9", "service": "spotify",
                                                        "albums": [{"state": "pending"}]}))
        w.discard_batch("b9")                                     # lo estan borrando
    asyncio.run(w._flush(st, force=True))
    assert st.load_saved().songs == {}
    assert w._new_songs == [] and w._staged_albums == []


def test_10_borrar_la_importacion_purga_lo_que_espera(device):
    c, _, _, _ = device
    out = _commit(c, albums=False)
    batch = c.get("/api/import/status").json()["batches"][0]["id"]
    importing.WORKER._new_songs = [importing._song_for(
        "imp:" + "e" * 20, im.Track("Huerfana", "X"), "spotify", batch, time.time())]
    assert c.post("/api/import/delete", json={"batch": batch}).status_code == 200
    assert importing.WORKER._new_songs == []
    assert out["counts"]["songs"] == 3


# ---------------------------------------- 12. el tope de canciones
def test_12_pasado_el_tope_las_listas_solo_apuntan_a_lo_guardado(api, monkeypatch):
    c, _, _ = api
    monkeypatch.setattr(im, "MAX_TRACKS", 2)
    items = [{"track": {"trackName": f"Tema {i}", "artistName": "Banda",
                        "albumName": "Disco", "trackUri": f"spotify:track:T{i:020d}"},
              "episode": None, "audiobook": None, "localTrack": None,
              "addedDate": "2026-05-02"} for i in range(4)]
    z = _zip({"Spotify Account Data/Playlist1.json": {"playlists": [
        {"name": "Larga", "lastModifiedDate": "2026-10-01", "items": items,
         "description": None, "numberOfFollowers": 0}]}})
    p = _read(c, z).json()
    out = c.post("/api/import/commit", json={"session": p["session"], "lists": [0],
                                              "albums": False}).json()
    assert len(out["songs"]) == 2
    pl = next(p for p in c.get("/api/playlists").json()["playlists"] if p["name"] == "Larga")
    saved = _saved(c)
    assert len(pl["keys"]) == 2 and all(k in saved for k in pl["keys"])


# ----------------------------------------------------- 14. memoria del ZIP
def test_14_en_el_telefono_el_tope_de_entrada_es_menor(monkeypatch):
    assert im.entry_cap() == im.MAX_ENTRY_BYTES
    monkeypatch.setenv("SPITIFO_PLATFORM", "android")
    assert im.entry_cap() == im.MAX_ENTRY_BYTES_ANDROID <= 64 * 1024 * 1024
    monkeypatch.setattr(im, "MAX_ENTRY_BYTES_ANDROID", 1024 * 1024)
    data = _zip({"YourLibrary.json": b" " * (3 * 1024 * 1024)})
    with pytest.raises(im.ImportFileError) as e:
        im.parse_upload("x.zip", data)
    assert e.value.code == "grande"


def test_14_la_entrada_se_devuelve_sin_copiarla():
    import io
    import zipfile
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("YourLibrary.json", json.dumps({"tracks": [{"artist": "A", "album": "B",
                                                                 "track": "C", "uri": "u"}],
                                                    "albums": [], "artists": []}))
    with zipfile.ZipFile(io.BytesIO(buf.getvalue())) as zf:
        info = zf.infolist()[0]
        got = im._read_entry(zf, info, im._Budget())
    assert isinstance(got, bytearray)                      # sin `bytes(out)`
    assert len(im.parse_upload("x.zip", buf.getvalue()).likes) == 1


# ======================== segunda revision (hallazgos 1-10) ========================
def _own(tmp_path, monkeypatch, costly=True, n=3, batch="b1", meta="ok"):
    """Worker + almacen propio con `n` canciones del lote `batch` (registrado)."""
    w = _worker_with(tmp_path, monkeypatch)
    root = tmp_path / "lib"
    root.mkdir()
    st = _CountStorage(root, costly)
    ids = _seed(st, n)

    def fix(b):
        for sid in ids:
            cur = b.songs[sid]
            b.upsert(importing.replace(cur, imp={**cur.imp, "batch": batch, "meta": meta}))
    st.save_saved(fix)
    st.writes = 0
    importing.REGISTRY.change(lambda bs: bs.append({"id": batch, "service": "spotify"}))
    return w, st, ids


async def _stop(w):
    for t in (w.task, w.src_task):
        t.cancel()
        try:
            await t
        except asyncio.CancelledError:
            pass


def test_r1_priorizar_fuentes_no_fuerza_el_volcado_con_nube(tmp_path, monkeypatch):
    w, st, ids = _own(tmp_path, monkeypatch)
    monkeypatch.setattr(importing, "WORKER", w)
    monkeypatch.setattr(importing, "SRC_PAUSE_S", 0.0)
    monkeypatch.setattr(importing, "SRC_PAUSE_PRIORITY_S", 0.0)
    monkeypatch.setattr(importing, "SRC_IDLE_S", 0.1)

    async def finder(song, priority):
        return "yt:abcdefghijk"

    async def go():
        w.ensure(lambda: st, finder)
        for _ in range(4):                       # el usuario recorre la lista
            w.prioritize(ids, sources=True)
            await asyncio.sleep(0.15)
        assert st.writes == 0 and len(w._pending_src) == 3   # esperan su turno
        w._last_flush -= 31
        await asyncio.sleep(0.5)
        got = (st.writes, len(w._pending_src))
        await _stop(w)
        return got

    assert asyncio.run(go()) == (1, 0)


def test_r1_reproducir_si_guarda_al_momento_solo_esa_fuente(tmp_path, monkeypatch):
    w, st, ids = _own(tmp_path, monkeypatch)
    monkeypatch.setattr(importing, "WORKER", w)

    async def finder(song, priority):
        return "yt:abcdefghijk"
    w.find_source = finder
    assert asyncio.run(importing.find_stream(ids[0], st, priority=True)) == "yt:abcdefghijk"
    assert st.writes == 1
    book = st.load_saved()
    assert book.songs[ids[0]].imp["stream"] and not book.songs[ids[1]].imp.get("stream")


def test_r2_la_red_intermitente_no_deja_canciones_sin_datos(tmp_path, monkeypatch):
    w, st, ids = _own(tmp_path, monkeypatch, meta="pending")
    songs = list(st.load_saved().songs.values())[:2]
    for _ in range(6):                           # una sale bien, la otra falla por red
        with pytest.raises(Offline):
            w._digest(songs, [None, Offline("corte")])
        w._digest(songs, [None, Busy("5xx")])    # «ocupada»: descansa, no para a las demas
    assert w._pending == {} and w._fails == {}
    for _ in range(3):                           # un error de formato propio si cuenta
        with pytest.raises(ValueError):
            w._digest(songs, [None, ValueError("rara")])
    assert songs[1].id in w._pending


def test_r3_si_borrar_falla_el_lote_no_queda_en_gone(tmp_path, monkeypatch):
    w, st, _ = _own(tmp_path, monkeypatch, batch="b9")
    monkeypatch.setattr(importing, "WORKER", w)
    importing.REGISTRY.change(lambda bs: bs[0].update(albums=[{"state": "pending"}]))

    def boom(change):
        raise OSError("sin red")
    monkeypatch.setattr(st, "save_saved", boom)
    with pytest.raises(OSError):
        importing.delete_batch("b9", st, lambda *a: None)
    assert "b9" not in w._gone                   # sus albumes siguen su curso
    assert any(b["id"] == "b9" for b in importing.REGISTRY.load())


def test_r4_busy_no_es_sin_conexion(tmp_path, monkeypatch):
    monkeypatch.setattr(importing, "BACKOFF_FIRST_S", 0.01)
    w = _worker_with(tmp_path, monkeypatch)
    asyncio.run(w._pause(None, Busy("limita")))
    assert w.offline is False
    asyncio.run(w._pause(None, Offline("sin red")))
    assert w.offline is True
    asyncio.run(w._pause(None, Busy("limita")))   # volvio la red
    assert w.offline is False


def test_r4_el_stream_con_busy_responde_busy(device):
    c, _, finder, _ = device
    sid = _commit(c, albums=False)["songs"][0]["id"]
    finder.mode = Busy("limita")
    r = c.get(f"/api/import/stream/{sid[4:]}", follow_redirects=False)
    assert r.status_code == 503 and r.json()["code"] == "busy"


def test_r5_el_rev_no_incluye_lo_que_cambia_a_mitad(device, monkeypatch):
    c, _, _, _ = device
    w = importing.WORKER
    st0 = c.get("/api/import/status").json()
    real = w.changed_since

    def racing(rev, epoch=None):
        out = real(rev, epoch)
        w._bump("imp:zz")                         # cambia justo despues de calcular los ids
        return out
    monkeypatch.setattr(w, "changed_since", racing)
    st = c.get("/api/import/status", params={"since": st0["rev"], "epoch": st0["epoch"]}).json()
    assert st["rev"] < w.changed["imp:zz"]
    assert "imp:zz" in real(st["rev"])            # la proxima vez se manda


def test_r6_una_no_encontrada_no_se_vuelve_a_buscar(device):
    c, _, finder, _ = device
    sid = _commit(c, albums=False)["songs"][0]["id"]
    _wait(c, lambda s: not s["sources"], timeout=15)    # el buscador no halla nada: src none
    assert _saved(c)[sid]["imp"]["src"] == "none"
    n = len(finder.calls)
    for _ in range(2):
        r = c.get(f"/api/import/stream/{sid[4:]}", follow_redirects=False)
        assert r.status_code == 404 and r.json()["code"] == "not_found"
    assert len(finder.calls) == n


def test_r7_no_se_busca_de_un_lote_borrado_ni_de_una_ya_tocada(tmp_path, monkeypatch):
    w, st, ids = _own(tmp_path, monkeypatch)
    monkeypatch.setattr(importing, "WORKER", w)
    monkeypatch.setattr(importing, "SRC_IDLE_S", 0.1)
    calls = []

    async def finder(song, priority):
        calls.append(song.id)
        return "yt:abcdefghijk"

    async def go():
        w._gone.add("b1")                         # el lote se esta borrando
        w.ensure(lambda: st, finder)
        w.prioritize(ids, sources=True)
        await asyncio.sleep(0.4)
        await _stop(w)
    asyncio.run(go())
    assert calls == []
    # Al tocar una cancion, sale de la cola de fondo (su foto ya no vale).
    w.find_source = finder
    w._src_queue = importing.deque(st.load_saved().songs.values())
    asyncio.run(importing.find_stream(ids[0], st, priority=True))
    assert ids[0] not in {s.id for s in w._src_queue} and len(w._src_queue) == 2


def test_r8_la_prioritaria_que_espera_volcado_no_se_repite(tmp_path, monkeypatch):
    w, st, ids = _own(tmp_path, monkeypatch, meta="pending")
    book = st.load_saved()
    w._pending[ids[0]] = importing._meta_apply("", "", "none", None)
    w.priority[ids[0]] = None
    got = {s.id for s in w._todo(book, 10)}
    assert ids[0] not in got and got == set(ids[1:])


def test_r9_una_copia_de_otro_dispositivo_no_se_completa_aqui(tmp_path, monkeypatch):
    w, st, ids = _own(tmp_path, monkeypatch, batch="bajeno", meta="pending")  # sin registrar aqui
    importing.REGISTRY.change(lambda bs: bs.clear())
    book = st.load_saved()
    w.priority[ids[0]] = None
    assert w._todo(book, 10) == []
    w.src_priority[ids[0]] = None
    w.background_sources = True

    def meta_ok(b):
        for sid in ids:
            b.upsert(importing.replace(b.songs[sid], imp={**b.songs[sid].imp, "meta": "ok"}))
    st.save_saved(meta_ok)
    assert asyncio.run(w._pick_sources(st, set())) == []
    w._resumed = False
    w._resume(st.load_saved())
    assert w.progress == {}                       # ni un progreso de un lote ajeno
    # Con el lote registrado aqui, si se hace.
    importing.REGISTRY.change(lambda bs: bs.append({"id": "bajeno", "service": "spotify"}))
    w._src_queue_at = float("-inf")
    assert len(asyncio.run(w._pick_sources(st, set()))) == importing.SOURCE_CONCURRENCY


def test_r10_el_sondeo_para_con_el_buscador_en_su_espera_maxima():
    w = importing.Worker()
    w.find_source = lambda *a: None
    assert w.sources_pending()
    w._bo_src.next()
    assert w.sources_pending()                    # una primera espera: aun se mira
    for _ in range(12):
        w._bo_src.next()
    assert not w.sources_pending()                # YouTube sigue sin poder: no se pregunta
    w._pending_src["imp:x"] = lambda s: s
    assert w.sources_pending()                    # pero lo que falta por escribir si cuenta
    w._pending_src.clear()
    w.poke_sources()                              # «Buscarlas otra vez» lo reactiva
    assert w.sources_pending()


# ------------------------------------------------- T117: restos de la revision 3
def _book_of(n, batch, age, **imp):
    """`n` canciones de un lote que nadie toca desde hace `age` segundos."""
    book = SavedBook()
    for i in range(n):
        t = im.Track(title=f"Huerfana {i}", artist="Alguien", album="Disco")
        sid = f"imp:{im.import_song_hash('spotify', t)}"
        s = importing._song_for(sid, t, "spotify", batch, time.time() - age - i)
        book.upsert(importing.replace(s, imp={**s.imp, **imp}))
    return book


def _device(tmp_path, monkeypatch, foreign=None):
    monkeypatch.setattr(importing, "_data_dir", lambda: tmp_path / "imports")
    root = tmp_path / "lib"
    root.mkdir()
    st = DeviceStorage(root)
    if foreign is not None:
        st.foreign = foreign
    return st


VIEJO = importing.ADOPT_AFTER_S + 3600


def test_t117_un_lote_abandonado_se_adopta_y_se_completa(device):
    c, net, finder, st = device
    finder.mode = "yt:abcdefghijk"
    st.foreign = _book_of(3, "bviejo", VIEJO)    # el movil de antes
    importing.WORKER._adopt_at = float("-inf")
    c.post("/api/import/prioritize", json={"ids": list(st.foreign.songs), "sources": True})
    deadline = time.time() + 12
    while time.time() < deadline:
        songs = LocalStorage.load_saved(st).songs
        if len(songs) == 3 and all(s.imp["meta"] != "pending" and s.imp["src"] != "pending"
                                   for s in songs.values()):
            break
        time.sleep(0.1)
    else:
        raise AssertionError("no se completaron")
    # Se ve asi tambien en la mezcla de todos los dispositivos.
    assert all(s.imp["stream"] == "yt:abcdefghijk" for s in st.load_saved().songs.values())
    assert importing.REGISTRY.load() == []       # no aparece como importacion de aqui


@pytest.mark.parametrize("case", ["activo", "terminado", "propio", "borrandose"])
def test_t117_no_se_adopta_lo_que_no_esta_abandonado(tmp_path, monkeypatch, case):
    st = _device(tmp_path, monkeypatch, _book_of(3, "bx", VIEJO))
    gone = set()
    if case == "activo":        # una sola tocada hace poco: el otro sigue con el
        s = next(iter(st.foreign.songs.values()))
        st.foreign.upsert(importing.replace(s, updated_at=time.time()))
    elif case == "terminado":
        st.foreign = _book_of(3, "bx", VIEJO, meta="ok", src="ok", stream="yt:abcdefghijk")
    elif case == "propio":
        importing.REGISTRY.change(lambda bs: bs.append({"id": "bx"}))
    else:
        gone.add("bx")
    assert importing._adopt_orphans(st, gone) == set()
    assert st.writes == 0 and importing.ADOPTED.load() == []


def test_t117_lo_adoptado_nunca_gana_a_un_cambio_de_su_dueno(tmp_path, monkeypatch):
    st = _device(tmp_path, monkeypatch, _book_of(1, "bx", VIEJO))
    sid, original = next(iter(st.foreign.songs.items()))
    assert importing._adopt_orphans(st, set()) == {"bx"}
    w = importing.Worker()
    w._pending[sid] = importing._meta_apply("", "", "none", None)
    # El dueño vuelve y borra el lote antes de que esto se escriba.
    st.foreign.remove(sid, original.updated_at + 60)
    asyncio.run(w._flush(st, force=True))
    assert LocalStorage.load_saved(st).songs[sid].imp["meta"] == "none"
    assert st.load_saved().songs[sid].deleted    # sigue borrada


def test_t117_adoptar_no_revive_una_borrada_aqui(tmp_path, monkeypatch):
    st = _device(tmp_path, monkeypatch, _book_of(2, "bx", VIEJO))
    sid = next(iter(st.foreign.songs))
    st.save_saved(lambda b: b.remove(sid, time.time()))
    importing._adopt_orphans(st, set())
    assert st.load_saved().songs[sid].deleted


def test_t117_una_cancion_ocupada_no_frena_a_las_demas(device, monkeypatch):
    c, _, _, _ = device
    real = importing.Catalog.lookup

    async def lookup(self, title, artist, **kw):
        if title == "Tema 0":
            raise Busy("esta no la da")
        return await real(self, title, artist, **kw)
    monkeypatch.setattr(importing.Catalog, "lookup", lookup)
    monkeypatch.setattr(importing, "BACKOFF_FIRST_S", 5.0)   # una pausa se notaria
    _commit(c, _csv_zip(80), albums=False)
    t0 = time.time()
    while time.time() - t0 < 4.5:
        left = [s["title"] for s in _saved(c).values() if s["imp"]["meta"] == "pending"]
        if left == ["Tema 0"]:
            break
        time.sleep(0.05)
    assert left == ["Tema 0"]        # las otras 79, sin esperar ninguna pausa


def test_t117_un_album_ocupado_no_frena_canciones_ni_albumes(tmp_path, monkeypatch):
    w, st, ids = _own(tmp_path, monkeypatch, meta="pending")
    importing.REGISTRY.change(lambda bs: bs[0].update(albums=[
        {"artist": "A", "album": "Malo", "state": "pending"},
        {"artist": "A", "album": "Bueno", "state": "pending"}]))

    class Fake:
        async def album_tracks(self, artist, album):
            if album == "Malo":
                raise Busy("no")
            return []
    w.catalog = Fake()

    async def go():
        with pytest.raises(Busy):
            await w._albums(st)
        return await w._albums(st)
    assert asyncio.run(go()) is True
    assert w._staged_albums == [("b1", 1, "none")]


def test_t117_el_catalogo_limitando_a_todas_si_pausa(tmp_path, monkeypatch):
    w, st, _ = _own(tmp_path, monkeypatch, meta="pending")
    songs = list(st.load_saved().songs.values())
    for _ in range(3):
        assert len(w._todo(st.load_saved(), 10)) == 3
        with pytest.raises(Busy):
            w._digest(songs, [Busy("x")] * 3)
    assert w._todo(st.load_saved(), 10) == []    # a la tercera, turno para otras
    assert not any(w._stuck(s.id) for s in songs)   # siguen contando como pendientes


def test_t117_una_fuente_ocupada_no_frena_a_las_demas(tmp_path, monkeypatch):
    w, st, ids = _own(tmp_path, monkeypatch)
    monkeypatch.setattr(importing, "WORKER", w)
    monkeypatch.setattr(importing, "SRC_PAUSE_S", 0.0)
    naps = []

    async def finder(song, priority):
        return False if song.id == ids[0] else "yt:abcdefghijk"

    async def nap(delay, ev):
        naps.append(delay)
        await asyncio.sleep(0.01)
    monkeypatch.setattr(w, "_nap", nap)

    async def go():
        w.ensure(lambda: st, finder)
        for _ in range(40):
            await asyncio.sleep(0.05)
            if len(w._pending_src) == 2:
                break
        await _stop(w)
    w._src_queue = importing.deque(sorted(st.load_saved().songs.values(), key=lambda s: s.id != ids[0]))
    w._src_queue_at = time.monotonic()
    asyncio.run(go())
    assert set(w._pending_src) == set(ids[1:]) and naps == []
    assert w._resting(f"src:{ids[0]}")


def test_t117_si_falla_a_medias_borrar_otra_vez_lo_termina(tmp_path, monkeypatch):
    w, st, ids = _own(tmp_path, monkeypatch, batch="b9")
    monkeypatch.setattr(importing, "WORKER", w)
    pl = importing.Playlist(id="imp1", name="Traida", keys=list(ids), updated_at=100.0)
    st.save_playlist(lambda pb: pb.upsert(pl))
    importing.REGISTRY.change(lambda bs: bs[0].update(playlists=[{"id": "imp1", "updated_at": 100.0}]))
    real = st.save_playlist

    def boom(change):
        raise OSError("sin red")
    monkeypatch.setattr(st, "save_playlist", boom)
    with pytest.raises(OSError):
        importing.delete_batch("b9", st, lambda *a: None)
    # Nada a medias: la lista sigue entera, con sus canciones.
    assert not any(s.deleted for s in st.load_saved().songs.values())
    # Las canciones se fueron, pero limpiar las listas del usuario fallo.
    monkeypatch.setattr(st, "save_playlist", real)

    def boom_keys(*a):
        raise OSError("sin red")
    with pytest.raises(OSError):
        importing.delete_batch("b9", st, boom_keys)
    dropped = []
    importing.delete_batch("b9", st, lambda _s, keys, _n: dropped.append(keys))
    assert dropped == [set(ids)]                 # la segunda vez las limpia igual
    assert not st.load_playlists().live() and importing.REGISTRY.load() == []


def test_t117_no_se_lee_el_libro_a_mitad_de_un_volcado(tmp_path, monkeypatch):
    w, st, ids = _own(tmp_path, monkeypatch)
    w.background_sources = True
    for sid in ids:
        w.stage_source(sid, importing._source_apply("yt:abcdefghijk", require_pending=True))
    real = st.save_saved

    def slow(change):
        time.sleep(0.3)
        return real(change)
    monkeypatch.setattr(st, "save_saved", slow)

    async def go():
        flush = asyncio.create_task(w._flush(st, force=True))
        await asyncio.sleep(0.05)                # ya vacio lo pendiente, aun no escribio
        assert not w._pending_src
        picked = await w._pick_sources(st, set())
        await flush
        return picked
    assert asyncio.run(go()) == []               # ninguna se busca otra vez


def test_t117_el_registro_no_se_relee_si_no_cambio(tmp_path, monkeypatch):
    monkeypatch.setattr(importing, "_data_dir", lambda: tmp_path)
    reg = importing.Registry()
    reads = []
    real = importing._read_json
    monkeypatch.setattr(importing, "_read_json", lambda p, d: reads.append(1) or real(p, d))
    assert reg.load() == []
    reg.change(lambda bs: bs.append({"id": "b1"}))
    reads.clear()
    for _ in range(5):
        assert [b["id"] for b in reg.load()] == ["b1"]
    assert len(reads) == 1
    reg.change(lambda bs: bs.append({"id": "b2"}))
    assert [b["id"] for b in reg.load()] == ["b1", "b2"]


# --------------------------------------- T121. ListenBrainz e iTunes, sin Deezer
def _cand(title, artist, cover="https://cdn.example/o.jpg", duration=200):
    return {"title": title, "artist": artist, "album": "Disco",
            "duration": duration, "artwork_url": cover}


def _shop(monkeypatch, answer):
    """iTunes falso: `answer(params) -> filas`. Devuelve lo que se le pide."""
    asked = []

    async def get(url, params=None):
        asked.append(params)
        return {"results": answer(params)}
    monkeypatch.setattr(importing, "HTTP_GET", get)
    return asked


def test_t121_lo_que_sabe_listenbrainz_no_llega_a_itunes(tmp_path, monkeypatch):
    d = _catalog(tmp_path, monkeypatch, time.time)
    asked = _shop(monkeypatch, lambda p: [_itunes_item("Sin foto", "B", "Album", 200)])
    batches = []

    async def known(songs):
        batches.append(len(songs))
        return [_cand(t, a, None if t == "Sin foto" else "https://cdn.example/o.jpg")
                for a, t in songs]
    monkeypatch.setattr(importing, "OPEN_LOOKUP", known)

    async def go():
        await d.prepare([(f"Tema {i}", f"Artista {i}", 200) for i in range(70)])
        assert d.known("Tema 3", "Artista 3")
        state, cand = await d.lookup("Tema 3", "Artista 3", duration=200)
        assert (state, cand["album"]) == ("ok", "Disco")
        assert batches == [50, 20] and asked == []
        # Sin caratula se completa con la de iTunes.
        return await d.lookup("Sin foto", "B", duration=200)
    state, cand = asyncio.run(go())
    assert state == "ok" and cand["artwork_url"] and len(asked) == 1


def test_t121_si_listenbrainz_no_contesta_queda_itunes(tmp_path, monkeypatch):
    d = _catalog(tmp_path, monkeypatch, time.time)
    _shop(monkeypatch, lambda p: [_itunes_item("Tema", "Artista", "Album", 200)])

    async def busy(songs):
        raise Busy("503")
    monkeypatch.setattr(importing, "OPEN_LOOKUP", busy)
    assert asyncio.run(d.lookup("Tema", "Artista"))[0] == "ok"


def test_t121_varias_de_un_artista_gastan_pocas_peticiones(tmp_path, monkeypatch):
    d = _catalog(tmp_path, monkeypatch, time.time)

    def answer(p):
        names = range(20) if p.get("attribute") else [int(p["term"].split()[-1])]
        return [_itunes_item(f"Tema {i}", "Artista", "Album", 200) for i in names]
    asked = _shop(monkeypatch, answer)

    async def go():
        return [(await d.lookup(f"Tema {i}", "Artista"))[0] for i in range(12)]
    assert asyncio.run(go()) == ["ok"] * 12
    assert len(asked) == 2          # la primera y, luego, todas las suyas


def test_t121_busca_tambien_en_la_tienda_de_espana(tmp_path, monkeypatch):
    d = _catalog(tmp_path, monkeypatch, time.time)
    _shop(monkeypatch, lambda p: [_itunes_item("Tema", "Artista", "Album", 200)]
          if p.get("country") == "ES" else [])
    assert asyncio.run(d.lookup("Tema", "Artista"))[0] == "ok"


def test_t121_open_lookup_conserva_el_orden(monkeypatch):
    from backend.app import made
    mbid = "00000000-0000-0000-0000-00000000000"

    def handler(request):
        assert len(json.loads(request.content)) == 3
        return httpx.Response(200, json=[{"index": 2, "recording_mbid": mbid + "2"},
                                         {"index": 0, "recording_mbid": mbid + "1"},
                                         {"index": 9, "recording_mbid": mbid + "3"}])

    async def metadata(ids, inc, background):
        return {i: {"recording": {"name": f"T{i[-1]} (feat. X)", "length": 200_000},
                    "artist": {"name": "A"}, "release": {
                        "name": "D", "caa_id": 5, "caa_release_mbid": mbid + "9"}}
                for i in ids}
    monkeypatch.setattr(made, "_metadata", metadata)

    async def go(h):
        client = httpx.AsyncClient(transport=httpx.MockTransport(h))
        monkeypatch.setattr(importing, "_client", lambda: client)
        try:
            return await importing._open_lookup([("A", "T1"), ("A", "no"), ("A", "T2")])
        finally:
            await client.aclose()
    out = asyncio.run(go(handler))
    assert [c and c["title"] for c in out] == ["T1", None, "T2"]
    assert out[0]["duration"] == 200 and out[0]["artwork_url"].endswith("5-500.jpg")
    with pytest.raises(Busy):
        asyncio.run(go(lambda r: httpx.Response(503)))


def test_t121_lo_que_mira_el_usuario_no_pierde_su_turno(tmp_path, monkeypatch):
    w, st, ids = _own(tmp_path, monkeypatch, meta="pending")
    book = st.load_saved()

    class Fake:
        async def prepare(self, songs): ...

        def known(self, title, artist):
            return title == book.songs[ids[0]].title
    w.catalog = Fake()
    monkeypatch.setattr(importing, "ITUNES_AT_ONCE", 1)
    w.priority = importing.OrderedDict.fromkeys([ids[2], ids[1], ids[0]])
    known, slow = asyncio.run(w._ready(book))
    assert [s.id for s in known] == [ids[0]]
    assert [s.id for s in slow] == [ids[2]]     # la que se mira va ya a iTunes
    assert list(w.priority) == [ids[2], ids[1]]  # salen de la cola al tocarles
