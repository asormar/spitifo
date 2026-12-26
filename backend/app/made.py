"""Listas hechas para el usuario y listas de genero (T118).

Tres listas que no salen de la biblioteca:

- **Lista de un genero**: artistas con esa etiqueta en ListenBrainz y sus
  canciones mas oidas. Se guarda en disco para volver a verla sin red.
- **Descubrimiento semanal**: una cancion de cada artista parecido a los del
  usuario que no tiene. Se guarda en la biblioteca (`made-<device>.json`), asi
  que todos sus dispositivos ven la misma. Entre dos hechas a la vez gana la
  primera.
- **Novedades**: lo publicado en 30 dias por los artistas de la biblioteca.
  iTunes se entera antes; MusicBrainz da el enlace exacto de cada artista (dos
  que se llaman igual no se confunden) y completa lo que falte. Una revision al
  dia, guardada en este equipo.

Los datos son abiertos (ListenBrainz y MusicBrainz). Una cancion solo tiene
nombre y artista hasta que se empareja con un video, como en las importadas.
Hacia fuera van nombres de genero e identificadores de artista, nunca lo que el
usuario ha escuchado.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import math
import random
import re
import time
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass
from datetime import date, timedelta
from pathlib import Path

from . import tls
from .artistinfo import MB_RETRY_S, fold, shared_musicbrainz, split_artists
from .importing import Busy, Offline, RateLimiter, _read_json, _write_json
from .made_book import MadeBook
from .models import Track

log = logging.getLogger("spitifo.made")

LB_API = "https://api.listenbrainz.org/1"
CAA = "https://coverartarchive.org"

#: ListenBrainz admite 30 peticiones cada 10 s por IP: se deja margen, y el
#: trabajo de fondo se queda con menos de la mitad.
LB_WINDOW_S, LB_MAX, LB_MAX_BACKGROUND = 10.0, 27, 12
LB_CONCURRENCY = 5
LB_TIMEOUT_S = 15.0
LB_RETRY_S = 1.0

GENRE_ARTISTS = 14
GENRE_PER_ARTIST = 10
GENRE_TTL_S = 7 * 24 * 3600
GENRE_FILES = 60
#: Con menos canciones que esto se completan con las etiquetadas sueltas.
GENRE_FEW = 30

NEED_ARTISTS = 5
WEEK_SONGS = 30
WEEK_MIN = 8
WEEK_SEEDS = 7
WEEK_POOL = 120
#: Con tantos artistas ya mirados no se espera al resto del perfil.
WEEK_KNOWN = 15

NEWS_DAYS = 30
NEWS_ARTISTS = 120
NEWS_BATCH = 40
NEWS_TTL_S = 20 * 3600
#: Con artistas nuevos en la biblioteca se mira antes, pero no a cada rato.
NEWS_AGAIN_S = 600
NEWS_MAX = 60
MB_TRIES = 7
#: Lanzamientos a los que se les cuentan las canciones de fondo.
NEWS_COUNTED = 20

#: Tras un fallo no se reintenta antes de esto.
COOLDOWN_S = 60.0

#: iTunes admite varios artistas por consulta.
APPLE_BATCH = 40
APPLE_ALBUMS = 6

#: Una cancion o un lanzamiento es un id de MusicBrainz o uno de iTunes.
ID_RE = re.compile(r"^(?:[0-9]{1,15}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$")
MBID_RE = re.compile(r"^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$")
#: Lo que no se quiere en una lista para escuchar.
_JUNK = re.compile(
    r"\b(?:intro|outro|interlude|skit|commentary|karaoke|a cappella|acapella|"
    r"instrumental|live|remix|mix|demo|edit|en vivo|en directo)\b", re.IGNORECASE)
MIN_SONG_S, MAX_SONG_S = 75, 12 * 60

VERSION = 1


# ------------------------------------------------------------------ semanas
def monday(day: date) -> date:
    return day - timedelta(days=day.weekday())


def _today() -> date:
    return date.today()


# ------------------------------------------------------------- ListenBrainz
class ListenBrainzApi:
    """Cliente con limitador. Vive lo que su bucle de asyncio."""

    def __init__(self) -> None:
        self.limiter = RateLimiter(LB_MAX, LB_WINDOW_S)
        self.background = RateLimiter(LB_MAX_BACKGROUND, LB_WINDOW_S)
        self.sem = asyncio.Semaphore(LB_CONCURRENCY)
        self._client = None

    async def _send(self, path: str, params: dict | None, body: dict | None):
        """`(status, cabeceras, json)`. Punto de inyeccion de los tests."""
        if self._client is None:
            import httpx
            from .config import USER_AGENT
            self._client = httpx.AsyncClient(
                timeout=httpx.Timeout(LB_TIMEOUT_S, connect=8.0),
                headers={"User-Agent": USER_AGENT}, **tls.options())
        import httpx
        try:
            if body is None:
                r = await self._client.get(LB_API + path, params=params)
            else:
                r = await self._client.post(LB_API + path, json=body)
        except httpx.ReadTimeout:
            return 504, {}, None  # hay red: es el servicio, que no contesta
        except httpx.HTTPError as exc:
            raise Offline(str(exc)) from exc
        try:
            data = r.json()
        except ValueError:
            data = None
        return r.status_code, r.headers, data

    async def call(self, path: str, params: dict | None = None,
                   body: dict | None = None, *, background: bool = False):
        """JSON de la respuesta, o None si ListenBrainz no tiene eso."""
        broken = False
        for _ in range(3):
            if background:
                await self.background.wait()
            await self.limiter.wait()
            async with self.sem:
                status, headers, data = await self._send(path, params, body)
            if status == 429:
                try:
                    wait = float(headers.get("X-RateLimit-Reset-In") or 2)
                except ValueError:
                    wait = 2.0
                await asyncio.sleep(min(max(wait, 0.5), LB_WINDOW_S))
                continue
            if status >= 500 or (status == 200 and data is None):
                # Falla a ratos: una lista son ~20 peticiones y basta una.
                if not broken:
                    broken = True
                    await asyncio.sleep(LB_RETRY_S)
                    continue
                raise Busy(f"ListenBrainz respondio {status}")
            return data if status == 200 else None
        raise Busy("ListenBrainz limita")


_API: ListenBrainzApi | None = None
_API_LOOP = None


def api() -> ListenBrainzApi:
    global _API, _API_LOOP
    loop = asyncio.get_running_loop()
    if _API is None or _API_LOOP is not loop:
        _API, _API_LOOP = ListenBrainzApi(), loop
    return _API


# ---------------------------------------------------------------- canciones
#: Canciones vistas hace poco: tocar una no vuelve a pedir sus datos.
_SONGS: "OrderedDict[str, dict]" = OrderedDict()
_SONGS_MAX = 5000


def remember(songs: list[dict]) -> None:
    for song in songs:
        _SONGS[song["source_id"]] = song
        _SONGS.move_to_end(song["source_id"])
    while len(_SONGS) > _SONGS_MAX:
        _SONGS.popitem(last=False)


def _text(value: object) -> str:
    return value.strip()[:300] if isinstance(value, str) else ""


def make_song(mbid: str, title: str, artist: str, *, album: str | None = None,
              ms: object = None, artwork: str | None = None,
              year: object = None, artist_mbid: str | None = None,
              rank: int = 0) -> dict:
    ok_ms = isinstance(ms, (int, float)) and not isinstance(ms, bool) and ms > 0
    return Track(
        source="listenbrainz", source_id=mbid, title=title, artist=artist,
        album=album or None, duration_s=round(ms / 1000) if ok_ms else None,
        artwork_url=artwork, year=str(year) if year else None,
        extra={"mbid": mbid, "artist_mbid": artist_mbid, "rank": rank,
               "needs_resolve": True, "match_state": "lazy"}).to_dict()


def _artists_of(raw: dict) -> list[dict]:
    artists = (raw.get("artist") or {}).get("artists")
    return [a for a in artists if isinstance(a, dict) and a.get("artist_mbid")
            ] if isinstance(artists, list) else []


def song_from_metadata(mbid: str, raw: object) -> dict | None:
    if not isinstance(raw, dict):
        return None
    recording = raw.get("recording") or {}
    release = raw.get("release") or {}
    title = _text(recording.get("name"))
    artist = _text((raw.get("artist") or {}).get("name"))
    if not title or not artist:
        return None
    art = None
    if release.get("caa_id") and release.get("caa_release_mbid"):
        art = (f"{CAA}/release/{release['caa_release_mbid']}/"
               f"{release['caa_id']}-250.jpg")
    first = _artists_of(raw)
    return make_song(mbid, title, artist, album=_text(release.get("name")),
                     ms=recording.get("length"), artwork=art,
                     year=release.get("year"),
                     artist_mbid=first[0]["artist_mbid"] if first else None)


def listenable(song: dict) -> bool:
    if _JUNK.search(song["title"]):
        return False
    secs = song["duration_s"]
    return secs is None or MIN_SONG_S <= secs <= MAX_SONG_S


def _song_key(song: dict) -> tuple[str, str]:
    title = re.sub(r"[(\[].*?[)\]]", " ", song["title"])
    return fold(song["artist"]), fold(title) or fold(song["title"])


async def _metadata(mbids: list[str], inc: str, background: bool) -> dict:
    if not mbids:
        return {}
    data = await api().call("/metadata/recording/", body={
        "recording_mbids": mbids, "inc": inc}, background=background)
    return data if isinstance(data, dict) else {}


async def _popularity(kind: str, mbids: list[str], background: bool) -> dict:
    """`{mbid: escuchas}`. Solo ordena: si falla, todo vale cero."""
    if not mbids:
        return {}
    try:
        data = await api().call(f"/popularity/{kind}",
                                body={f"{kind}_mbids": mbids},
                                background=background)
    except Offline as exc:
        log.info("sin popularidad (%s): %s", kind, exc)
        return {}
    return {row.get(f"{kind}_mbid"): int(row.get("total_listen_count") or 0)
            for row in data or [] if isinstance(row, dict)}


def song_from_itunes(raw: dict) -> dict | None:
    title, artist = _text(raw.get("trackName")), _text(raw.get("artistName"))
    if raw.get("kind") != "song" or not raw.get("trackId") or not title or not artist:
        return None
    art = (raw.get("artworkUrl100") or "").replace("100x100", "300x300")
    return make_song(str(raw["trackId"]), title, artist,
                     album=_text(raw.get("collectionName")),
                     ms=raw.get("trackTimeMillis"), artwork=art or None,
                     year=(raw.get("releaseDate") or "")[:4])


async def songs_of(mbids: list[str], *, background: bool = False) -> list[dict]:
    """Canciones con sus datos y escuchas, en el orden pedido."""
    mbids = list(dict.fromkeys(mbids))
    data, ranks = await asyncio.gather(
        _metadata(mbids, "artist release", background),
        _popularity("recording", mbids, background))
    out = []
    for mbid in mbids:
        song = song_from_metadata(mbid, data.get(mbid))
        if song:
            song["extra"]["rank"] = ranks.get(mbid, 0)
            out.append(song)
    return out


async def _artist_recordings(mbid: str, n: int, background: bool) -> list[str]:
    """Las canciones mas oidas de UN artista."""
    data = await api().call(f"/lb-radio/artist/{mbid}", {
        "mode": "easy", "max_similar_artists": 0,
        "max_recordings_per_artist": n, "pop_begin": 80, "pop_end": 100},
        background=background)
    rows = [r for v in data.values() if isinstance(v, list) for r in v
            ] if isinstance(data, dict) else []
    return [r["recording_mbid"] for r in rows
            if isinstance(r, dict) and isinstance(r.get("recording_mbid"), str)]


async def _gather(tasks) -> list:
    """Resultados de los que salieron bien; si fallan todos, su error."""
    results = await asyncio.gather(*tasks, return_exceptions=True)
    good = [r for r in results if not isinstance(r, BaseException)]
    bad = [r for r in results if isinstance(r, BaseException)]
    for exc in bad:
        if not isinstance(exc, Offline):
            raise exc
    if bad and not good:
        raise bad[0]
    return good


# ------------------------------------------------------------------- genero
def _tag(name: str) -> str:
    return " ".join(fold(name).replace("-", " ").split())


def tagged_artists(metadata: dict, genre: str) -> dict[str, tuple[int, float]]:
    """`{artista: (votos, peso del genero en el)}` de los etiquetados."""
    want = _tag(genre)
    out: dict[str, tuple[int, float]] = {}
    for raw in metadata.values():
        tags = (raw.get("tag") or {}).get("artist") if isinstance(raw, dict) else None
        votes: dict[str, dict[str, int]] = {}
        for tag in tags or []:
            if isinstance(tag, dict) and isinstance(tag.get("count"), int):
                votes.setdefault(tag.get("artist_mbid"), {})[
                    _tag(str(tag.get("tag") or ""))] = tag["count"]
        for artist in _artists_of(raw) if isinstance(raw, dict) else []:
            mine = votes.get(artist["artist_mbid"], {})
            if mine.get(want, 0) > 0:
                out[artist["artist_mbid"]] = (
                    mine[want], mine[want] / max(mine.values()))
    return out


def mix_by_artist(songs: list[dict], per_artist: int = GENRE_PER_ARTIST) -> list[dict]:
    """La mas oida de cada artista, luego la segunda… sin repetir cancion."""
    by_artist: dict[str, list[dict]] = {}
    seen: set[tuple[str, str]] = set()
    for song in sorted(songs, key=lambda s: -s["extra"]["rank"]):
        key = _song_key(song)
        if key in seen:
            continue
        seen.add(key)
        rows = by_artist.setdefault(song["extra"]["artist_mbid"] or key[0], [])
        if len(rows) < per_artist:
            rows.append(song)
    out = []
    for i in range(per_artist):
        out.extend(sorted((r[i] for r in by_artist.values() if len(r) > i),
                          key=lambda s: -s["extra"]["rank"]))
    return out


async def fetch_genre(genre: str) -> list[dict]:
    tag = " ".join(genre.lower().split())
    rows = await _gather([api().call("/lb-radio/tags", {
        "tag": tag, "count": 200, "pop_begin": a, "pop_end": b,
        "operator": "or"}) for a, b in ((0, 30), (30, 70), (70, 100))])
    found = [r for part in rows for r in part or []
             if isinstance(r, dict) and isinstance(r.get("recording_mbid"), str)]
    if not found:
        return []
    meta = await _metadata(list({r["recording_mbid"] for r in found}),
                           "artist tag release", False)
    tagged = await asyncio.to_thread(tagged_artists, meta, genre)
    fame = await _popularity("artist", list(tagged), False)
    # Pesa ser DE ese genero, que lo haya votado mas de uno y ser conocido.
    best = sorted(tagged, key=lambda a: (
        -tagged[a][1] * min(tagged[a][0], 4) * math.log1p(fame.get(a, 0)), a))
    ids = await _gather([_artist_recordings(a, GENRE_PER_ARTIST, False)
                         for a in best[:GENRE_ARTISTS]]) if best else []
    songs = [s for s in await songs_of([i for part in ids for i in part])
             if listenable(s)]
    if len(songs) < GENRE_FEW:
        # Genero pequeno: valen tambien las etiquetadas una a una.
        loose = {r["recording_mbid"] for r in found
                 if r.get("source") in ("recording", "artist")
                 or (r.get("tag_count") or 0) >= 2}
        extra = [song_from_metadata(i, meta.get(i)) for i in sorted(loose)]
        songs += [s for s in extra if s and listenable(s)]
    return mix_by_artist(songs)


def _data_dir() -> Path:
    from .cloud.tokens import default_data_dir
    return Path(default_data_dir()) / "made"


def _genre_path(genre: str) -> Path:
    digest = hashlib.sha1(_tag(genre).encode("utf-8")).hexdigest()[:20]
    return _data_dir() / "genres" / f"{digest}.json"


def _save_genre(path: Path, genre: str, songs: list[dict]) -> None:
    try:
        _write_json(path, {"v": VERSION, "genre": genre, "at": time.time(),
                           "songs": songs})
        files = sorted(path.parent.glob("*.json"),
                       key=lambda p: p.stat().st_mtime, reverse=True)
        for old in files[GENRE_FILES:]:
            old.unlink(missing_ok=True)
    except OSError as exc:
        log.warning("no se pudo guardar la lista de %s: %s", genre, exc)


_GENRE_TASKS: dict[tuple, asyncio.Task] = {}


async def _load_genre(genre: str, keep_old: bool) -> tuple[list[dict], str, bool]:
    """`(canciones, estado, viejas)`: del disco si vale, si no de la red."""
    path = _genre_path(genre)
    saved = await asyncio.to_thread(_read_json, path, {})
    songs = (saved.get("songs") if saved.get("v") == VERSION else None) or []
    if songs and (keep_old or time.time() - saved.get("at", 0) < GENRE_TTL_S):
        return songs, "ready", False
    try:
        new = await fetch_genre(genre)
    except Offline as exc:
        log.info("lista de %s: %s", genre, exc)
        if songs:
            return songs, "ready", True
        return [], "busy" if isinstance(exc, Busy) else "offline", False
    if new:
        await asyncio.to_thread(_save_genre, path, genre, new)
    songs = new or songs
    return songs, "ready" if songs else "empty", False


async def genre_songs(genre: str, offset: int, limit: int) -> dict:
    """Respuesta de `/api/genre-songs`."""
    # Las paginas siguientes salen de la misma copia aunque venza a mitad: si
    # cambiara, se repetirian canciones.
    keep_old = offset > 0
    key = (id(asyncio.get_running_loop()), _tag(genre), keep_old)
    task = _GENRE_TASKS.get(key)
    if task is None:
        task = asyncio.ensure_future(_load_genre(genre, keep_old))
        _GENRE_TASKS[key] = task
        task.add_done_callback(lambda _: _GENRE_TASKS.pop(key, None))
    # shield: que uno cierre la pantalla no corta a quien tambien espera.
    songs, state, stale = await asyncio.shield(task)
    page = songs[offset:offset + limit]
    remember(page)
    return {"genre": genre, "state": state, "total": len(songs),
            "more": offset + limit < len(songs), "stale": stale, "songs": page}


# ------------------------------------------------------------------ semanal
@dataclass
class Inputs:
    """Lo que las listas saben del usuario. Lo arma `main` en un thread."""

    storage: object
    library: dict
    records: dict
    weights: dict
    dismissed: set
    profiling: bool = False

    def waiting(self) -> bool:
        """True si conviene esperar al perfilador: van pocos y faltan mas."""
        known = sum(1 for key in self.library if key in self.records)
        return self.profiling and known < min(WEEK_KNOWN, len(self.library))

    def unknown(self) -> bool:
        """True si faltan fichas por un fallo y no hay artistas para una lista.

        MusicBrainz responde 503 a menudo. Sin esto, «no pude mirar» pareceria
        «no hay nada» y se daria por bueno.
        """
        found = failed = 0
        for key in self.library:
            record = self.records.get(key) or {}
            if record.get("mbid"):
                found += 1
            elif record.get("status") != "unknown":
                failed += 1
        return failed > 0 and found < NEED_ARTISTS


def pick_artists(pool: list[dict], used: set[str]) -> list[tuple[str, dict]]:
    """`(semilla, candidato)` alternando semillas; los ya vistos, al final."""
    by_seed: "OrderedDict[str, list[dict]]" = OrderedDict()
    for item in pool:
        if item.get("mbid") and item.get("because"):
            by_seed.setdefault(item["because"][0], []).append(item)
    seeds = list(by_seed)[:WEEK_SEEDS]
    for seed in seeds:
        by_seed[seed].sort(key=lambda c: c["mbid"] in used)  # estable
    out: list[tuple[str, dict]] = []
    target = WEEK_SONGS + 10
    depth = max((len(by_seed[s]) for s in seeds), default=0)
    for i in range(depth):
        for seed in seeds:
            if i < len(by_seed[seed]) and len(out) < target:
                out.append((seed, by_seed[seed][i]))
    return out


def _is_mine(song: dict, library: dict) -> bool:
    """True si en la cancion participa alguien que el usuario ya tiene."""
    return any(fold(part) in library for part in split_artists(song["artist"]))


async def build_week(data: Inputs, book: MadeBook, key: str) -> dict | None:
    """La semana `key`, o None si no hay con que llenarla."""
    from .recommend import candidates
    # Segundos de calculo con bibliotecas grandes: fuera del bucle, que es el
    # que sirve el audio. Las entradas nadie las cambia (main da copias).
    pool = await asyncio.to_thread(candidates, data.library, data.records,
                                   data.weights, data.dismissed, WEEK_POOL)
    used_songs = {i for w in book.weeks.values() for i in w["ids"]}
    used_artists = {a for w in book.weeks.values() for a in w.get("artists", [])}
    picked = pick_artists(pool, used_artists)
    if not picked:
        return None

    async def options(mbid: str) -> list[str]:
        rows = [i for i in await _artist_recordings(mbid, 10, True)
                if i not in used_songs]
        random.Random(f"{key}:{mbid}").shuffle(rows)
        return rows[:3]

    results = await asyncio.gather(*(options(c["mbid"]) for _, c in picked),
                                   return_exceptions=True)
    errors = [r for r in results if isinstance(r, BaseException)]
    if errors:
        # Una semana se guarda una vez: mejor esperar que dejarla a medias.
        raise errors[0]
    songs = {s["source_id"]: s for s in await songs_of(
        [i for part in results for i in part], background=True)}
    groups: "OrderedDict[str, list[dict]]" = OrderedDict()
    seen: set[tuple[str, str]] = set()
    count = 0
    for (seed, _), ids in zip(picked, results):
        song = next((songs[i] for i in ids if i in songs
                     and listenable(songs[i]) and _song_key(songs[i]) not in seen
                     and not _is_mine(songs[i], data.library)),
                    None)
        if song and count < WEEK_SONGS:
            seen.add(_song_key(song))
            groups.setdefault(seed, []).append(song)
            count += 1
    if count < WEEK_MIN:
        return None
    flat = [s for rows in groups.values() for s in rows]
    return {"at": time.time(), "ids": [s["source_id"] for s in flat],
            "artists": sorted({s["extra"]["artist_mbid"] for s in flat
                               if s["extra"]["artist_mbid"]}),
            "groups": [{"because": seed, "songs": rows}
                       for seed, rows in groups.items()]}


# ---------------------------------------------------------------- novedades
async def _mb(path: str, params: dict) -> dict:
    """MusicBrainz con el turno compartido. Responde 503 a menudo: se insiste."""
    import httpx
    for attempt in range(MB_TRIES):
        try:
            return await asyncio.to_thread(
                shared_musicbrainz()._get, path, params)
        except httpx.HTTPStatusError as exc:
            if exc.response.status_code == 404:
                return {}
            if exc.response.status_code not in (429, 503) or attempt == MB_TRIES - 1:
                raise Busy(str(exc)) from exc
            await asyncio.sleep(MB_RETRY_S)
        except httpx.HTTPError as exc:
            raise Offline(str(exc)) from exc
        except ValueError as exc:
            raise Busy(str(exc)) from exc
    return {}


OLD_MUSIC = {"Compilation", "Live", "DJ-mix", "Interview", "Audiobook"}
_TYPES = {"Single": "single", "EP": "ep", "Album": "album"}


def releases_from(payload: dict, wanted: set[str], since: date,
                  until: date) -> list[dict]:
    out = []
    for group in payload.get("release-groups") or []:
        kind = _TYPES.get(group.get("primary-type"))
        # Recopilatorios y directos no son musica nueva.
        if not kind or OLD_MUSIC & set(group.get("secondary-types") or ()):
            continue
        try:
            day = date.fromisoformat(group.get("first-release-date") or "")
        except ValueError:
            continue  # solo ano o mes: no se sabe si es de estos dias
        credit = [c for c in group.get("artist-credit") or []
                  if isinstance(c, dict)]
        ids = {(c.get("artist") or {}).get("id") for c in credit}
        title, mbid = _text(group.get("title")), group.get("id")
        if (not since <= day <= until or not ids & wanted or not title
                or not isinstance(mbid, str) or not MBID_RE.match(mbid)):
            continue
        name = "".join(f"{c.get('name') or ''}{c.get('joinphrase') or ''}"
                       for c in credit)
        out.append({"id": mbid, "title": title, "artist": _text(name),
                    "type": kind, "date": day.isoformat(), "tracks": None,
                    "artwork_url": f"{CAA}/release-group/{mbid}/front-250"})
    return out


_APPLE_KIND = re.compile(r"\s+-\s+(Single|EP)$")
_APPLE_LINK = re.compile(
    r"^https?://(?:music|itunes)\.apple\.com/.*?/artist/(?:[^/]*/)?(?:id)?(\d+)")


def releases_from_itunes(rows: list[dict], since: date, until: date) -> list[dict]:
    out = []
    for raw in rows:
        title, artist = _text(raw.get("collectionName")), _text(raw.get("artistName"))
        try:
            day = date.fromisoformat((raw.get("releaseDate") or "")[:10])
        except ValueError:
            continue
        if (raw.get("wrapperType") != "collection" or not raw.get("collectionId")
                or raw.get("collectionType") == "Compilation"
                or not title or not artist or not since <= day <= until):
            continue
        kind = _APPLE_KIND.search(title)
        out.append({"id": str(raw["collectionId"]),
                    "title": _APPLE_KIND.sub("", title), "artist": artist,
                    "type": kind.group(1).lower() if kind else "album",
                    "date": day.isoformat(), "tracks": raw.get("trackCount"),
                    "artwork_url": (raw.get("artworkUrl100") or "").replace(
                        "100x100", "300x300") or None})
    return out


def merge_releases(*parts: list[dict]) -> list[dict]:
    """Une por titulo y artista en comun; ante lo mismo gana la primera lista."""
    out: list[dict] = []
    seen: dict[str, list[set[str]]] = {}
    for row in (r for part in parts for r in part):
        artists = {fold(a) for a in split_artists(row["artist"])}
        same = seen.setdefault(fold(row["title"]), [])
        if any(artists & other for other in same):
            continue
        same.append(artists)
        out.append(row)
    out.sort(key=lambda r: r["title"])
    out.sort(key=lambda r: r["date"], reverse=True)
    return out[:NEWS_MAX]


def _itunes():
    from .sources import BY_NAME
    return BY_NAME["itunes"].client


async def _itunes_lookup(params: dict) -> list[dict]:
    try:
        r = await _itunes().get("https://itunes.apple.com/lookup", params=params)
        r.raise_for_status()
        rows = r.json().get("results")
    except Exception as exc:
        raise Busy(f"iTunes: {exc}") from exc
    return [row for row in rows or [] if isinstance(row, dict)]


async def apple_id(mbid: str) -> str:
    """Id de iTunes del artista segun sus enlaces de MusicBrainz, o ""."""
    payload = await _mb(f"artist/{mbid}", {"inc": "url-rels"})
    for rel in payload.get("relations") or []:
        found = _APPLE_LINK.match((rel.get("url") or {}).get("resource") or "")
        if found:
            return found.group(1)
    return ""


def news_artists(data: Inputs) -> list[str]:
    """Artistas de la biblioteca con ficha, los mas escuchados primero."""
    ranked = sorted(data.library, key=lambda k: (-data.weights.get(k, 0.0), k))
    ids = [r["mbid"] for r in (data.records.get(k) for k in ranked)
           if isinstance(r, dict) and MBID_RE.match(str(r.get("mbid") or ""))]
    return list(dict.fromkeys(ids))[:NEWS_ARTISTS]


async def news_from_itunes(apple: list[str], today: date) -> list[dict]:
    since = today - timedelta(days=NEWS_DAYS)
    out = []
    for i in range(0, len(apple), APPLE_BATCH):
        out += releases_from_itunes(await _itunes_lookup({
            "id": ",".join(apple[i:i + APPLE_BATCH]), "entity": "album",
            "limit": APPLE_ALBUMS, "sort": "recent"}), since, today)
    return out


async def news_from_musicbrainz(ids: list[str], today: date) -> list[dict]:
    since = today - timedelta(days=NEWS_DAYS)
    found: dict[str, dict] = {}
    for i in range(0, len(ids), NEWS_BATCH):
        part = ids[i:i + NEWS_BATCH]
        payload = await _mb("release-group", {"limit": 100, "query": (
            f"arid:({' OR '.join(part)}) AND "
            f"firstreleasedate:[{since} TO {today}]")})
        for row in releases_from(payload, set(part), since, today):
            found[row["id"]] = row
    return list(found.values())


async def release_songs(mbid: str) -> list[dict]:
    """Canciones de un lanzamiento, de su edicion con mas temas."""
    if mbid.isdigit():
        rows = await _itunes_lookup({"id": mbid, "entity": "song", "limit": 200})
        return [s for s in map(song_from_itunes, rows) if s]
    payload = await _mb("release", {
        "release-group": mbid, "inc": "recordings+artist-credits", "limit": 10})
    best: list[dict] = []
    for release in payload.get("releases") or []:
        songs = []
        for medium in release.get("media") or []:
            for item in medium.get("tracks") or []:
                recording = item.get("recording") or {}
                credit = [c for c in recording.get("artist-credit")
                          or release.get("artist-credit") or []
                          if isinstance(c, dict)]
                title = _text(recording.get("title") or item.get("title"))
                if not title or not credit or not recording.get("id"):
                    continue
                songs.append(make_song(
                    recording["id"], title,
                    _text("".join(f"{c.get('name') or ''}{c.get('joinphrase') or ''}"
                                  for c in credit)),
                    album=_text(release.get("title")),
                    ms=recording.get("length") or item.get("length"),
                    artwork=f"{CAA}/release-group/{mbid}/front-250",
                    year=str(release.get("date") or "")[:4] or None,
                    artist_mbid=(credit[0].get("artist") or {}).get("id")))
        if len(songs) > len(best):
            best = songs
    return best


# -------------------------------------------------------------- trabajador
class Maker:
    """Prepara las listas de fondo, una tarea por lista a la vez."""

    def __init__(self) -> None:
        self.tasks: dict[tuple, asyncio.Task] = {}
        #: Ultimo fallo: `{clave: (cuando, "offline" | "busy" | "empty")}`.
        self.failed: dict[tuple, tuple[float, str]] = {}
        self.news: dict | None = None
        self.releases: "OrderedDict[str, list[dict]]" = OrderedDict()

    # -- tareas
    def running(self, key: tuple) -> bool:
        task = self.tasks.get(key)
        return (task is not None and not task.done()
                and task.get_loop() is asyncio.get_running_loop())

    def start(self, key: tuple, job: Callable) -> bool:
        """True si la tarea esta en marcha (ya lo estaba o arranca)."""
        if self.running(key):
            return True
        last = self.failed.get(key)
        if last and time.monotonic() - last[0] < COOLDOWN_S:
            return False

        async def run() -> None:
            try:
                ok = await job()
                if ok:
                    self.failed.pop(key, None)
                else:
                    self.failed[key] = (time.monotonic(), "empty")
            except Offline as exc:
                log.info("lista %s: %s", key[0], exc)
                self.failed[key] = (time.monotonic(),
                                    "busy" if isinstance(exc, Busy) else "offline")
            except Exception:
                log.exception("lista %s", key[0])
                self.failed[key] = (time.monotonic(), "offline")

        self.tasks[key] = asyncio.get_running_loop().create_task(run())
        return True

    def why(self, key: tuple) -> str:
        return self.failed.get(key, (0, "empty"))[1]

    # -- semanal
    async def weekly(self, data: Inputs, which: str = "current") -> dict:
        start = monday(_today())
        key = (start if which == "current" else start - timedelta(days=7)).isoformat()
        book = await asyncio.to_thread(data.storage.load_made)
        have = len(data.library)
        out = {"week": key, "next": (start + timedelta(days=7)).isoformat(),
               "have": have, "need": NEED_ARTISTS, "count": 0, "groups": [],
               "previous": bool((book.weeks.get(
                   (start - timedelta(days=7)).isoformat()) or {}).get("groups"))}
        week = book.weeks.get(key)
        if week and week.get("groups"):
            for group in week["groups"]:
                remember(group["songs"])
            return {**out, "state": "ready", "count": len(week["ids"]),
                    "groups": week["groups"]}
        if which != "current":
            return {**out, "state": "empty"}
        if have < NEED_ARTISTS:
            return {**out, "state": "few"}
        job_key = ("weekly", id(data.storage), key)

        async def job() -> bool:
            if data.unknown():
                raise Busy("faltan fichas de artistas")
            made = await build_week(data, book, key)
            if made is None:
                return False
            await asyncio.to_thread(data.storage.save_made_week, key, made)
            return True

        # Con el perfil recien empezado saldria una semana con pocos artistas.
        if data.waiting() or self.start(job_key, job):
            return {**out, "state": "building"}
        return {**out, "state": self.why(job_key)}

    # -- novedades
    @staticmethod
    def _news_path() -> Path:
        return _data_dir() / "news.json"

    async def news_now(self, data: Inputs) -> dict:
        owner = hashlib.sha1(
            f"{type(data.storage).__name__}|{data.storage.describe()}"
            .encode("utf-8")).hexdigest()[:16]
        if self.news is None:
            raw = await asyncio.to_thread(_read_json, self._news_path(), {})
            self.news = raw if isinstance(raw, dict) else {}
        saved = self.news if self.news.get("owner") == owner else {}
        today = _today()
        since = (today - timedelta(days=NEWS_DAYS)).isoformat()
        rows = [r for r in saved.get("releases") or [] if r["date"] >= since]
        at = saved.get("checked_at")
        out = {"checked_at": at, "releases": rows}
        key = ("news", owner)
        busy = False
        age = -1 if at is None else time.time() - at
        if age >= NEWS_AGAIN_S and not (
                set(news_artists(data)) <= set(saved.get("artists") or ())):
            age = -1
        if not 0 <= age < NEWS_TTL_S:
            if not data.library:
                return {**out, "state": "empty"}

            async def job() -> bool:
                await self._find_news(data, owner, today)
                return True
            busy = data.waiting() and at is None or self.start(key, job)
        if at is not None:
            return {**out, "state": "ready"}
        return {**out, "state": "building" if busy else self.why(key)}

    async def _find_news(self, data: Inputs, owner: str, today: date) -> None:
        ids = news_artists(data)
        if not ids and data.unknown():
            raise Busy("faltan fichas de artistas")
        saved = self.news if (self.news or {}).get("owner") == owner else {}
        old = {r["id"]: r.get("tracks") for r in saved.get("releases") or []}
        links_path = _data_dir() / "apple-ids.json"
        links = await asyncio.to_thread(_read_json, links_path, {})
        links = links if isinstance(links, dict) else {}

        async def publish(*parts: list[dict]) -> list[dict]:
            rows = merge_releases(*parts)
            for row in rows:
                row["tracks"] = row["tracks"] or old.get(row["id"])
            self.news = {"owner": owner, "checked_at": time.time(),
                         "artists": [i for i in ids if i in links],
                         "releases": rows}
            await asyncio.to_thread(_write_json, self._news_path(), self.news)
            return rows

        async def from_itunes() -> list[dict] | None:
            """None: no se pudo mirar o aun no hay enlaces."""
            apple = [links[i] for i in ids if links.get(i)]
            try:
                return await news_from_itunes(apple, today) if apple else None
            except Offline as exc:
                log.info("novedades sin iTunes: %s", exc)
                return None

        fresh = await from_itunes()
        try:
            base = await news_from_musicbrainz(ids, today)
        except Offline:
            if fresh is None:
                raise  # nadie contesto: se conserva lo que habia
            base = []
        # Primera vez con un artista: su enlace, uno por segundo y para siempre.
        missing = [i for i in ids if i not in links]
        rows: list[dict] = []
        # Con enlaces por mirar, «nada nuevo» aun no se puede decir.
        if fresh or base or not missing:
            rows = await publish(fresh or [], base)
        for i, mbid in enumerate(missing):
            try:
                links[mbid] = await apple_id(mbid)
            except Offline:
                break
            if i % 20 == 19:
                await asyncio.to_thread(_write_json, links_path, links)
        if missing:
            await asyncio.to_thread(_write_json, links_path, links)
            rows = await publish(await from_itunes() or [], base)
        for row in rows[:NEWS_COUNTED]:
            if row["tracks"] is None:
                try:
                    row["tracks"] = len(await self.release(row["id"])) or None
                except Offline:
                    break
        await asyncio.to_thread(_write_json, self._news_path(), self.news)

    async def release(self, mbid: str) -> list[dict]:
        songs = self.releases.get(mbid)
        if songs is None:
            songs = await release_songs(mbid)
            if songs:
                self.releases[mbid] = songs
                while len(self.releases) > 80:
                    self.releases.popitem(last=False)
        remember(songs)
        return songs


MAKER = Maker()


async def overview(data: Inputs) -> dict:
    """Respuesta de `/api/made`: lo que hay, y pone a hacer lo que falta."""
    week, news = await asyncio.gather(MAKER.weekly(data), MAKER.news_now(data))
    songs = [g["songs"][0] for g in week["groups"]]
    rows = news["releases"]
    return {
        "weekly": {k: week[k] for k in ("state", "week", "next", "count",
                                        "have", "need", "previous")}
        | {"covers": [s["artwork_url"] for s in songs if s["artwork_url"]][:4]},
        "news": {"state": news["state"], "checked_at": news["checked_at"],
                 "count": len(rows), "latest": rows[0]["date"] if rows else None,
                 "covers": [r["artwork_url"] for r in rows][:4]}}


# ------------------------------------------------------- una cancion suelta
async def song(mbid: str) -> dict | None:
    """Datos de una cancion: los de la lista o, si no estan, de la red."""
    hit = _SONGS.get(mbid)
    if hit is None:
        found = ([s for s in map(song_from_itunes, await _itunes_lookup(
                    {"id": mbid})) if s] if mbid.isdigit()
                 else await songs_of([mbid]))
        remember(found)
        hit = found[0] if found else None
    return hit


def raw_of(item: dict) -> dict:
    """La cancion con la forma de iTunes que entiende el emparejador."""
    return {"trackId": item["source_id"], "kind": "song",
            "trackName": item["title"], "artistName": item["artist"],
            "collectionName": item["album"] or "",
            "trackTimeMillis": (item["duration_s"] or 0) * 1000,
            "artworkUrl100": re.sub(r"-250(?=(?:\.jpg)?$)", "-500",
                                    item["artwork_url"] or ""),
            "releaseDate": item["year"] or ""}


#: `{mbid: (cuando, enlace | None)}`: el avance de iTunes de cada cancion.
_PREVIEWS: "OrderedDict[str, tuple[float, str | None]]" = OrderedDict()
PREVIEW_TTL_S = 3600.0


async def preview_url(item: dict, search) -> str | None:
    """Avance de 30 s en iTunes de esa misma cancion (`search`: su buscador)."""
    from .importing import score
    mbid = item["source_id"]
    hit = _PREVIEWS.get(mbid)
    if hit and time.monotonic() - hit[0] < PREVIEW_TTL_S:
        return hit[1]
    try:
        rows = await search(f"{item['artist']} {item['title']}", limit=15)
    except Exception as exc:
        raise Busy(f"iTunes: {exc}") from exc
    url = None
    for row in rows:
        state, _ = score(item["title"], item["artist"], None, {
            "title": row.get("trackName") or "",
            "artist": row.get("artistName") or ""})
        same = _song_key(item) == _song_key({
            "title": row.get("trackName") or "", "artist": row.get("artistName") or ""})
        if (state == "ok" or same) and row.get("previewUrl"):
            url = row["previewUrl"]
            break
    _PREVIEWS[mbid] = (time.monotonic(), url)
    while len(_PREVIEWS) > 1000:
        _PREVIEWS.popitem(last=False)
    return url
