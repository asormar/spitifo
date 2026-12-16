"""Muestras de 30 s para un genero de Descubrir.

El mapa de Descubrir tiene miles de generos, pero iTunes solo conoce algunos
como lista de exitos. El orden para conseguir previews es:

1. Si el genero es uno de iTunes, la lista de exitos del genero
   (`/<pais>/rss/topsongs/limit=50/genre=<id>/json`), que ya trae el enlace de
   audio de 30 s y la caratula.
2. Si es un genero de nicho, los artistas de esa etiqueta en MusicBrainz y
   canciones de esos artistas en iTunes (buscando por artista exacto).
3. Si todo lo anterior falla, la busqueda por texto de siempre, descartando
   las canciones que solo nombran el genero y cuyo genero de iTunes no coincide.

Todo queda en una cache en memoria por genero (media hora, como el resto de
iTunes) y cada etapa tiene un tiempo de espera corto: un fallo de red devuelve
la lista vacia, nunca rompe Descubrir.
"""
from __future__ import annotations

import asyncio
import logging
import re
import threading
import time
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor

from .artistinfo import fold, shared_musicbrainz
from .models import Track
from .sources import BY_NAME

log = logging.getLogger(__name__)

#: Pais de la tienda de iTunes. La fuente itunes no fija otro (EE. UU.).
CHART_COUNTRY = "us"
#: Entradas que pide la lista de exitos (el maximo del feed de iTunes).
CHART_FEED_LIMIT = 50
#: Canciones que se piden por artista en la rama de MusicBrainz.
ARTIST_SONGS_LIMIT = 10
#: Artistas (3-5) que se sacan de MusicBrainz para un genero de nicho.
MUSICBRAINZ_ARTISTS = 5

#: Tiempos de espera cortos: una muestra de Descubrir no puede colgar la UI.
CHART_TIMEOUT_S = 4.0
MB_TIMEOUT_S = 6.0
ARTIST_TIMEOUT_S = 4.0
SEARCH_TIMEOUT_S = 5.0

#: Tope de resultados que se guardan por genero (el endpoint pide hasta 50).
FETCH_LIMIT = 50

#: Cache en memoria por genero: {clave: (timestamp, {source, results})}.
_CACHE_TTL_S = 1800.0
_CACHE_MAX = 64
_CACHE: "OrderedDict[str, tuple[float, dict]]" = OrderedDict()
_CACHE_LOCK = threading.Lock()


def clear_cache() -> None:
    """Descarta la cache de muestras (fixture de tests entre casos)."""
    with _CACHE_LOCK:
        _CACHE.clear()


# ------------------------------------------------------------------ generos
#: Nombre normalizado -> id de genero de iTunes Music (tienda de EE. UU.).
#: Los ids salen del arbol de generos de iTunes
#: (`/WebObjects/MZStoreServices.woa/ws/genres?id=34`).
GENRE_IDS: dict[str, int] = {
    # Generos principales (los que pide el producto y sus alias habituales).
    "pop": 14,
    "rock": 21,
    "hip hop": 18,
    "hip hop rap": 18,
    "rap": 18,
    "dance": 17,
    "electronic": 7,
    "electronica": 7,
    "edm": 7,
    "r and b": 15,
    "r and b soul": 15,
    "rnb": 15,
    "rhythm and blues": 15,
    "soul": 15,
    "alternative": 20,
    "alternative rock": 20,
    "country": 6,
    "jazz": 11,
    "latin": 12,
    "reggaeton": 1119,
    "urbano latino": 1119,
    "latin urban": 1119,
    "pop latino": 1117,
    "rock y alternativo": 1121,
    "rock en espanol": 1121,
    "reggae": 24,
    "blues": 2,
    "classical": 5,
    "metal": 1153,
    "heavy metal": 1153,
    "hard rock": 1152,
    "punk": 1006,
    "pop punk": 100019,
    "indie pop": 100020,
    "indie rock": 1004,
    "indie": 20,
    "k pop": 51,
    "kpop": 51,
    "j pop": 27,
    "jpop": 27,
    "soundtrack": 16,
    "folk": 1289,
    "singer songwriter": 10,
    "contemporary folk": 1063,
    "traditional folk": 1067,
    "folk rock": 1065,
    "holiday": 8,
    "world": 19,
    "vocal": 23,
    "easy listening": 25,
    "new age": 13,
    "anime": 29,
    "children s music": 4,
    "christian": 22,
    "inspirational": 100000,
    "instrumental": 53,
    "karaoke": 52,
    "comedy": 3,
    "spoken word": 50000061,
    "fitness workout": 50,
    "african": 1203,
    "arabic": 1197,
    "brazilian": 1122,
    "cuban": 100024,
    "french pop": 50000064,
    "indian": 1262,
    "russian": 1299,
    "turkish": 1300,
    "house": 1048,
    "techno": 1050,
    "trance": 1051,
    "ambient": 1056,
    "downtempo": 1057,
    "dubstep": 100014,
}

