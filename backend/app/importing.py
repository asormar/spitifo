"""«Traer tu musica de otra app» (T115): sesiones, importacion y completado.

Flujo:

1. `read_upload` lee el archivo subido (que se borra al terminar de leerlo) y
   guarda lo encontrado en una sesion en memoria. Varias subidas a la misma
   sesion se suman (CSV y M3U de «Otra app»).
2. `preview` cuenta lo que hay y lo que ya esta en la biblioteca.
3. `commit` lo mete TODO en la biblioteca en el acto: cada cancion es una
   guardada `imp:<hash>` pendiente, con los textos del archivo; las listas se
   crean en su orden. Se registra el lote para poder borrarlo.
4. Un trabajador en segundo plano completa datos y caratula con la API publica
   de Deezer (sin cuenta ni clave), con un limitador compartido y una cache, y
   expande los albumes guardados en sus canciones.
5. La fuente para escuchar se busca al reproducir (`find_stream`) o, con poca
   concurrencia, en segundo plano empezando por lo que el usuario tiene a la
   vista o en la cola.

Datos personales: el archivo subido nunca se guarda. Del lote se guarda la
fecha, el servicio, los recuentos, los ids de las listas creadas y los nombres
de albumes y artistas. Los artistas seguidos se guardan solo en este
dispositivo.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import secrets
import tempfile
import threading
import time
from collections import OrderedDict, deque
from dataclasses import replace
from pathlib import Path
from typing import Awaitable, Callable

from . import importers as im
from .playlists import MAX_KEYS, MAX_NAME_LEN, Playlist
from .saved import SOURCE_IMPORT, SavedBook, SavedSong

log = logging.getLogger("spitifo.importing")

# ------------------------------------------------------------------ ajustes
#: Deezer admite 50 peticiones cada 5 s por IP: se deja margen.
DEEZER_WINDOW_S = 5.0
DEEZER_MAX_PER_WINDOW = 45
#: Peticiones a Deezer a la vez.
DEEZER_CONCURRENCY = 8
#: Fuentes (YouTube) que se buscan a la vez en segundo plano.
SOURCE_CONCURRENCY = 2
#: Cada cuanto se escriben los resultados acumulados (una escritura del libro).
FLUSH_EVERY_S = 3.0
FLUSH_EVERY_N = 150
#: Sesiones de lectura vivas a la vez y cuanto duran.
SESSION_TTL_S = 30 * 60
MAX_SESSIONS = 4
#: Umbrales de casado (informe 3.3).
OK_TITLE, OK_ARTIST = 0.90, 0.85
DOUBT_MIN = 0.70
OK_DURATION_S = 3.0
#: Entradas de la cache de Deezer en disco.
MAX_CACHE = 50000

DEEZER_API = "https://api.deezer.com"
OEMBED = "https://www.youtube.com/oembed"


class Offline(Exception):
    """Sin red: el completado se para y sigue solo al volver."""


# ----------------------------------------------------------------- archivos
def _data_dir() -> Path:
    from .cloud.tokens import default_data_dir
    return Path(default_data_dir()) / "imports"


def _read_json(path: Path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


def _write_json(path: Path, payload) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".imp-", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


class Registry:
    """Los lotes importados en este dispositivo (`imports/batches.json`)."""

    def __init__(self) -> None:
        self._lock = threading.Lock()

    def _path(self) -> Path:
        return _data_dir() / "batches.json"

    def load(self) -> list[dict]:
        with self._lock:
            raw = _read_json(self._path(), [])
        return [b for b in raw if isinstance(b, dict) and isinstance(b.get("id"), str)] \
            if isinstance(raw, list) else []

    def change(self, fn: Callable[[list[dict]], None]) -> list[dict]:
        with self._lock:
            raw = _read_json(self._path(), [])
            batches = raw if isinstance(raw, list) else []
            fn(batches)
            _write_json(self._path(), batches)
            return batches


REGISTRY = Registry()


# ------------------------------------------------------------------ sesiones
class _Session:
    def __init__(self, service: str) -> None:
        self.id = secrets.token_urlsafe(12)
        self.service = service
        self.data = im.ImportData(service)
        self.files: list[str] = []
        self.at = time.monotonic()


_SESSIONS: "OrderedDict[str, _Session]" = OrderedDict()
_SESSIONS_LOCK = threading.Lock()


def _session(sid: str | None, service: str) -> _Session:
    with _SESSIONS_LOCK:
        now = time.monotonic()
        for k in [k for k, s in _SESSIONS.items() if now - s.at > SESSION_TTL_S]:
            del _SESSIONS[k]
        if sid and sid in _SESSIONS and _SESSIONS[sid].service == service:
            s = _SESSIONS[sid]
            s.at = now
            return s
        s = _Session(service)
        _SESSIONS[s.id] = s
        while len(_SESSIONS) > MAX_SESSIONS:
            _SESSIONS.popitem(last=False)
        return s


def get_session(sid: str) -> _Session | None:
    with _SESSIONS_LOCK:
        return _SESSIONS.get(sid)


def drop_session(sid: str) -> None:
    with _SESSIONS_LOCK:
        _SESSIONS.pop(sid, None)


def read_upload(service: str, name: str, path: Path, session_id: str | None) -> _Session:
    """Lee un archivo subido (en `path`) y lo suma a la sesion.

    Levanta `ImportFileError`. El archivo lo borra quien lo escribio (la ruta),
    pase lo que pase.
    """
    if service not in im.SERVICES:
        raise im.ImportFileError("desconocido", "servicio desconocido")
    data = im.check_service(im.parse_upload(name, path), service)
    s = _session(session_id, service)
    s.data.extend(data)
    s.data.service = service
    s.files.append(name[:200])
    return s


# -------------------------------------------------------------- vista previa
def _yt_fill(data: im.ImportData) -> None:
    """Las listas de Takeout solo traen Video ID: lo que este en la biblioteca
    del mismo archivo ya tiene titulo y artista."""
    by_vid = {t.video_id: t for t in data.likes if t.video_id}
    for lst in data.playlists:
        lst.tracks = [by_vid.get(t.video_id, t) if t.video_id and not t.title else t
                      for t in lst.tracks]


def _library_keys(book: SavedBook) -> dict[tuple[str, str], str]:
    """(artista, titulo) normalizados -> id de una cancion viva."""
    out: dict[tuple[str, str], str] = {}
    for song in book.songs.values():
        if song.deleted:
            continue
        key = (im.norm_artist(song.artist), im.norm_title(song.title))
        if key[1]:
            out.setdefault(key, song.id)
        orig = (song.imp or {}).get("orig")
        if orig:
            k2 = (im.norm_artist(orig.get("artist")), im.norm_title(orig.get("title")))
            if k2[1]:
                out.setdefault(k2, song.id)
    return out


class _Plan:
    """Que canciones son nuevas y a que id va cada pista del archivo."""

    def __init__(self, service: str, data: im.ImportData, book: SavedBook) -> None:
        self.service = service
        known = _library_keys(book)
        self.new: "OrderedDict[str, im.Track]" = OrderedDict()
        self.in_library: set[str] = set()
        self._ids: dict[int, str] = {}
        self._by_key: dict[tuple[str, str], str] = {}

        def resolve(t: im.Track) -> str:
            cached = self._ids.get(id(t))
            if cached:
                return cached
            h = im.import_song_hash(service, t)
            sid = f"imp:{h}"
            key = im.track_key(t)
            live = book.songs.get(sid)
            if live is not None and not live.deleted:
                self.in_library.add(sid)
            elif key[1] and key in known:
                sid = known[key]
                self.in_library.add(sid)
            elif key[1] and key in self._by_key:
                sid = self._by_key[key]
            else:
                self.new.setdefault(sid, t)
                if key[1]:
                    self._by_key[key] = sid
            self._ids[id(t)] = sid
            return sid

        self.resolve = resolve


def preview(session: _Session, book: SavedBook, list_names: set[str]) -> dict:
    """Recuentos de la vista previa. Levanta `ImportFileError("nada")` si,
    quitando duplicados, no queda nada nuevo que traer."""
    data = session.data
    _yt_fill(data)
    plan = _Plan(session.service, data, book)
    like_ids = [plan.resolve(t) for t in data.likes]
    list_songs: set[str] = set()
    lists = []
    taken = {n.casefold() for n in list_names}
    for i, lst in enumerate(data.playlists):
        ids = [plan.resolve(t) for t in lst.tracks]
        list_songs.update(ids)
        clash = lst.name.casefold() in taken
        lists.append({"index": i, "name": lst.name, "songs": len(ids),
                      "rename": _list_name(lst.name, session.service, taken) if clash else None})
    albums = _dedupe_pairs(data.albums)
    artists = _dedupe_names(data.artists)
    all_ids = set(like_ids) | list_songs
    new_ids = all_ids - plan.in_library
    if not new_ids and not lists and not albums and not artists:
        raise im.ImportFileError("nada")
    return {
        "session": session.id, "service": session.service,
        "files": session.files,
        "likes": len(set(like_ids)), "lists": lists,
        "list_songs": len(list_songs), "albums": len(albums),
        "artists": len(artists), "songs": len(all_ids),
        "new_songs": len(new_ids),
        "in_library": len(all_ids & plan.in_library),
        "local": data.local, "podcasts": data.podcasts,
        "history": data.history,
    }


def _dedupe_pairs(pairs: list[tuple[str, str]]) -> list[tuple[str, str]]:
    seen, out = set(), []
    for artist, album in pairs:
        key = (im.norm_artist(artist), im.fold(album))
        if key[1] and key not in seen:
            seen.add(key)
            out.append((artist, album))
    return out


def _dedupe_names(names: list[str]) -> list[str]:
    seen, out = set(), []
    for n in names:
        k = im.fold(n)
        if k and k not in seen:
            seen.add(k)
            out.append(n)
    return out


def _list_name(name: str, service: str, taken: set[str]) -> str:
    """«Nombre (de Spotify)», y si tambien existe, con un numero."""
    base = f"{name} (de {im.SERVICE_NAMES.get(service, service)})"
    if len(base) > MAX_NAME_LEN:
        base = base[:MAX_NAME_LEN]
    out, n = base, 2
    while out.casefold() in taken:
        out = f"{base[:MAX_NAME_LEN - 4]} {n}"
        n += 1
    return out


# ------------------------------------------------------------------ importar
def _new_id(prefix: str) -> str:
    return f"{prefix}{secrets.token_hex(6)}"


def _song_for(sid: str, t: im.Track, service: str, batch: str, now: float) -> SavedSong:
    imp: dict = {"batch": batch, "svc": service, "meta": "pending", "src": "pending"}
    if t.video_id:
        imp["src"] = "ok"
        imp["stream"] = f"yt:{t.video_id}"
    if t.isrc:
        imp["isrc"] = t.isrc[:13]
    return SavedSong(
        id=sid, title=t.title[:im.MAX_TEXT], artist=t.artist[:im.MAX_TEXT],
        album=t.album[:im.MAX_TEXT] or None, duration=t.duration,
        artwork_url=None, source=SOURCE_IMPORT, source_id=sid[4:], itunes={},
        file_key=None, added_at=now, updated_at=now, imp=imp)


def commit(session: _Session, storage, *, likes: bool, lists: list[int] | None,
           albums: bool, artists: bool) -> dict:
    """Mete en la biblioteca lo elegido, en el acto, y registra el lote."""
    data = session.data
    _yt_fill(data)
    service = session.service
    batch = _new_id("b")
    now = time.time()
    picked_lists = [data.playlists[i] for i in sorted(set(lists or []))
                    if 0 <= i < len(data.playlists)]
    album_pairs = _dedupe_pairs(data.albums) if albums else []
    artist_names = _dedupe_names(data.artists) if artists else []

    book = storage.load_saved()
    plan = _Plan(service, data, book)
    like_ids = [plan.resolve(t) for t in data.likes] if likes else []
    list_ids = [[plan.resolve(t) for t in lst.tracks] for lst in picked_lists]
    wanted = set(like_ids) | {sid for ids in list_ids for sid in ids}
    new = [(sid, t) for sid, t in plan.new.items() if sid in wanted][:im.MAX_TRACKS]
    if not new and not picked_lists and not album_pairs and not artist_names:
        raise im.ImportFileError("nada")

    # El orden del archivo se conserva en «Añadido hace poco»: el primero es
    # el mas nuevo.
    songs = [_song_for(sid, t, service, batch, now - i * 0.001)
             for i, (sid, t) in enumerate(new)]
    new_ids = {s.id for s in songs}

    def change_saved(b: SavedBook) -> None:
        for song in songs:
            cur = b.songs.get(song.id)
            if cur is not None and not cur.deleted:
                continue
            if cur is not None:
                song = replace(song, updated_at=max(song.updated_at, cur.updated_at + 0.001))
            b.upsert(song)

    if songs:
        storage.save_saved(change_saved)

    created: list[dict] = []
    if picked_lists:
        current = storage.load_playlists()
        taken = {p.name.casefold() for p in current.live()}

        def change_lists(pb) -> None:
            for lst, ids in zip(picked_lists, list_ids):
                name = lst.name.strip()[:MAX_NAME_LEN] or "Lista importada"
                if name.casefold() in taken:
                    name = _list_name(name, service, taken)
                taken.add(name.casefold())
                keys: list[str] = []
                seen: set[str] = set()
                for sid in ids:
                    if sid not in seen:
                        seen.add(sid)
                        keys.append(sid)
                pid = _new_id("imp")
                pb.upsert(Playlist(id=pid, name=name, keys=keys[:MAX_KEYS],
                                   updated_at=now, description=lst.description[:500]))
                created.append({"id": pid, "updated_at": now, "name": name})

        storage.save_playlist(change_lists)

    counts = {"likes": len(set(like_ids)), "lists": len(created),
              "albums": len(album_pairs), "artists": len(artist_names),
              "songs": len(songs)}
    record = {
        "id": batch, "service": service, "created_at": now, "counts": counts,
        "playlists": [{"id": c["id"], "updated_at": c["updated_at"]} for c in created],
        "albums": [{"artist": a, "album": al, "state": "pending"} for a, al in album_pairs],
        "artists": artist_names, "seen": False,
    }
    REGISTRY.change(lambda bs: bs.append(record))
    drop_session(session.id)
    WORKER.added(batch, len(songs), len(album_pairs))
    return {"batch": batch, "counts": counts, "lists": created,
            "new_ids": sorted(new_ids)}


# ------------------------------------------------------------------ borrar
def delete_batch(batch_id: str, storage, drop_playlist_keys) -> dict:
    """Quita lo que trajo el lote: canciones, listas y albumes y artistas.

    Lo que el usuario toco despues se queda: una cancion que ya no lleva el
    lote (se volvio a guardar) o que esta en una lista suya, y una lista que
    cambio despues de importarla.
    """
    batches = REGISTRY.load()
    rec = next((b for b in batches if b.get("id") == batch_id), None)
    if rec is None:
        raise KeyError(batch_id)
    now = time.time()
    created = {p["id"]: p.get("updated_at", 0) for p in rec.get("playlists") or []
               if isinstance(p, dict) and isinstance(p.get("id"), str)}
    pbook = storage.load_playlists()
    drop_lists: set[str] = set()
    user_keys: set[str] = set()
    for p in pbook.live():
        if p.is_folder:
            continue
        if p.id in created and p.updated_at <= created[p.id] + 0.5:
            drop_lists.add(p.id)
        else:
            user_keys.update(p.keys)

    removed: list[str] = []

    def change_saved(b: SavedBook) -> None:
        for sid, song in list(b.songs.items()):
            if song.deleted or not song.imp or song.imp.get("batch") != batch_id:
                continue
            if sid in user_keys:
                continue
            b.remove(sid, max(now, song.updated_at + 0.001))
            removed.append(sid)

    storage.save_saved(change_saved)
    if drop_lists:
        def change_lists(pb) -> None:
            for pid in drop_lists:
                cur = pb.playlists.get(pid)
                if cur is not None and not cur.deleted:
                    pb.remove(pid, max(now, cur.updated_at + 0.001))
        storage.save_playlist(change_lists)
    if removed:
        drop_playlist_keys(storage, set(removed), now)
    REGISTRY.change(lambda bs: bs.__setitem__(
        slice(None), [b for b in bs if b.get("id") != batch_id]))
    WORKER.forget(batch_id)
    return {"songs": len(removed), "lists": len(drop_lists),
            "albums": len(rec.get("albums") or []),
            "artists": len(rec.get("artists") or [])}


def followed_artists() -> list[dict]:
    """Artistas seguidos de todos los lotes, sin repetir."""
    seen, out = set(), []
    for b in REGISTRY.load():
        for name in b.get("artists") or []:
            k = im.fold(name)
            if isinstance(name, str) and k and k not in seen:
                seen.add(k)
                out.append({"name": name, "batch": b.get("id"), "service": b.get("service")})
    return out


def unfollow_artist(name: str) -> int:
    """Deja de seguir a un artista: sale de todos los lotes que lo trajeron."""
    k = im.fold(name)
    n = 0

    def drop(bs: list[dict]) -> None:
        nonlocal n
        for b in bs:
            names = b.get("artists") or []
            kept = [a for a in names if im.fold(a) != k]
            n += len(names) - len(kept)
            b["artists"] = kept

    if k:
        REGISTRY.change(drop)
    return n


# ------------------------------------------------------------------- Deezer
class RateLimiter:
    """Ventana deslizante compartida: N peticiones cada W segundos."""

    def __init__(self, n: int, window: float, clock=time.monotonic) -> None:
        self.n, self.window, self.clock = n, window, clock
        self._calls: deque = deque()
        self._lock = asyncio.Lock()

    async def wait(self) -> None:
        async with self._lock:
            while True:
                now = self.clock()
                while self._calls and now - self._calls[0] >= self.window:
                    self._calls.popleft()
                if len(self._calls) < self.n:
                    self._calls.append(now)
                    return
                await asyncio.sleep(self.window - (now - self._calls[0]) + 0.01)


async def _http_get_json(url: str, params: dict | None = None) -> dict:
    """GET con httpx. `Offline` si no hay red; `ValueError` si no es JSON."""
    import httpx
    client = _client()
    try:
        r = await client.get(url, params=params)
    except (httpx.ConnectError, httpx.ConnectTimeout, httpx.ReadTimeout,
            httpx.NetworkError) as exc:
        raise Offline(str(exc)) from exc
    if r.status_code in (403, 429) or r.status_code >= 500:
        return {"error": {"code": 4, "status": r.status_code}}
    if r.status_code == 404:
        return {}
    return r.json()


_CLIENT = None
_CLIENT_LOOP = None


def _client():
    global _CLIENT, _CLIENT_LOOP
    loop = asyncio.get_running_loop()
    if _CLIENT is None or _CLIENT_LOOP is not loop:
        _CLIENT_LOOP = loop
        import httpx
        from .config import USER_AGENT
        _CLIENT = httpx.AsyncClient(
            timeout=httpx.Timeout(15.0, connect=8.0),
            headers={"User-Agent": USER_AGENT},
            limits=httpx.Limits(max_connections=DEEZER_CONCURRENCY + 2))
    return _CLIENT


#: Punto de inyeccion para los tests: `(url, params) -> dict`.
HTTP_GET: Callable[[str, dict | None], Awaitable[dict]] = _http_get_json


def _q(text: str) -> str:
    return text.replace('"', " ").strip()


def _candidate(item: dict) -> dict | None:
    if not isinstance(item, dict):
        return None
    artist = (item.get("artist") or {}).get("name") or ""
    album = item.get("album") or {}
    title = item.get("title_short") or item.get("title") or ""
    if not title:
        return None
    dur = item.get("duration")
    return {"title": im.clean_title(str(title))[:300], "artist": str(artist)[:300],
            "album": str(album.get("title") or "")[:300] or None,
            "duration": float(dur) if isinstance(dur, (int, float)) and dur > 0 else None,
            "artwork_url": album.get("cover_xl") or album.get("cover_big") or None,
            "deezer_album": album.get("id")}


def score(title: str, artist: str, duration: float | None, cand: dict) -> tuple[str, float]:
    """(`ok` | `doubt` | `none`, puntaje) de un candidato frente a la cancion."""
    ts = max(im.similarity(im.norm_title(title), im.norm_title(cand["title"])),
             im.similarity(im.fold(title), im.fold(cand["title"])))
    a_mine = im.norm_artist(artist)
    a_cand = im.norm_artist(cand["artist"])
    # Sin artista en el archivo (un M3U sin «Artista - Titulo») no se penaliza.
    as_ = 1.0 if not a_mine else max(im.similarity(a_mine, a_cand),
                                     im.similarity(im.fold(artist), im.fold(cand["artist"])))
    total = (ts + as_) / 2
    dur_ok = True
    if duration and cand.get("duration"):
        dur_ok = abs(duration - cand["duration"]) <= OK_DURATION_S
    if ts >= OK_TITLE and as_ >= OK_ARTIST and dur_ok:
        return "ok", total
    if ts >= DOUBT_MIN and as_ >= DOUBT_MIN:
        return "doubt", total
    return "none", total


class Deezer:
    """Busca datos y caratula. Comparte limitador, concurrencia y cache."""

    def __init__(self) -> None:
        self.limiter = RateLimiter(DEEZER_MAX_PER_WINDOW, DEEZER_WINDOW_S)
        self.sem = asyncio.Semaphore(DEEZER_CONCURRENCY)
        self.cache: "OrderedDict[str, dict | None]" = OrderedDict()
        self._loaded = False
        self._dirty = False

    def _cache_path(self) -> Path:
        return _data_dir() / "deezer-cache.json"

    def load_cache(self) -> None:
        if self._loaded:
            return
        self._loaded = True
        raw = _read_json(self._cache_path(), {})
        if isinstance(raw, dict):
            for k, v in list(raw.items())[-MAX_CACHE:]:
                if isinstance(k, str) and (v is None or isinstance(v, dict)):
                    self.cache[k] = v

    def save_cache(self) -> None:
        if not self._dirty:
            return
        self._dirty = False
        try:
            _write_json(self._cache_path(), dict(self.cache))
        except OSError as exc:
            log.warning("no se pudo guardar la cache de Deezer: %s", exc)

    def _remember(self, key: str, value: dict | None) -> None:
        self.cache[key] = value
        self.cache.move_to_end(key)
        while len(self.cache) > MAX_CACHE:
            self.cache.popitem(last=False)
        self._dirty = True

    async def _get(self, path: str, params: dict | None = None) -> dict:
        """Una peticion con limitador y reintentos ante el error de cuota."""
        for attempt in range(5):
            await self.limiter.wait()
            async with self.sem:
                data = await HTTP_GET(f"{DEEZER_API}{path}", params)
            err = data.get("error") if isinstance(data, dict) else None
            if err:
                if isinstance(err, dict) and err.get("code") in (4, 700):
                    await asyncio.sleep(min(2 ** attempt, 16))
                    continue
                return {}
            return data if isinstance(data, dict) else {}
        return {}

    async def lookup(self, title: str, artist: str, *, isrc: str = "",
                     duration: float | None = None) -> tuple[str, dict | None]:
        """(`ok`|`doubt`|`none`, candidato). Usa la cache. `Offline` sin red."""
        self.load_cache()
        key = f"{im.norm_artist(artist)}|{im.norm_title(title)}|{isrc}"
        if key in self.cache:
            cand = self.cache[key]
        else:
            cand = await self._search(title, artist, isrc, duration)
            self._remember(key, cand)
        if cand is None:
            return "none", None
        state, _ = score(title, artist, duration, cand)
        if isrc and cand.get("isrc_hit"):
            state = "ok"
        return state, cand

    async def _search(self, title: str, artist: str, isrc: str,
                      duration: float | None) -> dict | None:
        if isrc:
            data = await self._get(f"/track/isrc:{isrc}")
            cand = _candidate(data)
            if cand:
                cand["isrc_hit"] = True
                return cand
        clean = im.clean_title(title)
        queries = []
        if artist:
            queries.append(f'artist:"{_q(im.main_artist(artist))}" track:"{_q(clean)}"')
        queries.append(f"{_q(im.main_artist(artist))} {_q(clean)}".strip())
        best: tuple[int, float, dict] | None = None
        rank = {"ok": 2, "doubt": 1, "none": 0}
        for q in queries:
            data = await self._get("/search", {"q": q, "limit": 3})
            for item in (data.get("data") or [])[:3]:
                cand = _candidate(item)
                if not cand:
                    continue
                state, total = score(title, artist, duration, cand)
                key = (rank[state], total)
                if best is None or key > best[:2]:
                    best = (key[0], key[1], cand)
            if best and best[0] == 2:
                break
        if best is None or best[0] == 0:
            return None
        return best[2]

    async def album_tracks(self, artist: str, album: str) -> list[dict] | None:
        """Canciones de un album guardado, o None si no se encuentra."""
        data = await self._get("/search/album", {
            "q": f'artist:"{_q(im.main_artist(artist))}" album:"{_q(album)}"', "limit": 3})
        best = None
        for item in (data.get("data") or [])[:3]:
            if not isinstance(item, dict):
                continue
            a = im.similarity(im.norm_artist(artist),
                              im.norm_artist((item.get("artist") or {}).get("name")))
            t = im.similarity(im.fold(im.clean_title(album)),
                              im.fold(im.clean_title(item.get("title"))))
            if a >= OK_ARTIST and t >= OK_ARTIST and (best is None or a + t > best[0]):
                best = (a + t, item)
        if best is None:
            return None
        alb = best[1]
        tracks = await self._get(f"/album/{int(alb['id'])}/tracks", {"limit": 200})
        out = []
        for item in (tracks.get("data") or []):
            item = dict(item)
            item.setdefault("album", {"title": alb.get("title"),
                                      "cover_xl": alb.get("cover_xl"),
                                      "cover_big": alb.get("cover_big")})
            cand = _candidate(item)
            if cand:
                cand["album"] = alb.get("title") or cand["album"]
                cand["artwork_url"] = alb.get("cover_xl") or alb.get("cover_big") or cand["artwork_url"]
                out.append(cand)
        return out


async def youtube_title(video_id: str) -> tuple[str, str] | None:
    """(titulo, canal) de un video, sin iniciar sesion (oEmbed)."""
    data = await HTTP_GET(OEMBED, {"url": f"https://www.youtube.com/watch?v={video_id}",
                                   "format": "json"})
    if not isinstance(data, dict) or not data.get("title"):
        return None
    return str(data["title"])[:300], str(data.get("author_name") or "")[:300]


# ---------------------------------------------------------------- trabajador
SourceFinder = Callable[[SavedSong, bool], Awaitable[str | None]]


class Worker:
    """Completa datos y caratulas, expande albumes y prepara fuentes.

    Vive en el bucle del servidor. Los resultados se acumulan y se escriben
    juntos (una escritura del libro cada pocos segundos, no una por cancion).
    """

    def __init__(self) -> None:
        self.deezer: Deezer | None = None
        self.task: asyncio.Task | None = None
        self.src_task: asyncio.Task | None = None
        self.storage_fn: Callable[[], object] | None = None
        self.find_source: SourceFinder | None = None
        self.priority: "OrderedDict[str, None]" = OrderedDict()
        self.src_priority: "OrderedDict[str, None]" = OrderedDict()
        self.offline = False
        self.progress: dict[str, dict] = {}
        self.rev = 0
        self.changed: "OrderedDict[str, int]" = OrderedDict()
        self._pending: dict[str, Callable[[SavedSong], SavedSong | None]] = {}
        self._new_songs: list[SavedSong] = []
        self._last_flush = time.monotonic()
        self._wake: asyncio.Event | None = None
        self._resumed = False
        self._loop = None
        self.background_sources = True
        #: Puede haber fuentes por preparar en segundo plano.
        self._src_rest = True

    # -- estado ---------------------------------------------------------
    def added(self, batch: str, songs: int, albums: int) -> None:
        self.progress[batch] = {"total": songs, "done": 0, "albums": albums}
        self._src_rest = True
        self.rev += 1

    def forget(self, batch: str) -> None:
        self.progress.pop(batch, None)
        self.rev += 1

    def _bump(self, sid: str) -> None:
        self.rev += 1
        self.changed[sid] = self.rev
        self.changed.move_to_end(sid)
        while len(self.changed) > 5000:
            self.changed.popitem(last=False)

    def changed_since(self, rev: int) -> list[str] | None:
        """Ids cambiados despues de `rev`, o None si hay que recargar todo."""
        if rev >= self.rev:
            return []
        if self.changed and rev < next(iter(self.changed.values())) - 1:
            return None
        return [sid for sid, r in self.changed.items() if r > rev]

    def prioritize(self, ids: list[str], *, sources: bool) -> None:
        for sid in reversed(ids):
            self.priority[sid] = None
            self.priority.move_to_end(sid, last=False)
            if sources:
                self.src_priority[sid] = None
                self.src_priority.move_to_end(sid, last=False)
        while len(self.priority) > 2000:
            self.priority.popitem()
        while len(self.src_priority) > 500:
            self.src_priority.popitem()
        if self._wake:
            self._wake.set()

    # -- arranque -------------------------------------------------------
    def ensure(self, storage_fn, find_source: SourceFinder | None = None) -> None:
        """Arranca el trabajador si hay algo pendiente. Idempotente."""
        self.storage_fn = storage_fn
        if find_source is not None:
            self.find_source = find_source
        loop = asyncio.get_running_loop()
        if self._loop is not loop:
            # Otro bucle (un reinicio del servidor o un test): lo atado al
            # bucle viejo se rehace; la cache de Deezer se conserva.
            self._loop = loop
            old = self.deezer
            self.deezer = Deezer()
            if old is not None:
                self.deezer.cache, self.deezer._loaded = old.cache, old._loaded
            self._wake = asyncio.Event()
            self.task = self.src_task = None
        if self.task is None or self.task.done():
            self.task = loop.create_task(self._run())
        if self.src_task is None or self.src_task.done():
            self.src_task = loop.create_task(self._run_sources())

    def kick(self) -> None:
        if self._wake:
            self._wake.set()

    def running(self) -> bool:
        return any(p["done"] < p["total"] or p.get("albums") for p in self.progress.values())

    # -- bucle de datos -------------------------------------------------
    def _resume(self, book: SavedBook) -> None:
        """Tras reiniciar, recupera el progreso de los lotes desde el libro."""
        if self._resumed:
            return
        self._resumed = True
        counts: dict[str, list[int]] = {}
        for s in book.songs.values():
            b = (s.imp or {}).get("batch")
            if s.deleted or not b:
                continue
            c = counts.setdefault(b, [0, 0])
            c[0] += 1
            c[1] += s.imp.get("meta") != "pending"
        albums = {b["id"]: sum(1 for a in b.get("albums") or [] if a.get("state") == "pending")
                  for b in REGISTRY.load()}
        for b, (total, done) in counts.items():
            if b not in self.progress and (done < total or albums.get(b)):
                self.progress[b] = {"total": total, "done": done, "albums": albums.get(b, 0)}
        for b, n in albums.items():
            if n and b not in self.progress:
                self.progress[b] = {"total": 0, "done": 0, "albums": n}

    def _todo(self, book: SavedBook, limit: int) -> list[SavedSong]:
        out: list[SavedSong] = []
        seen: set[str] = set()
        for sid in list(self.priority):
            s = book.songs.get(sid)
            self.priority.pop(sid, None)
            if s and not s.deleted and s.imp and s.imp.get("meta") == "pending":
                out.append(s)
                seen.add(sid)
            if len(out) >= limit:
                return out
        pend = [s for s in book.songs.values()
                if not s.deleted and s.imp and s.imp.get("meta") == "pending"
                and s.id not in seen and s.id not in self._pending]
        pend.sort(key=lambda s: -s.added_at)
        return out + pend[:limit - len(out)]

    async def _run(self) -> None:
        try:
            while True:
                storage = self.storage_fn()
                book = await asyncio.to_thread(storage.load_saved)
                self._resume(book)
                todo = self._todo(book, DEEZER_CONCURRENCY * 4)
                albums_done = await self._albums(storage)
                if not todo and not albums_done:
                    await self._flush(storage, force=True)
                    for p in self.progress.values():
                        p["done"] = p["total"]
                    if self._wake is None:
                        return
                    self._wake.clear()
                    try:
                        await asyncio.wait_for(self._wake.wait(), 30)
                    except asyncio.TimeoutError:
                        pass
                    continue
                try:
                    await asyncio.gather(*(self._complete(s) for s in todo))
                    self.offline = False
                except Offline:
                    self.offline = True
                    await self._flush(storage, force=True)
                    await asyncio.sleep(10)
                    continue
                await self._flush(storage)
        except asyncio.CancelledError:
            raise
        except Exception:
            log.exception("el completado de importaciones fallo")

    async def _complete(self, song: SavedSong) -> None:
        imp = song.imp or {}
        title, artist = song.title, song.artist
        if not title and imp.get("stream"):
            got = await youtube_title(imp["stream"][3:])
            if got:
                t, channel = got
                artist = im.main_artist(channel) if channel else ""
                a2, t2 = im._split_artist_title(t)
                if a2 and (not artist or im.similarity(im.fold(a2), im.fold(artist)) > 0.6):
                    artist, title = a2, t2
                else:
                    title = t
        state, cand = ("none", None)
        if title:
            state, cand = await self.deezer.lookup(
                title, artist, isrc=imp.get("isrc", ""), duration=song.duration)

        def apply(cur: SavedSong, title=title, artist=artist, state=state, cand=cand):
            ci = dict(cur.imp or {})
            if ci.get("meta") != "pending":
                return None
            base = replace(cur, title=cur.title or title, artist=cur.artist or artist)
            if state == "ok" and cand:
                orig = {"title": cur.title, "artist": cur.artist, "album": cur.album or ""}
                ci["meta"] = "ok"
                if (cand["title"], cand["artist"]) != (cur.title, cur.artist):
                    ci["orig"] = {k: v for k, v in orig.items() if v}
                return replace(base, title=cand["title"], artist=cand["artist"],
                               album=cand["album"] or cur.album,
                               duration=cur.duration or cand["duration"],
                               artwork_url=cand["artwork_url"] or cur.artwork_url,
                               imp=ci)
            if state == "doubt" and cand:
                ci["meta"] = "doubt"
                ci["cand"] = {k: cand[k] for k in ("title", "artist", "album",
                                                    "duration", "artwork_url")
                              if cand.get(k) is not None}
                return replace(base, imp=ci)
            ci["meta"] = "none"
            return replace(base, imp=ci)

        self._pending[song.id] = apply

    async def _albums(self, storage) -> bool:
        """Expande UN album pendiente de algun lote. True si hizo algo."""
        for rec in REGISTRY.load():
            for i, al in enumerate(rec.get("albums") or []):
                if al.get("state") != "pending":
                    continue
                try:
                    tracks = await self.deezer.album_tracks(al.get("artist", ""), al.get("album", ""))
                except Offline:
                    self.offline = True
                    raise
                await self._add_album(storage, rec, tracks or [])
                state = "ok" if tracks else "none"
                bid = rec["id"]

                def mark(bs, bid=bid, i=i, state=state):
                    for b in bs:
                        if b.get("id") == bid and i < len(b.get("albums") or []):
                            b["albums"][i]["state"] = state
                REGISTRY.change(mark)
                p = self.progress.get(bid)
                if p and p.get("albums"):
                    p["albums"] -= 1
                self.rev += 1
                return True
        return False

    async def _add_album(self, storage, rec: dict, tracks: list[dict]) -> None:
        if not tracks:
            return
        now = time.time()
        service, batch = rec.get("service", "other"), rec["id"]
        songs = []
        for i, c in enumerate(tracks):
            t = im.Track(title=c["title"], artist=c["artist"], album=c["album"] or "")
            s = _song_for(f"imp:{im.import_song_hash(service, t)}", t, service, batch,
                          now - i * 0.001)
            imp = dict(s.imp)
            imp["meta"] = "ok"
            songs.append(replace(s, duration=c["duration"], artwork_url=c["artwork_url"],
                                 imp=imp))
        book = await asyncio.to_thread(storage.load_saved)
        known = _library_keys(book)
        fresh = [s for s in songs
                 if (im.norm_artist(s.artist), im.norm_title(s.title)) not in known
                 and (book.songs.get(s.id) is None or book.songs[s.id].deleted)]
        if not fresh:
            return

        def change(b: SavedBook) -> None:
            for s in fresh:
                cur = b.songs.get(s.id)
                if cur is not None and not cur.deleted:
                    continue
                if cur is not None:
                    s = replace(s, updated_at=cur.updated_at + 0.001)
                b.upsert(s)

        await asyncio.to_thread(storage.save_saved, change)
        for s in fresh:
            self._bump(s.id)

        def count(bs):
            for b in bs:
                if b.get("id") == batch:
                    c = b.setdefault("counts", {})
                    c["songs"] = int(c.get("songs", 0)) + len(fresh)
        REGISTRY.change(count)

    async def _flush(self, storage, force: bool = False) -> None:
        if not self._pending:
            return
        if not force and len(self._pending) < FLUSH_EVERY_N and \
                time.monotonic() - self._last_flush < FLUSH_EVERY_S:
            return
        pending, self._pending = self._pending, {}
        self._last_flush = time.monotonic()
        now = time.time()
        done: list[str] = []
        batch_of: dict[str, str] = {}

        def change(b: SavedBook) -> None:
            for sid, fn in pending.items():
                cur = b.songs.get(sid)
                if cur is None or cur.deleted:
                    continue
                batch_of[sid] = (cur.imp or {}).get("batch")
                new = fn(cur)
                if new is not None:
                    b.upsert(replace(new, updated_at=max(now, cur.updated_at + 0.001)))
                    done.append(sid)

        try:
            await asyncio.to_thread(storage.save_saved, change)
        except Exception as exc:
            log.warning("no se pudo escribir el completado: %s", exc)
            return
        for sid in done:
            self._bump(sid)
            b = batch_of.get(sid)
            if b in self.progress:
                p = self.progress[b]
                p["done"] = min(p["total"], p["done"] + 1)
        if self.deezer:
            await asyncio.to_thread(self.deezer.save_cache)

    # -- fuentes ----------------------------------------------------------
    async def _run_sources(self) -> None:
        sem = asyncio.Semaphore(SOURCE_CONCURRENCY)
        busy: set[str] = set()

        async def one(song: SavedSong, priority: bool) -> None:
            async with sem:
                try:
                    await find_stream(song.id, self.storage_fn(), priority=priority,
                                      background=True)
                except Offline:
                    self.offline = True
                except Exception as exc:
                    log.debug("fuente de %s: %s", song.id, exc)
                finally:
                    busy.discard(song.id)

        try:
            while True:
                idle = not self.src_priority and not (
                    self.background_sources and self._src_rest and not self.running())
                if self.find_source is None or idle:
                    await asyncio.sleep(1)
                    continue
                storage = self.storage_fn()
                book = await asyncio.to_thread(storage.load_saved)
                picked: list[tuple[SavedSong, bool]] = []
                for sid in list(self.src_priority):
                    self.src_priority.pop(sid, None)
                    s = book.songs.get(sid)
                    if s and not s.deleted and s.imp and s.imp.get("src") == "pending" \
                            and sid not in busy:
                        picked.append((s, True))
                    if len(picked) >= SOURCE_CONCURRENCY * 2:
                        break
                if not picked and self.background_sources and not self.running():
                    rest = [s for s in book.songs.values()
                            if not s.deleted and s.imp and s.imp.get("src") == "pending"
                            and s.imp.get("meta") != "pending" and s.id not in busy]
                    rest.sort(key=lambda s: -s.added_at)
                    picked = [(s, False) for s in rest[:SOURCE_CONCURRENCY]]
                    if not rest:
                        self._src_rest = False
                if not picked:
                    await asyncio.sleep(1)
                    continue
                tasks = []
                for s, prio in picked:
                    busy.add(s.id)
                    tasks.append(asyncio.create_task(one(s, prio)))
                await asyncio.gather(*tasks)
                # Sin prisa: no compite con la cancion que suena.
                await asyncio.sleep(0.5 if picked[0][1] else 1.5)
        except asyncio.CancelledError:
            raise
        except Exception:
            log.exception("la preparacion de fuentes fallo")


WORKER = Worker()


async def find_stream(sid: str, storage, *, priority: bool, background: bool = False) -> str | None:
    """`yt:<id>` donde suena una cancion importada, buscandolo si hace falta.

    Lo encontrado se guarda en la cancion. Si no se encuentra, la cancion pasa
    a «no encontrada» (gris, con «Buscar a mano»). Un fallo de red no la marca.
    """
    book = await asyncio.to_thread(storage.load_saved)
    song = book.songs.get(sid)
    if song is None or song.deleted or not song.imp:
        return None
    if song.imp.get("stream"):
        return song.imp["stream"]
    if WORKER.find_source is None:
        return None
    found = await WORKER.find_source(song, priority)
    if found is False:  # el buscador no pudo intentarlo (YouTube ocupado)
        return None
    now = time.time()

    def change(b: SavedBook) -> None:
        cur = b.songs.get(sid)
        if cur is None or cur.deleted or not cur.imp or cur.imp.get("stream"):
            return
        ci = dict(cur.imp)
        if found:
            ci["src"], ci["stream"] = "ok", found
        else:
            ci["src"] = "none"
        b.upsert(replace(cur, imp=ci, updated_at=max(now, cur.updated_at + 0.001)))

    await asyncio.to_thread(storage.save_saved, change)
    WORKER._bump(sid)
    return found or None


def answer_doubt(sid: str, yes: bool, storage) -> SavedSong | None:
    """«¿Es esta?»: sí aplica la propuesta; no la deja «no encontrada»."""
    now = time.time()
    out: list[SavedSong] = []

    def change(b: SavedBook) -> None:
        cur = b.songs.get(sid)
        if cur is None or cur.deleted or not cur.imp or cur.imp.get("meta") != "doubt":
            return
        ci = dict(cur.imp)
        cand = ci.pop("cand", None) or {}
        if yes:
            ci["meta"] = "ok"
            ci["orig"] = {k: v for k, v in (("title", cur.title), ("artist", cur.artist),
                                             ("album", cur.album or "")) if v}
            new = replace(cur, title=cand.get("title") or cur.title,
                          artist=cand.get("artist") or cur.artist,
                          album=cand.get("album") or cur.album,
                          duration=cur.duration or cand.get("duration"),
                          artwork_url=cand.get("artwork_url") or cur.artwork_url, imp=ci)
        else:
            ci["meta"] = "none"
            if not ci.get("stream"):
                ci["src"] = "none"
            new = replace(cur, imp=ci)
        new = replace(new, updated_at=max(now, cur.updated_at + 0.001))
        b.upsert(new)
        out.append(new)

    storage.save_saved(change)
    if out:
        WORKER._bump(sid)
    return out[0] if out else None


def retry_missing(storage, batch: str | None = None) -> int:
    """«Buscarlas otra vez más tarde»: las no encontradas vuelven a la cola."""
    now = time.time()
    n = [0]

    def change(b: SavedBook) -> None:
        for sid, cur in list(b.songs.items()):
            if cur.deleted or not cur.imp or cur.imp.get("src") != "none":
                continue
            if batch and cur.imp.get("batch") != batch:
                continue
            ci = dict(cur.imp)
            ci["src"] = "pending"
            b.upsert(replace(cur, imp=ci, updated_at=max(now, cur.updated_at + 0.001)))
            n[0] += 1

    storage.save_saved(change)
    WORKER.rev += 1
    WORKER._src_rest = True
    WORKER.kick()
    return n[0]
