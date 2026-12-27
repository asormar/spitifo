"""«Traer tu musica de otra app» (T115): sesiones, importacion y completado.

Flujo:

1. `read_upload` lee el archivo subido (que se borra al terminar de leerlo) y
   guarda lo encontrado en una sesion en memoria. Varias subidas a la misma
   sesion se suman (CSV y M3U de «Otra app»).
2. `preview` cuenta lo que hay y lo que ya esta en la biblioteca.
3. `commit` lo mete TODO en la biblioteca en el acto: cada cancion es una
   guardada `imp:<hash>` pendiente, con los textos del archivo; las listas se
   crean en su orden. Se registra el lote para poder borrarlo.
4. Un trabajador en segundo plano completa datos y caratula sin cuenta ni
   clave: primero con ListenBrainz (datos abiertos, muchas canciones de una
   vez) y lo que falte, con iTunes, que va despacio. Con iTunes expande tambien
   los albumes guardados en sus canciones.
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
from itertools import islice
from pathlib import Path
from typing import Awaitable, Callable

from . import importers as im
from . import tls
from .playlists import MAX_KEYS, MAX_NAME_LEN, Playlist
from .saved import SOURCE_IMPORT, SavedBook, SavedSong

log = logging.getLogger("spitifo.importing")

# ------------------------------------------------------------------ ajustes
#: Canciones por peticion a ListenBrainz y las que se le preguntan por tanda.
OPEN_BATCH = 50
OPEN_AHEAD = 200
#: iTunes admite unas 20 peticiones por minuto e IP, y Buscar tambien las usa.
ITUNES_WINDOW_S = 60.0
ITUNES_MAX_PER_WINDOW = 15
#: Canciones por tanda de las que solo quedan en iTunes: asi se escriben pronto.
ITUNES_AT_ONCE = 4
#: Fuentes (YouTube) que se buscan a la vez en segundo plano.
SOURCE_CONCURRENCY = 2
#: Cada cuanto se escriben los resultados acumulados (una escritura del libro).
#: Con nube cada escritura sube el libro ENTERO (unos 13 MB con 20.000
#: canciones): se agrupa mas. Al terminar o pausar se escribe todo, sin esperar.
FLUSH_EVERY_S = 3.0
FLUSH_EVERY_CLOUD_S = 30.0
#: Tope de resultados sin escribir (solo memoria), pase lo que pase.
FLUSH_EVERY_N = 2000
#: Espera creciente cuando falla la red, un catalogo o YouTube: la primera y el tope.
BACKOFF_FIRST_S = 10.0
BACKOFF_MAX_S = 300.0
#: ListenBrainz colgado cuesta la espera entera en cada tanda: tras un corte se
#: le deja descansar (el doble cada vez, hasta `BACKOFF_MAX_S`).
LB_BACKOFF_FIRST_S = 30.0
SRC_BACKOFF_FIRST_S = 15.0
#: Una cancion que falla por algo que no es de red se deja «sin datos» tras
#: estos intentos, para que no bloquee a las demas.
MAX_SONG_FAILS = 3
#: Una busqueda sin coincidencia vale esto (despues se vuelve a buscar).
NONE_TTL_S = 7 * 24 * 3600
#: Pausa entre tandas de fuentes: sin prisa (no compite con la cancion que
#: suena) y mas corta si es lo que el usuario tiene a la vista.
SRC_PAUSE_S = 1.5
SRC_PAUSE_PRIORITY_S = 0.5
# How often the source worker looks again when it has nothing to search.
SRC_IDLE_S = 1.0
#: Una fuente de fondo no se reintenta antes de esto si nada cambio.
SRC_COOLDOWN_S = 60.0
#: Un lote sin dueño a la vista (se perdio su registro: reinstalar, movil nuevo)
#: se adopta si nadie toca sus canciones en este tiempo; se mira cada tanto.
ADOPT_AFTER_S = 3 * 24 * 3600
ADOPT_CHECK_S = 600.0
#: Veces que algo puede fallar con «ocupado» MIENTRAS lo demas sale bien antes
#: de dejar de contarlo como trabajo en marcha (se sigue probando de fondo).
MAX_BUSY_TRIES = 6
#: Sesiones de lectura vivas a la vez y cuanto duran.
SESSION_TTL_S = 30 * 60
MAX_SESSIONS = 4
#: Umbrales de casado (informe 3.3).
OK_TITLE, OK_ARTIST = 0.90, 0.85
DOUBT_MIN = 0.70
OK_DURATION_S = 3.0
#: Entradas de la cache en disco, y artistas de iTunes en memoria.
MAX_CACHE = 50000
MAX_POOLS = 200

OPEN_API = "https://labs.api.listenbrainz.org/acr-lookup/json"
ITUNES_API = "https://itunes.apple.com"
OEMBED = "https://www.youtube.com/oembed"


class Offline(Exception):
    """Sin red (o un corte pasajero del servicio): el completado se para, espera
    cada vez mas y sigue solo al volver."""


class Busy(Offline):
    """Un catalogo o YouTube respondieron con un limite o un error: reintentable."""


class SourceUnavailable(Offline):
    """No se pudo buscar donde escuchar ahora (YouTube apagado u ocupado, el
    cortacircuitos abierto). No es «no encontrada»: se reintenta mas tarde."""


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
    """Los lotes importados en este dispositivo (`imports/batches.json`).

    `load` se llama desde el bucle del servidor en cada vuelta: el archivo solo
    se lee si cambio (ruta, fecha o tamaño). Lo que devuelve no se modifica:
    para eso esta `change`, que parte siempre de una lectura nueva.
    """

    def __init__(self, name: str = "batches.json") -> None:
        self._name = name
        self._lock = threading.Lock()
        self._seen: tuple | None = None
        self._cached: list[dict] = []

    def _path(self) -> Path:
        return _data_dir() / self._name

    def load(self) -> list[dict]:
        path = self._path()
        try:
            st = path.stat()
            stamp = (str(path), st.st_mtime_ns, st.st_size)
        except OSError:
            return []
        if stamp != self._seen:
            with self._lock:
                raw = _read_json(path, [])
                self._cached = [b for b in raw if isinstance(b, dict)
                                and isinstance(b.get("id"), str)] if isinstance(raw, list) else []
                self._seen = stamp
        return list(self._cached)

    def change(self, fn: Callable[[list[dict]], None]) -> list[dict]:
        with self._lock:
            raw = _read_json(self._path(), [])
            batches = raw if isinstance(raw, list) else []
            fn(batches)
            _write_json(self._path(), batches)
            self._seen = None       # dos escrituras seguidas pueden compartir fecha
            return batches


REGISTRY = Registry()
#: Lotes de otro sitio que este dispositivo termina (`_adopt_orphans`): [{"id"}].
ADOPTED = Registry("adopted.json")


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
    # Pasado el tope, las canciones que no entran no existen: las listas y los
    # «me gusta» solo apuntan a las que SI estan (o ya estaban en la biblioteca).
    kept = {sid for sid, _ in new} | plan.in_library
    like_ids = [sid for sid in like_ids if sid in kept]
    list_ids = [[sid for sid in ids if sid in kept] for ids in list_ids]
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
    # Desde ya, nada suyo que espere en el trabajador se escribe (un album que
    # se esta expandiendo dejaria canciones sin lote que las borre).
    WORKER.discard_batch(batch_id)
    try:
        return _delete_batch(rec, storage, drop_playlist_keys)
    except Exception:
        # Sigue en el registro: el trabajo de sus albumes tiene que seguir.
        WORKER._gone.discard(batch_id)
        raise


def _delete_batch(rec: dict, storage, drop_playlist_keys) -> dict:
    batch_id = rec["id"]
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
    dead: set[str] = set()

    def change_saved(b: SavedBook) -> None:
        removed.clear(), dead.clear()
        for sid, song in list(b.songs.items()):
            if not song.imp or song.imp.get("batch") != batch_id:
                continue
            if song.deleted:         # de un borrado que se quedo a medias
                dead.add(sid)
                continue
            if sid in user_keys:
                continue
            b.remove(sid, max(now, song.updated_at + 0.001))
            removed.append(sid)

    # Primero las listas: si algo falla, lo que queda es coherente (nunca una
    # lista que apunta a canciones que ya no estan) y repetir lo termina.
    if drop_lists:
        def change_lists(pb) -> None:
            for pid in drop_lists:
                cur = pb.playlists.get(pid)
                if cur is not None and not cur.deleted:
                    pb.remove(pid, max(now, cur.updated_at + 0.001))
        storage.save_playlist(change_lists)
    storage.save_saved(change_saved)
    if removed or dead:
        drop_playlist_keys(storage, set(removed) | dead, now)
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


# ---------------------------------------------------------------- catalogos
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
    """GET con httpx.

    - `Offline` ante cualquier fallo de red o de protocolo (`httpx.HTTPError`).
    - Un limite, un error del servidor o un cuerpo que no es JSON (un portal
      cautivo, una pagina de error) son un fallo pasajero: `{"error": ...}`,
      que quien llama reintenta.
    - Cualquier otro 4xx (oEmbed responde 401 a un video sin insercion o 403 a
      uno privado) y un 404 son «no hay nada»: `{}`. Un 403 de iTunes, en
      cambio, es su limite.
    """
    import httpx
    client = _client()
    try:
        r = await client.get(url, params=params)
    except httpx.HTTPError as exc:
        raise Offline(str(exc)) from exc
    if r.status_code == 429 or r.status_code >= 500 or (
            r.status_code == 403 and url.startswith(ITUNES_API)):
        return {"error": {"code": 4, "status": r.status_code}}
    if r.status_code >= 400:
        return {}
    try:
        data = r.json()
    except ValueError:
        return {"error": {"code": 4, "status": r.status_code}}
    return data if isinstance(data, dict) else {}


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
            limits=httpx.Limits(max_connections=10), **tls.options())
    return _CLIENT


#: Punto de inyeccion para los tests: `(url, params) -> dict`.
HTTP_GET: Callable[[str, dict | None], Awaitable[dict]] = _http_get_json


async def _open_lookup(songs: list[tuple[str, str]]) -> list[dict | None]:
    """Candidatos de ListenBrainz para `(artista, titulo)`, en el mismo orden.

    Dos peticiones para todas: cual es cada una y, de esas, disco, duracion y
    caratula.
    """
    import httpx
    from . import made
    try:
        r = await _client().post(OPEN_API, json=[
            {"artist_credit_name": a, "recording_name": t} for a, t in songs])
    except httpx.HTTPError as exc:
        raise Offline(str(exc)) from exc
    try:
        rows = r.json() if r.status_code == 200 else None
    except ValueError:
        rows = None
    if not isinstance(rows, list):
        raise Busy(f"ListenBrainz respondio {r.status_code}")
    ids: dict[int, str] = {}
    for row in rows:
        i, mbid = (row.get("index"), row.get("recording_mbid")) if isinstance(row, dict) else (None, None)
        if isinstance(i, int) and 0 <= i < len(songs) and isinstance(mbid, str):
            ids[i] = mbid
    data = await made._metadata(list(dict.fromkeys(ids.values())), "artist release", True)
    out: list[dict | None] = [None] * len(songs)
    for i, mbid in ids.items():
        song = made.song_from_metadata(mbid, data.get(mbid))
        if song:
            out[i] = {"title": im.clean_title(song["title"])[:300], "artist": song["artist"][:300],
                      "album": song["album"], "duration": song["duration_s"],
                      "artwork_url": made.raw_of(song)["artworkUrl100"] or None}
    return out


#: Punto de inyeccion para los tests: `[(artista, titulo)] -> [candidato | None]`.
OPEN_LOOKUP: Callable[[list[tuple[str, str]]], Awaitable[list[dict | None]]] = _open_lookup


def _candidate(item: object) -> dict | None:
    """Una cancion de iTunes como candidato."""
    if not isinstance(item, dict) or item.get("kind") != "song" or not item.get("trackName"):
        return None
    ms = item.get("trackTimeMillis")
    return {"title": im.clean_title(str(item["trackName"]))[:300],
            "artist": str(item.get("artistName") or "")[:300],
            "album": str(item.get("collectionName") or "")[:300] or None,
            "duration": round(ms / 1000, 1) if isinstance(ms, (int, float)) and ms > 0 else None,
            "artwork_url": _artwork(item)}


def _artwork(item: dict) -> str | None:
    return str(item.get("artworkUrl100") or "").replace("100x100", "600x600") or None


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


_RANK = {"ok": 2, "doubt": 1, "none": 0}


class Catalog:
    """Busca datos y caratula en ListenBrainz e iTunes, con cache en disco."""

    def __init__(self, clock: Callable[[], float] = time.time) -> None:
        self.limiter = RateLimiter(ITUNES_MAX_PER_WINDOW, ITUNES_WINDOW_S)
        #: iTunes va de una en una: la segunda de un artista aprovecha la primera.
        self.lock = asyncio.Lock()
        self.clock = clock
        #: Candidato (dict) o «sin coincidencia» (`{"none_at": epoch}`, caduca).
        self.cache: "OrderedDict[str, dict]" = OrderedDict()
        #: Lo que ListenBrainz no resolvio del todo: su candidato dudoso o None.
        self.asked: "OrderedDict[str, dict | None]" = OrderedDict()
        #: Canciones de iTunes por artista: `[todas pedidas, filas]`.
        self.pools: "OrderedDict[str, list]" = OrderedDict()
        self._loaded = False
        self._dirty = False
        #: Hasta cuando no se vuelve a preguntar a ListenBrainz (`monotonic`).
        self.lb_retry_at = 0.0
        self.lb_backoff = _Backoff(lambda: LB_BACKOFF_FIRST_S)

    def _cache_path(self) -> Path:
        return _data_dir() / "catalog-cache.json"

    def load_cache(self) -> None:
        if self._loaded:
            return
        self._loaded = True
        # La cache de Deezer (0.15.0): sus condiciones no permiten guardarla.
        try:
            (_data_dir() / "deezer-cache.json").unlink(missing_ok=True)
        except OSError as exc:
            log.warning("no se pudo borrar la cache antigua: %s", exc)
        raw = _read_json(self._cache_path(), {})
        if isinstance(raw, dict):
            for k, v in list(raw.items())[-MAX_CACHE:]:
                if isinstance(k, str) and isinstance(v, dict):
                    self.cache[k] = v

    def save_cache(self) -> None:
        if not self._dirty:
            return
        self._dirty = False
        try:
            _write_json(self._cache_path(), dict(self.cache))
        except OSError as exc:
            log.warning("no se pudo guardar la cache del catalogo: %s", exc)

    def _remember(self, key: str, value: dict | None) -> None:
        """Guarda un resultado DEFINITIVO. Un fallo de red o un limite no se
        guarda (levanta antes): «sin coincidencia» es `None` y caduca."""
        self.cache[key] = value if value is not None else {"none_at": self.clock()}
        self.cache.move_to_end(key)
        self.asked.pop(key, None)
        while len(self.cache) > MAX_CACHE:
            self.cache.popitem(last=False)
        self._dirty = True

    @staticmethod
    def _key(title: str, artist: str) -> str:
        return f"{im.norm_artist(artist)}|{im.norm_title(title)}"

    def _cached(self, key: str) -> dict | None:
        hit = self.cache.get(key)
        if hit and "none_at" in hit \
                and self.clock() - float(hit.get("none_at") or 0) >= NONE_TTL_S:
            return None
        return hit

    def known(self, title: str, artist: str) -> bool:
        """True si `lookup` contestaria sin pedir nada."""
        self.load_cache()
        return self._cached(self._key(title, artist)) is not None

    async def prepare(self, songs: list[tuple[str, str, float | None]]) -> bool:
        """Pregunta a ListenBrainz por muchas `(titulo, artista, duracion)`.

        False si no contesta (caido, colgado o limitando): queda iTunes, que
        ya avisa el mismo si lo que falta es la red.
        """
        self.load_cache()
        todo = {}
        for title, artist, duration in songs:
            key = self._key(title, artist)
            if title and artist and key not in self.asked and self._cached(key) is None:
                todo.setdefault(key, (title, artist, duration))
        rows = list(todo.items())
        if rows and time.monotonic() < self.lb_retry_at:
            return False
        for i in range(0, len(rows), OPEN_BATCH):
            part = rows[i:i + OPEN_BATCH]
            try:
                found = await OPEN_LOOKUP([(a, im.clean_title(t)) for _, (t, a, _) in part])
            except Busy as exc:
                log.info("ListenBrainz no contesta: %s", exc)
                return False
            except Offline as exc:
                log.info("ListenBrainz no contesta: %s", exc)
                self.lb_retry_at = time.monotonic() + self.lb_backoff.next()
                return False
            self.lb_backoff.reset()
            for (key, (title, artist, duration)), cand in zip(part, found):
                state = score(title, artist, duration, cand)[0] if cand else "none"
                # Sin caratula se mira tambien en iTunes.
                if state == "ok" and cand["artwork_url"]:
                    self._remember(key, cand)
                else:
                    self.asked[key] = cand
                    while len(self.asked) > MAX_CACHE:
                        self.asked.popitem(last=False)
        return True

    async def _itunes(self, path: str, params: dict) -> list[dict]:
        """Filas de iTunes; `[]` es «no hay nada». Si limita o falla, `Busy`: no
        es «sin coincidencia» y no se guarda como tal."""
        for attempt in range(3):
            await self.limiter.wait()
            data = await HTTP_GET(f"{ITUNES_API}/{path}", params)
            if not isinstance(data, dict) or not data.get("error"):
                rows = data.get("results") if isinstance(data, dict) else None
                return [r for r in rows or [] if isinstance(r, dict)]
            await asyncio.sleep(2 ** (attempt + 1))
        raise Busy("iTunes limita o no responde")

    async def lookup(self, title: str, artist: str, *,
                     duration: float | None = None) -> tuple[str, dict | None]:
        """(`ok`|`doubt`|`none`, candidato). Usa la cache. `Offline` sin red."""
        self.load_cache()
        key = self._key(title, artist)
        if self._cached(key) is None:
            await self.prepare([(title, artist, duration)])
        cand = self._cached(key)
        if cand is None:
            async with self.lock:
                cand = self._cached(key)    # otra igual pudo llegar antes
                if cand is None:
                    cand = await self._search(title, artist, duration, self.asked.get(key))
                    self._remember(key, cand)
        if cand is None or "none_at" in cand:
            return "none", None
        return score(title, artist, duration, cand)[0], cand

    async def _search(self, title: str, artist: str, duration: float | None,
                      start: dict | None) -> dict | None:
        """La mejor de iTunes, o `start` (lo de ListenBrainz) si no la mejora."""
        best = (0, 0.0, None)

        def consider(cands: list[dict]) -> bool:
            nonlocal best
            for cand in cands:
                state, total = score(title, artist, duration, cand)
                if _RANK[state] and (_RANK[state], total) > best[:2]:
                    best = (_RANK[state], total, cand)
            return best[0] == 2

        async def ask(**params) -> list[dict]:
            rows = await self._itunes("search", {"media": "music", "entity": "song", **params})
            return [c for c in map(_candidate, rows) if c]

        main = im.main_artist(artist)
        name = im.norm_artist(artist)
        pool = self.pools.get(name) if name else None
        if pool:
            self.pools.move_to_end(name)
            if consider(pool[1]):
                return best[2]
            if not pool[0]:
                # Segunda cancion suya que falta: todas las suyas de una vez.
                pool[1] = await ask(term=main, attribute="artistTerm", limit=200)
                pool[0] = True
                if consider(pool[1]):
                    return best[2]
        term = f"{main} {im.clean_title(title)}".strip()
        rows = await ask(term=term, limit=10)
        if name and not pool:
            self.pools[name] = [False, rows]
            while len(self.pools) > MAX_POOLS:
                self.pools.popitem(last=False)
        # La tienda de Estados Unidos no tiene todo lo que se publica en español.
        if consider(rows) or consider(await ask(term=term, limit=10, country="ES")):
            return best[2]
        if start:
            consider([start])
        return best[2]

    async def album_tracks(self, artist: str, album: str) -> list[dict] | None:
        """Canciones de un album guardado, o None si no se encuentra."""
        term = f"{im.main_artist(artist)} {im.clean_title(album)}".strip()
        wanted = im.fold(im.clean_title(album))
        for store in ({}, {"country": "ES"}):
            best: tuple[float, dict] | None = None
            for item in await self._itunes("search", {
                    "term": term, "media": "music", "entity": "album", "limit": 10, **store}):
                name = str(item.get("collectionName") or "")
                for tail in (" - Single", " - EP"):
                    name = name.removesuffix(tail)
                a = im.similarity(im.norm_artist(artist), im.norm_artist(item.get("artistName")))
                t = im.similarity(wanted, im.fold(im.clean_title(name)))
                if item.get("collectionId") and a >= OK_ARTIST and t >= OK_ARTIST \
                        and (best is None or a + t > best[0]):
                    best = (a + t, {**item, "name": name})
            if best is None:
                continue
            found = best[1]
            rows = await self._itunes("lookup", {
                "id": int(found["collectionId"]), "entity": "song", "limit": 200, **store})
            out = [c for c in map(_candidate, rows) if c]
            for cand in out:
                cand["album"] = found["name"]
                cand["artwork_url"] = _artwork(found) or cand["artwork_url"]
            if out:
                return out
        return None


async def youtube_title(video_id: str) -> tuple[str, str] | None:
    """(titulo, canal) de un video, sin iniciar sesion (oEmbed)."""
    data = await HTTP_GET(OEMBED, {"url": f"https://www.youtube.com/watch?v={video_id}",
                                   "format": "json"})
    if isinstance(data, dict) and data.get("error"):
        raise Busy("YouTube no responde ahora")
    if not isinstance(data, dict) or not data.get("title"):
        return None
    return str(data["title"])[:300], str(data.get("author_name") or "")[:300]


# ---------------------------------------------------------------- trabajador
SourceFinder = Callable[[SavedSong, bool], Awaitable[str | None]]


def _own_book(storage) -> SavedBook:
    """Las guardadas que ESTE dispositivo puede escribir.

    Con nube, `load_saved` es el merge de todos los dispositivos y `save_saved`
    solo cambia el archivo propio: el trabajo (completar, buscar fuentes) se
    elige del libro propio, o seria un bucle sobre lo que no se puede guardar.
    """
    fn = getattr(storage, "load_own_saved", None)
    return fn() if fn else storage.load_saved()


def _local_batches() -> set[str]:
    """Lotes que completa este dispositivo: los suyos y los adoptados. Una
    cancion copiada de otro (al tocarla) no se completa aqui mientras el otro
    siga con su lote."""
    return {b["id"] for r in (REGISTRY, ADOPTED) for b in r.load()}


def _needs_work(song: SavedSong) -> bool:
    imp = song.imp or {}
    return imp.get("meta") == "pending" or (
        imp.get("src") == "pending" and not imp.get("stream"))


def _adopt_orphans(storage, gone: set[str]) -> set[str]:
    """Adopta los lotes a medias que ya nadie completa. Devuelve los nuevos.

    El registro de lotes es local: al reinstalar o cambiar de movil se pierde y
    sus canciones pendientes no las completaba nadie. Se adopta un lote si no
    es de aqui y ninguna de sus canciones cambio en `ADOPT_AFTER_S`. Las que
    faltan se copian TAL CUAL al libro propio (lo unico que se puede escribir).
    Si el dueño volviera, no pasa nada: lo de aqui se escribe con la fecha de la
    cancion mas un instante (`_flush`), asi que cualquier cambio suyo, y sobre
    todo un borrado, gana siempre.
    """
    known = _local_batches() | gone
    book = storage.load_saved()
    last: dict[str, float] = {}
    todo: dict[str, list[SavedSong]] = {}
    for s in book.songs.values():
        b = (s.imp or {}).get("batch")
        if not b or b in known:
            continue
        last[b] = max(last.get(b, 0.0), s.updated_at)
        if not s.deleted and _needs_work(s):
            todo.setdefault(b, []).append(s)
    limit = time.time() - ADOPT_AFTER_S
    new = {b for b in todo if last[b] < limit}
    if not new:
        return set()
    songs = [s for b in new for s in todo[b]]
    own = _own_book(storage).songs
    if any(s.id not in own or own[s.id].updated_at < s.updated_at for s in songs):
        def change(b: SavedBook) -> None:
            for s in songs:
                cur = b.songs.get(s.id)
                if cur is None or cur.updated_at < s.updated_at:
                    b.upsert(s)
        storage.save_saved(change)
    ADOPTED.change(lambda bs: bs.extend({"id": b} for b in sorted(new)))
    log.info("importaciones a medias adoptadas: %d", len(new))
    return new


def _flush_interval(storage) -> float:
    return FLUSH_EVERY_CLOUD_S if getattr(storage, "costly_writes", False) else FLUSH_EVERY_S


class _Backoff:
    """Espera creciente: `first`, el doble, el doble... hasta `BACKOFF_MAX_S`."""

    def __init__(self, first: Callable[[], float]) -> None:
        self._first = first
        self.n = 0

    def next(self) -> float:
        delay = min(BACKOFF_MAX_S, self._first() * (2 ** self.n))
        self.n = min(self.n + 1, 16)
        return delay

    def reset(self) -> None:
        self.n = 0

    def maxed(self) -> bool:
        """La ultima espera ya fue la maxima: sigue sin poder."""
        return self.n > 0 and self._first() * (2 ** (self.n - 1)) >= BACKOFF_MAX_S


def _meta_apply(title: str, artist: str, state: str, cand: dict | None):
    """Lo que el completado le hace a una cancion cuando se escriba."""
    def apply(cur: SavedSong):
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
    return apply


def _source_apply(found: str | None, *, require_pending: bool):
    """El resultado de buscar donde escuchar: `yt:<id>` o «no encontrada»."""
    def apply(cur: SavedSong):
        if cur.deleted or not cur.imp or cur.imp.get("stream"):
            return None
        if require_pending and cur.imp.get("src") != "pending":
            return None
        ci = dict(cur.imp)
        if found:
            ci["src"], ci["stream"] = "ok", found
        else:
            ci["src"] = "none"
        return replace(cur, imp=ci)
    return apply


def _heal_source(cur: SavedSong):
    """Una con fuente pero con `src` sin cerrar: queda en `ok` (si no, el
    trabajador la elegiria para siempre)."""
    if cur.deleted or not cur.imp or not cur.imp.get("stream") or cur.imp.get("src") == "ok":
        return None
    return replace(cur, imp={**cur.imp, "src": "ok"})


class Worker:
    """Completa datos y caratulas, expande albumes y prepara fuentes.

    Vive en el bucle del servidor. Los resultados se acumulan y se escriben
    juntos (una escritura del libro cada pocos segundos, o cada ~30 con nube,
    no una por cancion). Solo trabaja sobre lo que este dispositivo puede
    guardar (`_own_book`). Cualquier fallo de red, de formato, de YouTube o
    de un catalogo es pasajero: pausa con espera creciente y sigue; nunca cae.
    """

    def __init__(self) -> None:
        self.catalog: Catalog | None = None
        self.task: asyncio.Task | None = None
        self.src_task: asyncio.Task | None = None
        self.storage_fn: Callable[[], object] | None = None
        self.find_source: SourceFinder | None = None
        self.priority: "OrderedDict[str, None]" = OrderedDict()
        self.src_priority: "OrderedDict[str, None]" = OrderedDict()
        self.offline = False
        self.progress: dict[str, dict] = {}
        #: Cambia en cada arranque del backend: el cliente lo compara para
        #: saber que el `rev` que tenia ya no vale.
        self.epoch = secrets.token_hex(6)
        self.rev = 0
        self.changed: "OrderedDict[str, int]" = OrderedDict()
        self._lock = threading.Lock()
        self._pending: dict[str, Callable[[SavedSong], SavedSong | None]] = {}
        self._pending_src: dict[str, Callable[[SavedSong], SavedSong | None]] = {}
        self._new_songs: list[SavedSong] = []
        self._staged_albums: list[tuple[str, int, str]] = []
        self._staged_keys: set[tuple[str, int]] = set()
        #: Lotes borrados: nada de ellos se vuelve a escribir.
        self._gone: set[str] = set()
        self._fails: dict[str, int] = {}
        #: Ya preguntadas a ListenBrainz sin respuesta completa: solo iTunes
        #: puede con ellas y no tapan a las que vienen detras.
        self._only_itunes: set[str] = set()
        #: iTunes limita: mientras ListenBrainz tenga trabajo, no se le insiste.
        self._itunes_at = float("-inf")
        self._bo_itunes = _Backoff(lambda: BACKOFF_FIRST_S)
        #: Lo que respondio «ocupado» descansa sin frenar a lo demas: hasta
        #: cuando, y cuantas veces fallo mientras el resto salia bien.
        self._later: dict[str, float] = {}
        self._busy_tries: dict[str, int] = {}
        self._busy_all: dict[str, int] = {}
        #: Canciones cuya fuente busca ahora mismo el reproductor.
        self._playing: set[str] = set()
        self._adopt_at = float("-inf")
        self._last_flush = time.monotonic()
        self._wake: asyncio.Event | None = None
        self._retry_data: asyncio.Event | None = None
        self._retry_src: asyncio.Event | None = None
        self._flush_lock: asyncio.Lock | None = None
        self._bo_data = _Backoff(lambda: BACKOFF_FIRST_S)
        self._bo_src = _Backoff(lambda: SRC_BACKOFF_FIRST_S)
        self._src_queue: deque = deque()
        self._src_queue_at = float("-inf")
        #: La cola trae a TODAS las candidatas (no quedan mas por armar).
        self._src_queue_full = True
        #: Sube con cada trabajo nuevo: una lista armada antes no lo da por hecho.
        self._src_gen = 0
        self._fresh_data = False
        self._src_tried: dict[str, float] = {}
        self._resumed = False
        self._loop = None
        self.background_sources = True
        #: Puede haber fuentes por preparar en segundo plano.
        self._src_rest = True

    # -- estado ---------------------------------------------------------
    def _signal(self, *events: "asyncio.Event | None") -> None:
        """Despierta un evento del bucle, venga la llamada del hilo que venga."""
        loop = self._loop
        for ev in events:
            if ev is None or loop is None:
                continue
            try:
                if asyncio.get_running_loop() is loop:
                    ev.set()
                    continue
            except RuntimeError:
                pass
            try:
                loop.call_soon_threadsafe(ev.set)
            except RuntimeError:  # bucle cerrado
                pass

    def _tick(self) -> int:
        with self._lock:
            self.rev += 1
            return self.rev

    def added(self, batch: str, songs: int, albums: int) -> None:
        self.progress[batch] = {"total": songs, "done": 0, "albums": albums}
        self._only_itunes.clear()   # reimportar repite ids: se preguntan otra vez
        self._itunes_at = float("-inf")
        self._more_sources()
        self._bo_data.reset()
        self._bo_src.reset()
        self._tick()
        self._signal(self._retry_data, self._retry_src)

    def _more_sources(self) -> None:
        """Hay canciones nuevas por buscar: la lista ya armada no las trae."""
        self._src_rest = True
        self._src_queue_at = float("-inf")
        self._src_gen += 1

    def discard_batch(self, batch: str) -> None:
        """Se esta borrando un lote: nada de lo que espera escribirse suyo se
        escribe (una expansion de album a medias lo dejaria huerfano)."""
        self._gone.add(batch)
        self._new_songs = [s for s in self._new_songs
                           if (s.imp or {}).get("batch") != batch]
        self._staged_albums = [a for a in self._staged_albums if a[0] != batch]
        self._staged_keys = {k for k in self._staged_keys if k[0] != batch}

    def forget(self, batch: str) -> None:
        self.discard_batch(batch)
        self.progress.pop(batch, None)
        self._tick()

    def _bump(self, sid: str) -> None:
        with self._lock:
            self.rev += 1
            self.changed[sid] = self.rev
            self.changed.move_to_end(sid)
            while len(self.changed) > 5000:
                self.changed.popitem(last=False)

    def changed_since(self, rev: int, epoch: str | None = None) -> list[str] | None:
        """Ids cambiados despues de `rev`, o None si hay que recargar todo.

        Hay que recargar si el cliente habla de otro arranque del backend
        (`epoch`) o de un `rev` que este no ha llegado a tener (se reinicio).
        """
        with self._lock:
            if (epoch is not None and epoch != self.epoch) or rev > self.rev:
                return None
            if rev == self.rev:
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
        self._signal(self._wake)

    # -- arranque -------------------------------------------------------
    def ensure(self, storage_fn, find_source: SourceFinder | None = None) -> None:
        """Arranca el trabajador si hay algo pendiente. Idempotente."""
        self.storage_fn = storage_fn
        if find_source is not None:
            self.find_source = find_source
        loop = asyncio.get_running_loop()
        if self._loop is not loop:
            # Otro bucle (un reinicio del servidor o un test): lo atado al
            # bucle viejo se rehace; la cache del catalogo se conserva.
            self._loop = loop
            old = self.catalog
            self.catalog = Catalog()
            if old is not None:
                self.catalog.cache, self.catalog._loaded = old.cache, old._loaded
            self._wake = asyncio.Event()
            self._retry_data = asyncio.Event()
            self._retry_src = asyncio.Event()
            self._flush_lock = asyncio.Lock()
            self.task = self.src_task = None
        if self.task is None or self.task.done():
            self.task = loop.create_task(self._run())
        if self.src_task is None or self.src_task.done():
            self.src_task = loop.create_task(self._run_sources())

    def kick(self) -> None:
        self._signal(self._wake)

    def poke_sources(self) -> None:
        """Algo cambio (se pidio buscar otra vez): se acaba la espera."""
        self._more_sources()
        self._src_tried.clear()
        for key in [k for k in self._later if k.startswith("src:")]:
            self._rested(key)
        self._bo_src.reset()
        self._signal(self._retry_src)

    def running(self) -> bool:
        return any(p["done"] < p["total"]
                   or p.get("albums", 0) > sum(1 for k in self._busy_tries
                                               if k.startswith(f"album:{b}:") and self._stuck(k))
                   for b, p in self.progress.items())

    # -- ocupados -------------------------------------------------------
    def _defer(self, key: str, others_ok: bool) -> None:
        """`key` respondio «ocupado». Si lo demas sale bien es cosa suya y
        descansa; si nada sale (el catalogo limita a todos) solo descansa a la
        tercera, para que no sean siempre las mismas las que se prueban."""
        counts = self._busy_tries if others_ok else self._busy_all
        n = counts[key] = counts.get(key, 0) + 1
        if others_ok or n >= 3:
            self._later[key] = time.monotonic() + min(
                BACKOFF_MAX_S, BACKOFF_FIRST_S * 2 ** min(n, 16))

    def _rested(self, key: str) -> None:
        for d in (self._later, self._busy_tries, self._busy_all):
            d.pop(key, None)

    def _resting(self, key: str) -> bool:
        return self._later.get(key, 0.0) > time.monotonic()

    def _stuck(self, key: str) -> bool:
        return self._busy_tries.get(key, 0) > MAX_BUSY_TRIES

    def _data_due(self) -> float | None:
        """Segundos hasta el proximo reintento de datos que aun cuenta como
        trabajo en marcha, o None si no hay."""
        now = time.monotonic()
        due = [t - now for k, t in self._later.items()
               if t > now and not k.startswith("src:") and not self._stuck(k)]
        return min(due) if due else None

    async def _read_book(self, storage) -> SavedBook:
        """El libro propio, nunca a mitad de un volcado: durante `_flush` lo
        acumulado ya no esta en `_pending` y el libro aun no lo trae, y se
        repetirian busquedas ya hechas."""
        if self._flush_lock is None:
            self._flush_lock = asyncio.Lock()
        async with self._flush_lock:
            return await asyncio.to_thread(_own_book, storage)

    def sources_pending(self) -> bool:
        """Hay fuentes por buscar o por escribir: el cliente sigue atento.

        Con el buscador sin poder en la espera maxima solo cuenta lo que falta
        por escribir: el cliente no pregunta cada 6 s para siempre."""
        if self.find_source is None:
            return False
        return bool(self._pending_src) or (not self._bo_src.maxed() and (
            bool(self.src_priority) or (self.background_sources and self._src_rest)))

    async def _nap(self, delay: float, ev: "asyncio.Event | None") -> None:
        """Espera `delay` s, o menos si `ev` se activa (el usuario hizo algo)."""
        if ev is None:
            await asyncio.sleep(delay)
            return
        ev.clear()
        try:
            await asyncio.wait_for(ev.wait(), delay)
        except asyncio.TimeoutError:
            pass

    # -- bucle de datos -------------------------------------------------
    def _resume(self, book: SavedBook) -> None:
        """Tras reiniciar, recupera el progreso de los lotes desde el libro."""
        if self._resumed:
            return
        self._resumed = True
        counts: dict[str, list[int]] = {}
        mine = _local_batches()
        for s in book.songs.values():
            b = (s.imp or {}).get("batch")
            if s.deleted or not b or b in self._gone or b not in mine:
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
        mine = _local_batches()
        for sid in list(self.priority):
            s = book.songs.get(sid)
            self.priority.pop(sid, None)
            if s and not s.deleted and s.imp and s.imp.get("meta") == "pending" \
                    and s.imp.get("batch") in mine and sid not in self._pending:
                out.append(s)
                seen.add(sid)
            if len(out) >= limit:
                return out
        pend = [s for s in book.songs.values()
                if not s.deleted and s.imp and s.imp.get("meta") == "pending"
                and s.imp.get("batch") in mine
                and s.id not in seen and s.id not in self._pending
                and not self._resting(s.id)]
        pend.sort(key=lambda s: -s.added_at)
        return out + pend[:limit - len(out)]

    def _take(self, book: SavedBook, skip: set[str]) -> list[SavedSong]:
        """Todo lo pendiente salvo `skip`: lo que se mira primero y, de lo
        demas, lo mas nuevo. Cada cual sigue en la cola de prioridad hasta que
        le toca (`_todo` la vacia)."""
        first = list(self.priority)
        pend = self._todo(book, len(book.songs))
        waiting = {s.id for s in pend}
        for sid in first:
            if sid in waiting:
                self.priority[sid] = None
        return [s for s in pend if s.id not in skip]

    async def _ask_open(self, pend: list[SavedSong]) -> tuple[list[SavedSong], list[SavedSong], bool]:
        """Pregunta a ListenBrainz por la siguiente ventana. Devuelve la
        ventana, las que ya no necesitan pedir nada y si contesto."""
        window = [s for s in pend if s.id not in self._only_itunes][:OPEN_AHEAD]
        answered = await self.catalog.prepare(
            [(s.title, s.artist, s.duration) for s in window])
        known = [s for s in window if s.title and self.catalog.known(s.title, s.artist)]
        if answered:
            done = {s.id for s in known}
            self._only_itunes.update(s.id for s in window if s.id not in done)
        return window, known, answered

    async def _ready(self, book: SavedBook) -> tuple[list[SavedSong], list[SavedSong]]:
        """La siguiente tanda: las que se completan ya (ListenBrainz las
        resolvio) y unas pocas de las que solo puede completar iTunes."""
        pend = self._take(book, set())
        _, known, answered = await self._ask_open(pend)
        done = {s.id for s in known}
        slow = [s for s in pend if s.id not in done
                and (not answered or s.id in self._only_itunes)][:ITUNES_AT_ONCE]
        if known and time.monotonic() < self._itunes_at:
            slow = []
        for sid in done:
            self.priority.pop(sid, None)
        return known, slow

    def _watched(self, book: SavedBook, done: set[str]) -> SavedSong | None:
        """La que se acaba de mirar y solo puede completar iTunes."""
        mine = _local_batches()
        for sid in list(self.priority):
            s = book.songs.get(sid)
            if sid in self._only_itunes and sid not in done and sid not in self._pending \
                    and s and not s.deleted and s.imp and s.imp.get("meta") == "pending" \
                    and s.imp.get("batch") in mine:
                return s
        return None

    async def _itunes_turns(self, book: SavedBook, slow: list[SavedSong],
                            done: set[str]) -> tuple[list[SavedSong], list]:
        """Las de iTunes, de una en una: en cada turno, antes que la tanda, lo
        que el usuario haya empezado a mirar. Devuelve cuales y que dio cada una."""
        queue, songs, results = list(slow), [], []
        for _ in slow:
            song = self._watched(book, done) or queue.pop(0)
            done.add(song.id)
            self.priority.pop(song.id, None)
            songs.append(song)
            try:
                results.append(await self._complete(song))
            except Exception as exc:
                results.append(exc)
        return songs, results

    async def _meanwhile(self, storage, book: SavedBook, work: Awaitable,
                         done: set[str]):
        """Espera `work` (va al ritmo de iTunes) sin parar ListenBrainz: sigue
        ventana a ventana con lo que no esta en `done`, y lo apunta ahi."""
        task = asyncio.ensure_future(work)
        more = True
        # Se recorre el libro una sola vez, no una por ventana.
        fresh: "OrderedDict[str, SavedSong] | None" = None
        try:
            await asyncio.wait({task}, timeout=0)
            while not task.done():
                if more:
                    if fresh is None:
                        fresh = OrderedDict((s.id, s) for s in self._take(book, done)
                                            if s.id not in self._only_itunes)
                    for sid in reversed(list(self.priority)):
                        if sid in fresh:
                            fresh.move_to_end(sid, last=False)
                    window, known, answered = await self._ask_open(
                        list(islice(fresh.values(), OPEN_AHEAD)))
                    results = await asyncio.gather(
                        *(self._complete(s) for s in known), return_exceptions=True)
                    # La que falla no corta el turno de iTunes: vuelve en la
                    # siguiente tanda, que cuenta los fallos (`_digest`).
                    for s, r in zip(known, results):
                        if not isinstance(r, BaseException):
                            done.add(s.id)
                            self.priority.pop(s.id, None)
                    for s in window if answered else known:
                        fresh.pop(s.id, None)
                    more = bool(window) and (answered or bool(known))
                else:           # lo acumulado no espera a que iTunes termine
                    await asyncio.wait({task}, timeout=_flush_interval(storage))
                await self._flush(storage)
            return task.result()
        finally:
            if not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    async def _run(self) -> None:
        try:
            while True:
                storage = None
                try:
                    storage = self.storage_fn()
                    if time.monotonic() - self._adopt_at > ADOPT_CHECK_S:
                        self._adopt_at = time.monotonic()
                        if await asyncio.to_thread(_adopt_orphans, storage, set(self._gone)):
                            self._resumed = False     # suman a lo que falta
                            self._more_sources()
                    book = await self._read_book(storage)
                    self._resume(book)
                    known, slow = await self._ready(book)
                    done = {s.id for s in known + slow}
                    # Las canciones antes que el album: uno que iTunes no quiere
                    # dar no las frena.
                    results = await asyncio.gather(
                        *(self._complete(s) for s in known), return_exceptions=True)
                    turns, got = [], []
                    if slow:
                        turns, got = await self._meanwhile(
                            storage, book, self._itunes_turns(book, slow, done), done)
                    todo, results = known + turns, results + got
                    busy_album: Busy | None = None
                    albums_done = False
                    try:
                        albums_done = await self._meanwhile(
                            storage, book, self._albums(storage), done)
                    except Busy as exc:
                        busy_album = exc
                    # ListenBrainz siguio entre tanto
                    bulk = bool(done - {s.id for s in known + slow + turns})
                    songs_ok = bulk or any(not isinstance(r, BaseException) for r in results)
                    if got and all(isinstance(r, Busy) for r in got) and (known or bulk):
                        self._itunes_at = time.monotonic() + self._bo_itunes.next()
                    elif any(not isinstance(r, BaseException) for r in got):
                        self._bo_itunes.reset()
                    if not todo and not albums_done and busy_album is None:
                        # Se termina: se escribe ya lo de datos. Las fuentes
                        # solas esperan su turno (no se vuelca el libro entero
                        # cada vez que el usuario se desplaza).
                        await self._flush(storage, force=bool(
                            self._pending or self._new_songs or self._staged_albums))
                        if self._fresh_data:      # ya se les puede buscar fuente
                            self._fresh_data = False
                            self._more_sources()
                        due = self._data_due()
                        if due is None:
                            for p in self.progress.values():
                                p["done"] = p["total"]
                        self.offline = False
                        self._bo_data.reset()
                        if self._wake is None:
                            return
                        self._wake.clear()
                        try:
                            await asyncio.wait_for(
                                self._wake.wait(), 30 if due is None else min(30, due + 0.01))
                        except asyncio.TimeoutError:
                            pass
                        continue
                    self._fresh_data = self._fresh_data or songs_ok or albums_done
                    self._digest(todo, results, others_ok=albums_done or bulk)
                    if busy_album is not None and not songs_ok:
                        raise busy_album
                    self.offline = False
                    self._bo_data.reset()
                    await self._flush(storage)
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    await self._pause(storage, exc)
        except asyncio.CancelledError:
            raise

    def _digest(self, todo: list[SavedSong], results: list, *,
                others_ok: bool = False) -> None:
        """Mira lo que dio cada cancion. Si algo fallo, levanta el primer error
        (el bucle se pausa), salvo las «ocupadas» cuando otras salieron bien:
        esas descansan y el resto sigue. Una cancion que falla por algo que no
        es de red (nunca `Offline`, `Busy` incluido) se cuenta y se deja «sin
        datos» al tercer intento, para que no bloquee a las demas."""
        failed = [(s, r) for s, r in zip(todo, results) if isinstance(r, BaseException)]
        for s, r in zip(todo, results):
            if not isinstance(r, BaseException):
                self._fails.pop(s.id, None)
                self._rested(s.id)
        others_ok = others_ok or len(failed) < len(todo)
        for s, r in failed:
            if isinstance(r, Busy):
                self._defer(s.id, others_ok)
        if others_ok:
            failed = [(s, r) for s, r in failed if not isinstance(r, Busy)]
        if not failed:
            return
        for s, r in failed:
            if not isinstance(r, Offline):
                n = self._fails[s.id] = self._fails.get(s.id, 0) + 1
                if n >= MAX_SONG_FAILS:
                    log.warning("no se pudo completar %s (%s): se deja sin datos", s.id, r)
                    self._fails.pop(s.id, None)
                    self._pending[s.id] = _meta_apply("", "", "none", None)
        raise failed[0][1]

    async def _pause(self, storage, exc: Exception) -> None:
        """Un fallo pasajero: se escribe lo que haya y se espera cada vez mas."""
        if isinstance(exc, Offline):
            self.offline = not isinstance(exc, Busy)   # Busy: hay red
            if self.offline and self.catalog:          # al volver la red, ya
                self.catalog.lb_retry_at = 0.0
            log.info("el completado de importaciones espera: %s", exc)
        else:
            log.warning("el completado de importaciones fallo, se reintenta: %r", exc,
                        exc_info=exc)
        if storage is not None:
            try:
                await self._flush(storage, force=True)
            except Exception as err:
                log.debug("no se pudo escribir al pausar: %s", err)
        await self._nap(self._bo_data.next(), self._retry_data)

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
            state, cand = await self.catalog.lookup(title, artist, duration=song.duration)
        self._pending[song.id] = _meta_apply(title, artist, state, cand)

    async def _albums(self, storage) -> bool:
        """Expande UN album pendiente de algun lote. True si hizo algo.

        Las canciones y la marca del album se acumulan y se escriben juntas
        (`_flush`), no una escritura por album.
        """
        for rec in REGISTRY.load():
            bid = rec["id"]
            if bid in self._gone:
                continue
            for i, al in enumerate(rec.get("albums") or []):
                key = f"album:{bid}:{i}"
                if al.get("state") != "pending" or (bid, i) in self._staged_keys \
                        or self._resting(key):
                    continue
                try:
                    tracks = await self.catalog.album_tracks(al.get("artist", ""), al.get("album", ""))
                except Busy:
                    self._defer(key, True)      # el siguiente album no espera
                    raise
                self._rested(key)
                if bid in self._gone:  # se borro mientras se buscaba
                    return True
                await self._add_album(storage, rec, tracks or [])
                self._staged_albums.append((bid, i, "ok" if tracks else "none"))
                self._staged_keys.add((bid, i))
                self._tick()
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
        if self._flush_lock is None:
            self._flush_lock = asyncio.Lock()
        async with self._flush_lock:        # sin volcados mientras se compara
            book = await asyncio.to_thread(storage.load_saved)
            known = _library_keys(book)
            for s in self._new_songs:
                known.setdefault((im.norm_artist(s.artist), im.norm_title(s.title)), s.id)
            staged = {s.id for s in self._new_songs}
            self._new_songs.extend(
                s for s in songs
                if (im.norm_artist(s.artist), im.norm_title(s.title)) not in known
                and s.id not in staged
                and (book.songs.get(s.id) is None or book.songs[s.id].deleted))

    async def _flush(self, storage, force: bool = False) -> None:
        """Escribe de una vez lo acumulado: datos, fuentes, albumes.

        Una escritura cada `_flush_interval` como mucho, salvo `force` (se
        termina o se pausa). Si no se puede escribir, lo acumulado se conserva
        y se levanta `Busy` (el bucle espera y reintenta).
        """
        if not (self._pending or self._pending_src or self._new_songs or self._staged_albums):
            return
        n = len(self._pending) + len(self._pending_src) + len(self._new_songs)
        if not force and n < FLUSH_EVERY_N and \
                time.monotonic() - self._last_flush < _flush_interval(storage):
            return
        if self._flush_lock is None:
            self._flush_lock = asyncio.Lock()
        async with self._flush_lock:
            pending, self._pending = self._pending, {}
            pend_src, self._pending_src = self._pending_src, {}
            new_songs, self._new_songs = self._new_songs, []
            albums, self._staged_albums = self._staged_albums, []
            if not (pending or pend_src or new_songs or albums):
                return
            self._last_flush = time.monotonic()
            now = time.time()
            own = {b["id"] for b in REGISTRY.load()}
            live = own - self._gone
            changed: list[str] = []
            meta_done: dict[str, str | None] = {}
            added: dict[str, int] = {}

            def change(b: SavedBook) -> None:
                changed.clear(), meta_done.clear(), added.clear()
                for s in new_songs:
                    batch = (s.imp or {}).get("batch")
                    if batch not in live:  # su lote ya no esta: no hay quien lo borre
                        continue
                    cur = b.songs.get(s.id)
                    if cur is not None and not cur.deleted:
                        continue
                    if cur is not None:
                        s = replace(s, updated_at=max(s.updated_at, cur.updated_at + 0.001))
                    b.upsert(s)
                    changed.append(s.id)
                    added[batch] = added.get(batch, 0) + 1
                for sid in list(pending) + [k for k in pend_src if k not in pending]:
                    cur = b.songs.get(sid)
                    if cur is None or cur.deleted:
                        continue
                    new = cur
                    fn = pending.get(sid)
                    if fn is not None:
                        out = fn(new)
                        if out is not None:
                            new = out
                            meta_done[sid] = (cur.imp or {}).get("batch")
                    fn = pend_src.get(sid)
                    if fn is not None:
                        out = fn(new)
                        if out is not None:
                            new = out
                    if new is not cur:
                        # Un lote adoptado: que gane cualquier cambio de su dueño.
                        mine = (cur.imp or {}).get("batch") in own
                        b.upsert(replace(new, updated_at=max(
                            now if mine else 0.0, cur.updated_at + 0.001)))
                        changed.append(sid)

            try:
                await asyncio.to_thread(storage.save_saved, change)
            except Exception as exc:
                log.warning("no se pudo escribir el completado: %s", exc)
                for k, v in pending.items():
                    self._pending.setdefault(k, v)
                for k, v in pend_src.items():
                    self._pending_src.setdefault(k, v)
                self._new_songs[:0] = new_songs
                self._staged_albums[:0] = albums
                raise Busy("no se pudo escribir el libro") from exc
            for sid in changed:
                self._bump(sid)
            for sid, b in meta_done.items():
                p = self.progress.get(b)
                if p:
                    p["done"] = min(p["total"], p["done"] + 1)
            if albums or added:
                done_albums = [a for a in albums if a[0] not in self._gone]

                def mark(bs):
                    for b in bs:
                        for bid, i, state in done_albums:
                            if b.get("id") == bid and i < len(b.get("albums") or []):
                                b["albums"][i]["state"] = state
                        if b.get("id") in added:
                            c = b.setdefault("counts", {})
                            c["songs"] = int(c.get("songs", 0)) + added[b["id"]]
                await asyncio.to_thread(REGISTRY.change, mark)
                for bid, i, _ in albums:
                    self._staged_keys.discard((bid, i))
                    p = self.progress.get(bid)
                    if p and p.get("albums"):
                        p["albums"] -= 1
                self._tick()
            if self.catalog:
                await asyncio.to_thread(self.catalog.save_cache)

    def stage_source(self, sid: str, fn) -> None:
        """Un resultado de fuente que se escribe con el proximo `_flush`."""
        self._pending_src[sid] = fn

    # -- fuentes ----------------------------------------------------------
    async def _pick_sources(self, storage, busy: set[str]) -> list[tuple[SavedSong, bool]]:
        picked: list[tuple[SavedSong, bool]] = []
        mine = _local_batches()
        if self.src_priority:
            book = await self._read_book(storage)
            for sid in list(self.src_priority):
                self.src_priority.pop(sid, None)
                s = book.songs.get(sid)
                if s and not s.deleted and s.imp and s.imp.get("src") == "pending" \
                        and s.imp.get("batch") in mine \
                        and not s.imp.get("stream") and sid not in busy \
                        and sid not in self._pending_src:
                    picked.append((s, True))
                if len(picked) >= SOURCE_CONCURRENCY * 2:
                    break
        if picked or not (self.background_sources and not self.running()):
            return picked
        now, gen = time.monotonic(), self._src_gen
        # La lista de candidatas se arma de vez en cuando, no en cada vuelta:
        # leer el libro entero (hasta 20.000 canciones) es lo caro.
        if now - self._src_queue_at > 20 or (not self._src_queue and not self._src_queue_full):
            book = await self._read_book(storage)
            rest = [s for s in book.songs.values()
                    if not s.deleted and s.imp and s.imp.get("src") == "pending"
                    and s.imp.get("batch") in mine and not s.imp.get("stream")
                    and s.imp.get("meta") != "pending" and s.id not in busy
                    and not self._stuck(f"src:{s.id}")
                    and s.id not in self._pending_src]
            rest.sort(key=lambda s: -s.added_at)
            self._src_queue = deque(rest[:200])
            self._src_queue_full = len(rest) <= 200
            if gen == self._src_gen:
                self._src_queue_at = now
        deferred = []
        while self._src_queue and len(picked) < SOURCE_CONCURRENCY:
            s = self._src_queue.popleft()
            if s.id in busy or s.id in self._pending_src or self._stuck(f"src:{s.id}"):
                continue
            if now - self._src_tried.get(s.id, float("-inf")) < SRC_COOLDOWN_S \
                    or self._resting(f"src:{s.id}"):
                deferred.append(s)       # la proxima vez, pasado el reposo
                continue
            picked.append((s, False))
        self._src_queue.extend(deferred)
        if not self._src_queue and self._src_queue_full and not picked \
                and not self._pending_src and not busy and gen == self._src_gen:
            self._src_rest = False       # no queda ninguna por buscar
        for s, prio in picked:
            self._src_tried[s.id] = now
        if len(self._src_tried) > 5000:
            self._src_tried = {k: v for k, v in self._src_tried.items()
                               if now - v < SRC_COOLDOWN_S}
        return picked

    async def _run_sources(self) -> None:
        sem = asyncio.Semaphore(SOURCE_CONCURRENCY)
        busy: set[str] = set()
        blocked = [False]
        served: list[bool] = []             # las que si se pudieron buscar
        refused: list[SavedSong] = []       # las que respondieron «ocupado»

        async def one(song: SavedSong, priority: bool) -> None:
            async with sem:
                try:
                    if song.id in self._playing:
                        return               # ya la busca el reproductor, y la guarda
                    if (song.imp or {}).get("batch") in self._gone:
                        return               # su lote se borro mientras esperaba
                    await find_stream(song.id, self.storage_fn(), priority=priority,
                                      background=True, song=song)
                    self._rested(f"src:{song.id}")
                    served.append(True)
                except Offline as exc:  # sin red o YouTube ocupado: se espera
                    if isinstance(exc, (Busy, SourceUnavailable)):
                        refused.append(song)
                    else:
                        blocked[0] = True
                    self._src_queue.append(song)     # sigue pendiente
                    log.debug("fuente de %s: %s", song.id, exc)
                except Exception as exc:
                    n = self._fails[song.id] = self._fails.get(song.id, 0) + 1
                    log.debug("fuente de %s: %r", song.id, exc)
                    if n >= MAX_SONG_FAILS:
                        self._fails.pop(song.id, None)
                        self.stage_source(song.id, _source_apply(None, require_pending=True))
                    else:
                        self._src_queue.append(song)
                finally:
                    busy.discard(song.id)

        try:
            while True:
                storage = None
                try:
                    idle = not self.src_priority and not (
                        self.background_sources and self._src_rest and not self.running())
                    if self.find_source is None or idle:
                        if self._pending_src and self.storage_fn:
                            await self._flush(self.storage_fn())
                        await asyncio.sleep(SRC_IDLE_S)
                        continue
                    storage = self.storage_fn()
                    picked = await self._pick_sources(storage, busy)
                    if not picked:
                        await self._flush(storage)
                        await asyncio.sleep(SRC_IDLE_S)
                        continue
                    tasks = []
                    for s, prio in picked:
                        busy.add(s.id)
                        tasks.append(asyncio.create_task(one(s, prio)))
                    served.clear(), refused.clear()
                    await asyncio.gather(*tasks)
                    await self._flush(storage)
                    if refused and served:
                        # Otras se buscaron bien: es cosa de esa cancion.
                        for s in refused:
                            self._defer(f"src:{s.id}", True)
                    elif refused:
                        blocked[0] = True
                    if blocked[0]:
                        # YouTube apagado u ocupado, sin red: no se insiste.
                        blocked[0] = False
                        await self._nap(self._bo_src.next(), self._retry_src)
                        continue
                    self._bo_src.reset()
                    # Sin prisa: no compite con la cancion que suena.
                    await asyncio.sleep(SRC_PAUSE_PRIORITY_S if picked[0][1] else SRC_PAUSE_S)
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    log.warning("la preparacion de fuentes fallo, se reintenta: %r", exc,
                                exc_info=exc)
                    await self._nap(self._bo_src.next(), self._retry_src)
        except asyncio.CancelledError:
            raise


WORKER = Worker()


async def find_stream(sid: str, storage, *, priority: bool, background: bool = False,
                      song: SavedSong | None = None) -> str | None:
    """`yt:<id>` donde suena una cancion importada, buscandolo si hace falta.

    Lo encontrado se guarda en la cancion. Si no se encuentra, la cancion pasa
    a «no encontrada» (gris, con «Buscar a mano»). Si no se pudo buscar ahora
    (sin red, YouTube apagado u ocupado) levanta `Offline`/`SourceUnavailable`:
    la cancion NO se marca y se puede reintentar.

    `background`: el resultado se acumula y se escribe con el proximo `_flush`
    (no una escritura por cancion). Si no, se escribe ya; una cancion de otro
    dispositivo se copia antes al libro propio para poder guardarla.
    """
    if song is None:
        book = await asyncio.to_thread(storage.load_saved)
        song = book.songs.get(sid)
    if song is None or song.deleted or not song.imp:
        return None
    if song.imp.get("stream"):
        if song.imp.get("src") != "ok":
            WORKER.stage_source(sid, _heal_source)
        return song.imp["stream"]
    if song.imp.get("src") == "none":    # ya se busco y no esta: no se repite
        return None
    if WORKER.find_source is None:
        raise SourceUnavailable("el buscador de fuentes no esta listo")
    if background:
        found = await WORKER.find_source(song, priority)
    else:
        WORKER._playing.add(sid)
        try:
            found = await WORKER.find_source(song, priority)
        finally:
            WORKER._playing.discard(sid)
    if found is False:  # el buscador no pudo intentarlo (YouTube ocupado)
        raise SourceUnavailable("no se pudo buscar ahora")
    apply = _source_apply(found or None, require_pending=background)
    if background:
        WORKER.stage_source(sid, apply)
        return found or None
    now = time.time()

    def change(b: SavedBook) -> None:
        cur = b.songs.get(sid)
        if cur is None:  # de otro dispositivo: se copia a este libro
            cur = song
        elif cur.deleted:
            return
        new = apply(cur)
        if new is not None:
            b.upsert(replace(new, updated_at=max(now, cur.updated_at + 0.001)))

    try:
        await asyncio.to_thread(storage.save_saved, change)
    except Exception as exc:  # suena igual; se volvera a guardar
        log.warning("no se pudo guardar la fuente de %s: %s", sid, exc)
        return found or None
    WORKER._bump(sid)
    WORKER._src_queue = deque(q for q in WORKER._src_queue if q.id != sid)
    return found or None


def answer_doubt(sid: str, yes: bool, storage) -> SavedSong | None:
    """«¿Es esta?»: sí aplica la propuesta; no la deja «no encontrada»."""
    now = time.time()
    out: list[SavedSong] = []
    # De otro dispositivo: se copia a este libro al contestar.
    foreign = storage.load_saved().songs.get(sid)

    def change(b: SavedBook) -> None:
        cur = b.songs.get(sid)
        if cur is None:
            cur = foreign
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
    """«Buscarlas otra vez más tarde»: las no encontradas vuelven a la cola.

    Cada una cambia, asi que el cliente se entera por `changed_since`.
    """
    now = time.time()
    ids: list[str] = []

    def change(b: SavedBook) -> None:
        ids.clear()
        for sid, cur in list(b.songs.items()):
            if cur.deleted or not cur.imp or cur.imp.get("src") != "none":
                continue
            if batch and cur.imp.get("batch") != batch:
                continue
            ci = dict(cur.imp)
            ci["src"] = "pending"
            b.upsert(replace(cur, imp=ci, updated_at=max(now, cur.updated_at + 0.001)))
            ids.append(sid)

    storage.save_saved(change)
    for sid in ids:
        WORKER._bump(sid)
    WORKER.poke_sources()
    WORKER.kick()
    return len(ids)