_ROCK_KIN = re.compile(
    r"\b(?:rock|alternative|metal|punk|grunge|indie|emo|ska|hardcore)\b")


def _genre_key(name: str) -> str:
    """Clave de genero: plegada, sin acentos ni puntuacion, con `&` = `and`."""
    if not isinstance(name, str):
        return ""
    text = fold(name).replace("&", " and ")
    text = re.sub(r"[\W_]+", " ", text)
    return " ".join(text.split())


def genre_chart_id(name: str) -> int | None:
    """Id de genero de iTunes para `name` (o None si no es de iTunes)."""
    return GENRE_IDS.get(_genre_key(name))


def _genre_matches(got: object, want: str) -> bool:
    """True si el genero de iTunes de una cancion coincide con el pedido."""
    got_key = _genre_key(got if isinstance(got, str) else "")
    want_key = _genre_key(want)
    if not got_key or not want_key:
        return False
    if (got_key == want_key or want_key in got_key
            or got_key in want_key):
        return True
    got_id = GENRE_IDS.get(got_key)
    if got_id is not None and got_id == GENRE_IDS.get(want_key):
        return True
    return want_key == "rock" and bool(_ROCK_KIN.search(got_key))


def _title_repeats_genre(title: object, genre: str) -> bool:
    """True si el titulo normalizado es el genero o lo contiene como palabra."""
    title_key = _genre_key(title if isinstance(title, str) else "")
    genre_key = _genre_key(genre)
    if not title_key or not genre_key:
        return False
    if title_key == genre_key:
        return True
    return bool(re.search(rf"(?<!\w){re.escape(genre_key)}(?!\w)", title_key))


def _drops_genre_title(title: object, itunes_genre: object,
                       genre: str) -> bool:
    return _title_repeats_genre(title, genre) and not _genre_matches(
        itunes_genre, genre)


# ------------------------------------------------------------------- tracks
def _track_from_raw(raw: dict) -> Track:
    """Misma forma que `ITunesSource.search` (con `extra.genre`)."""
    return Track(
        source="itunes",
        source_id=str(raw.get("trackId") or raw.get("trackName") or ""),
        title=raw.get("trackName") or "",
        artist=raw.get("artistName") or "",
        album=raw.get("collectionName"),
        duration_s=(raw.get("trackTimeMillis") or 0) // 1000 or None,
        artwork_url=(raw.get("artworkUrl100") or "").replace(
            "100x100", "300x300") or None,
        preview_url=raw.get("previewUrl"),
        year=(raw.get("releaseDate") or "")[:4] or None,
        extra={
            "genre": raw.get("primaryGenreName"),
            "item_url": raw.get("trackViewUrl"),
        },
    )


def _label(obj: object) -> str:
    if isinstance(obj, dict):
        value = obj.get("label")
        if isinstance(value, str):
            return value.strip()
    return ""


def _rss_preview_url(link: object) -> str:
    items = link if isinstance(link, list) else [link]
    for item in items:
        if not isinstance(item, dict):
            continue
        attrs = item.get("attributes")
        if not isinstance(attrs, dict):
            continue
        if attrs.get("rel") == "enclosure" and attrs.get("type", "").startswith(
                "audio/"):
            href = attrs.get("href")
            if isinstance(href, str) and href:
                return href
        if attrs.get("im:assetType") == "preview":
            href = attrs.get("href")
            if isinstance(href, str) and href:
                return href
    return ""


def _rss_artwork(entry: dict) -> str:
    images = entry.get("im:image")
    if isinstance(images, dict):
        images = [images]
    if not isinstance(images, list):
        return ""
    best, best_h = "", -1
    for item in images:
        if not isinstance(item, dict):
            continue
        url = _label(item)
        attrs = item.get("attributes")
        height = -1
        if isinstance(attrs, dict):
            try:
                height = int(attrs.get("height", -1))
            except (TypeError, ValueError):
                height = -1
        if url and height >= best_h:
            best, best_h = url, height
    return best


def _rss_category(entry: dict) -> str:
    categories = entry.get("category")
    if isinstance(categories, list):
        for item in categories:
            if isinstance(item, dict):
                attrs = item.get("attributes")
                if isinstance(attrs, dict):
                    term = attrs.get("term")
                    if isinstance(term, str) and term.strip():
                        return term.strip()
        return ""
    if isinstance(categories, dict):
        attrs = categories.get("attributes")
        if isinstance(attrs, dict):
            term = attrs.get("term")
            if isinstance(term, str) and term.strip():
                return term.strip()
    return ""


def _rss_alternate_url(entry: dict) -> str:
    link = entry.get("link")
    items = link if isinstance(link, list) else [link]
    for item in items:
        if not isinstance(item, dict):
            continue
        attrs = item.get("attributes")
        if isinstance(attrs, dict) and attrs.get("rel") == "alternate":
            href = attrs.get("href")
            if isinstance(href, str) and href:
                return href
    ident = entry.get("id")
    return _label(ident)


def _rss_entry_to_raw(entry: object) -> dict | None:
    if not isinstance(entry, dict):
        return None
    title = _label(entry.get("im:name"))
    artist = _label(entry.get("im:artist"))
    preview = _rss_preview_url(entry.get("link"))
    if not title or not preview:
        return None
    ident = entry.get("id")
    track_id = ""
    if isinstance(ident, dict):
        attrs = ident.get("attributes")
        if isinstance(attrs, dict):
            value = attrs.get("im:id")
            if value:
                track_id = str(value)
    collection = entry.get("im:collection")
    album = ""
    if isinstance(collection, dict):
        album = _label(collection.get("im:name"))
    return {
        "trackId": track_id or preview,
        "trackName": title,
        "artistName": artist,
        "collectionName": album or None,
        "artworkUrl100": _rss_artwork(entry),
        "previewUrl": preview,
        "releaseDate": _label(entry.get("im:releaseDate")),
        "primaryGenreName": _rss_category(entry),
        "trackViewUrl": _rss_alternate_url(entry),
    }


def parse_chart_feed(payload: object) -> list[Track]:
    """Lista de exitos de iTunes (JSON RSS) -> pistas con preview."""
    if not isinstance(payload, dict):
        return []
    feed = payload.get("feed")
    if not isinstance(feed, dict):
        return []
    entries = feed.get("entry")
    if isinstance(entries, dict):
        entries = [entries]
    if not isinstance(entries, list):
        return []
    out: list[Track] = []
    seen: set[str] = set()
    for entry in entries:
        raw = _rss_entry_to_raw(entry)
        if not raw:
            continue
        preview = raw["previewUrl"]
        if preview in seen:
            continue
        seen.add(preview)
        out.append(_track_from_raw(raw))
    return out


# ------------------------------------------------------------------ fuentes
async def _fetch_chart(itunes, genre_id: int) -> list[Track]:
    country = getattr(itunes, "country", None) or CHART_COUNTRY
    url = (f"https://itunes.apple.com/{country}/rss/topsongs/"
           f"limit={CHART_FEED_LIMIT}/genre={genre_id}/json")
    response = await itunes.client.get(url)
    response.raise_for_status()
    return parse_chart_feed(response.json())


#: Ejecutor propio de MusicBrainz: un solo hilo, asi que como mucho una
#: consulta ocupa el throttle compartido (1 pet./s). Las que esperan en la cola
#: miran su plazo antes de tocar la red: si el tiempo de espera vencio, se van.
_MB_POOL = ThreadPoolExecutor(max_workers=1, thread_name_prefix="genre-mb")


def _mb_artists(genre: str, timeout: float | None = None) -> list[str]:
    """Artistas de la etiqueta del genero en MusicBrainz (sin red simulada)."""
    return shared_musicbrainz().artists_by_tag(
        genre, limit=MUSICBRAINZ_ARTISTS, timeout=timeout)


def _mb_artists_until(genre: str, deadline: float) -> list[str]:
    left = deadline - time.monotonic()
    if left <= 0:
        return []
    return _mb_artists(genre, timeout=left)


async def _artist_songs(itunes, artist: str) -> list[Track]:
    response = await itunes.client.get(
        "https://itunes.apple.com/search",
        params={"term": artist, "media": "music", "entity": "song",
                "limit": ARTIST_SONGS_LIMIT})
    response.raise_for_status()
    payload = response.json()
    results = payload.get("results") if isinstance(payload, dict) else None
    if not isinstance(results, list):
        return []
    wanted = fold(artist)
    out: list[Track] = []
    seen: set[str] = set()
    for raw in results:
        if not isinstance(raw, dict) or raw.get("kind") != "song":
            continue
        if fold(raw.get("artistName") or "") != wanted:
            continue
        preview = raw.get("previewUrl")
        if not isinstance(preview, str) or not preview or preview in seen:
            continue
        seen.add(preview)
        out.append(_track_from_raw(raw))
    return out


async def _fetch_musicbrainz_songs(itunes, genre: str) -> list[Track]:
    deadline = time.monotonic() + MB_TIMEOUT_S
    loop = asyncio.get_running_loop()
    artists = await asyncio.wait_for(
        loop.run_in_executor(_MB_POOL, _mb_artists_until, genre, deadline),
        MB_TIMEOUT_S)
    if not isinstance(artists, list):
        return []
    artists = [a for a in artists
               if isinstance(a, str) and a.strip()][:MUSICBRAINZ_ARTISTS]
    if not artists:
        return []

    async def one(artist: str):
        return await asyncio.wait_for(
            _artist_songs(itunes, artist.strip()), ARTIST_TIMEOUT_S)

    tareas = [asyncio.create_task(one(artist)) for artist in artists]
    resultados = await asyncio.gather(*tareas, return_exceptions=True)
    out: list[Track] = []
    seen: set[str] = set()
    for artist, resultado in zip(artists, resultados):
        if isinstance(resultado, BaseException):
            log.warning("genero %s: busqueda de %s fallo: %s",
                        genre, artist, resultado)
            continue
        for track in resultado:
            if track.preview_url in seen:
                continue
            seen.add(track.preview_url)
            out.append(track)
    return out


async def _fetch_text_search(itunes, genre: str) -> list[Track]:
    tracks = await asyncio.wait_for(
        itunes.search(genre, limit=FETCH_LIMIT), SEARCH_TIMEOUT_S)
    out: list[Track] = []
    seen: set[str] = set()
    for track in tracks or []:
        if not isinstance(track, Track):
            continue
        preview = track.preview_url
        if not isinstance(preview, str) or not preview or preview in seen:
            continue
        if _drops_genre_title(track.title, track.extra.get("genre"), genre):
            continue
        seen.add(preview)
        out.append(track)
    return out


# -------------------------------------------------------------------- cache
def _cache_get(key: str) -> dict | None:
    now = time.time()
    with _CACHE_LOCK:
        hit = _CACHE.get(key)
        if hit is None:
            return None
        saved, payload = hit
        if now - saved >= _CACHE_TTL_S:
            _CACHE.pop(key, None)
            return None
        _CACHE.move_to_end(key)
        return payload


def _cache_put(key: str, payload: dict) -> None:
    with _CACHE_LOCK:
        _CACHE[key] = (time.time(), payload)
        _CACHE.move_to_end(key)
        while len(_CACHE) > _CACHE_MAX:
            _CACHE.popitem(last=False)


async def _resolve_genre(itunes, genre: str) -> tuple[str, list[Track]]:
    chart_id = genre_chart_id(genre)
    if chart_id is not None:
        try:
            tracks = await asyncio.wait_for(
                _fetch_chart(itunes, chart_id), CHART_TIMEOUT_S)
        except Exception as exc:
            log.warning("lista de exitos de %s fallo: %s", genre, exc)
            tracks = []
        if tracks:
            return "itunes-chart", tracks
    else:
        try:
            tracks = await _fetch_musicbrainz_songs(itunes, genre)
        except Exception as exc:
            log.warning("artistas de MusicBrainz para %s fallaron: %s",
                        genre, exc)
            tracks = []
        if tracks:
            return "musicbrainz-artists", tracks

    try:
        tracks = await _fetch_text_search(itunes, genre)
    except Exception as exc:
        log.warning("busqueda de texto para %s fallo: %s", genre, exc)
        tracks = []
    if tracks:
        return "itunes-search", tracks
    return "empty", []


async def get_genre_samples(genre: str, limit: int = 25) -> dict:
    """Respuesta de `/api/genre-samples` para un genero."""
    name = " ".join((genre or "").split()) if isinstance(genre, str) else ""
    limit = max(1, min(int(limit), FETCH_LIMIT))
    key = _genre_key(name)
    if not key:
        return {"genre": name, "source": "empty", "count": 0, "results": []}

    cached = _cache_get(key)
    if cached is None:
        source, tracks = await _resolve_genre(BY_NAME["itunes"], name)
        if source == "empty":
            # Un resultado vacio puede ser un fallo pasajero: no se guarda.
            return {"genre": name, "source": "empty", "count": 0,
                    "results": []}
        seen: set[str] = set()
        results: list[dict] = []
        for track in tracks:
            preview = track.preview_url
            if preview in seen:
                continue
            seen.add(preview)
            results.append(track.to_dict())
            if len(results) >= FETCH_LIMIT:
                break
        cached = {"source": source, "results": results}
        if results:
            _cache_put(key, cached)

    results = cached["results"][:limit]
    return {"genre": name, "source": cached["source"], "count": len(results),
            "results": results}
