"""Fuentes de busqueda y descarga. Cada clase es un adaptador a una API.

Reglas:
  search(q, limit) -> list[Track]   # siempre disponible
  resolve(track)   -> Track         # opcional: completa audio_url para descargar
"""
from __future__ import annotations

import asyncio
import copy
import functools
import inspect
import logging
import os
import re
import threading
import time
from collections import OrderedDict
from typing import Any

from . import tls
from .config import USER_AGENT
from .identify import fold
from .models import Track

log = logging.getLogger("spitifo.sources")


def _client() -> httpx.AsyncClient:
    """Cliente de busqueda. httpx se importa aqui, no al arrancar (P-cold-start-5)."""
    import httpx
    return httpx.AsyncClient(timeout=httpx.Timeout(20.0, connect=10.0),
                             follow_redirects=True,
                             headers={"User-Agent": USER_AGENT},
                             limits=httpx.Limits(max_connections=16),
                             **tls.options())


_STOP_Q = {"the", "a", "an", "de", "la", "el", "y", "en", "of"}

# Palabras que delatan que un item de audio NO es musica (podcast, sermon,
# noticia, curso). Archive esta lleno de audio en general: sin esto, buscar
# "Numb Linkin Park" devuelve "HUBS report" y "Chaos in Portland".
NOT_MUSIC = {
    "podcast", "episode", "episodes", "news", "interview", "interviews",
    "sermon", "sermons", "lecture", "lectures", "prayer", "khutbah", "ustadz",
    "sheikh", "imam", "quran", "bible", "study", "class", "course", "lesson",
    "meeting", "minutes", "agenda", "report", "hearing", "testimony", "debate",
    "commentary", "briefing", "press", "conference", "panel", "discussion",
    "narrated", "narration", "story", "stories", "chapter", "audiobook",
    "book", "oracion", "iglesia", "church", "vlog", "trailer", "documentary",
    "documental", "tape", "tapes", "soundcheck", "rehearsal", "soundboard",
    "university", "college", "seminar", "symposium", "memorial", "funeral",
    "wedding", "speech", "eulogy", "homily", "recording", "field", "raw",
    "master", "radio", "radio", "programa", "program", "episode",
}

# palabras vacias: no ayudan a discriminar un resultado musical
FILLER = {
    "the", "a", "an", "and", "or", "but", "de", "la", "el", "los", "las", "un",
    "una", "y", "e", "o", "u", "en", "of", "to", "in", "for", "on", "with",
    "at", "from", "by", "is", "it", "as", "that", "this", "be", "are", "was",
    "were", "has", "have", "my", "me", "i", "you", "we", "they", "no", "not",
    "so", "if", "than", "then", "there", "here", "para", "por", "con", "sin",
    "que", "como", "part", "vol", "volume", "no", "number", "one", "two",
    "three", "version", "versions", "edit", "mix", "remaster", "remastered",
    "radio", "live", "feat", "featuring", "ft", "track", "song", "songs",
    "audio", "music", "musica", "música", "full", "album", "cd", "lp", "ep",
    "hq", "mp3", "flac", "wav", "320", "128", "192", "ape", "dvd", "video",
    "official", "complete", "new", "best", "top", "hit", "hits",
}


def _words(s: str) -> list[str]:
    # Plegado (fold): minusculas y sin tildes, igual que el resto del backend.
    # "ROSALÍA DESPECHÁ" y "rosalia despecha" son las mismas palabras: sin
    # esto, la consulta sin acento no matcheaba el titulo con acento y la
    # grabacion original quedaba con relevancia 0.
    return [w for w in fold(s).split() if len(w) > 1]


def _distinctive(s: str) -> set[str]:
    return {w for w in _words(s) if w not in FILLER and w not in NOT_MUSIC}


def looks_like_music(title: str, artist: str = "") -> bool:
    """Falso si el titulo/artista tiene palabras de audio no musical."""
    return not (set(_words(f"{title} {artist}")) & NOT_MUSIC)


def relevance(query: str, title: str, artist: str = "") -> float:
    """0..1 exigiendo mayoria de palabras distintivas de la consulta.

    Buscar "Numb Linkin Park" (3 palabras) contra un item que solo dice
    "Park" (1 de 3) NO es lo que el usuario queria: se penaliza fuerte.
    """
    qd = _distinctive(query)
    if not qd:
        qd = set(_words(query))
    td = _distinctive(f"{title} {artist}")
    if not qd or not td:
        return 0.0
    hits = len(qd & td)
    coverage = hits / len(qd)
    if len(qd) > 1 and hits < max(2, len(qd) // 2 + 1):
        return coverage * 0.4
    return coverage


# Marcadores de version: palabras/frases que delatan que una pista es OTRA
# grabacion de la cancion (remezcla, cover, karaoke, en vivo, para chicos...)
# y no la original. Se buscan plegados (sin tildes ni mayusculas) en el
# titulo o en el artista, con borde de palabra: "alive" no es "live".
_VERSION_MARKERS = (
    "kidz bop", "karaoke", "remix", "cover", "tribute", "live",
    "sped up", "instrumental", "version", "rmx", "slowed",
    # Las que de verdad encabezan «rosalia despecha» en iTunes: la de
    # hardstyle, las de Tabata (entrenamiento) y las de cuna bebés.
    "hardstyle", "tabata", "cuna", "lullaby", "acoustic", "acustico",
    "en directo",
)
# Alias que se normalizan al marcador canonico (pedir "speed up" es pedir
# la version acelerada, igual que "sped up").
_VERSION_ALIASES = {"speed up": "sped up"}
_MARKER_PATTERNS = tuple(
    # "remix" tambien como prefijo: "Remix3000", "remixed".
    (canon, re.compile(rf"(?<!\w){re.escape(texto)}"
                       + (r"" if texto == "remix" else r"(?!\w)")))
    for texto, canon in (
        [(m, m) for m in _VERSION_MARKERS]
        + [(alias, canon) for alias, canon in _VERSION_ALIASES.items()])
)

# Pesos del orden. El artista escrito y el titulo que casa desempatan;
# una version que la consulta no pidio baja un nivel entero (la
# relevancia va de 0 a 1, mas los bonos), asi que siempre queda detras.
_ARTIST_BOOST = 0.15
_TITLE_BONUS = 0.05
_VERSION_PENALTY = 2.0  # mas que relevancia (<= 1) y bonos juntos: siempre detras


def _markers_in(text: str) -> set[str]:
    """Marcadores de version presentes en `text` (plegado)."""
    f = fold(text)
    if not f:
        return set()
    return {canon for canon, rx in _MARKER_PATTERNS if rx.search(f)}


def artist_matches(query: str, artist: str) -> bool:
    """True si alguna palabra distintiva del artista esta en la consulta.

    Plegado e insensible a mayusculas/acentos: "rosalia" matchea "ROSALÍA".
    """
    qd = _distinctive(query) or set(_words(query))
    return bool(qd & _distinctive(artist))


def is_version_track(query: str, title: str, artist: str = "") -> bool:
    """True si titulo/artista marca una version que la consulta NO pidio.

    Si la consulta ya trae el marcador ("despecha remix"), esa version es
    lo que se buscaba: no hay conflicto y no se penaliza ni se marca.
    """
    marcadores = _markers_in(f"{title} {artist}")
    if not marcadores:
        return False
    pedidos = _markers_in(query)
    sobrantes = marcadores - pedidos
    # «(Karaoke Version)» cuando se pidio el karaoke: la palabra «version»
    # suelta no puede penalizar sola a la pista que la consulta pidio.
    if sobrantes == {"version"} and (marcadores & pedidos):
        return False
    return bool(sobrantes)


def rank_score(query: str, title: str, artist: str = "",
               base: float | None = None) -> float:
    """Puntaje de orden: relevancia base, con dos ajustes.

    - Una version que la consulta no pidio (remix, cover, karaoke, «Piano
      Version»...) baja siempre: la original va antes, se nombre o no al
      artista.
    - El artista escrito sube solo si el TITULO tambien casa con el resto
      de la consulta. Con «rosalia despecha», otras canciones de ROSALÍA
      que no son «Despechá» no adelantan a las que si lo son.
    """
    if base is None:
        base = relevance(query, title, artist)
    score = base
    if is_version_track(query, title, artist):
        score -= _VERSION_PENALTY
    resto = (_distinctive(query) or set(_words(query))) - _distinctive(artist)
    if resto & _distinctive(title):
        # A igual relevancia, casar por el titulo pesa mas que solo por el
        # artista: «Despechá» de otro va antes que «BESO» de ROSALÍA.
        score += _TITLE_BONUS
        if artist_matches(query, artist):
            score += _ARTIST_BOOST
    return score


def apply_search_rank(track: Track, query: str,
                      base: float | None = None) -> None:
    """Deja en `track.extra` la relevancia base y, si es version, el flag.

    `relevance` sigue siendo la cobertura 0..1 de siempre (el puntaje con
    boost es solo para ordenar); `version=True` solo va en las pistas que
    `is_version_track` marca para esta consulta.
    """
    if base is None:
        base = relevance(query, track.title, track.artist)
    track.extra["relevance"] = round(base, 2)
    if is_version_track(query, track.title, track.artist):
        track.extra["version"] = True
    else:
        track.extra.pop("version", None)


def exact_artist_title(query: str, title: str, artist: str = "") -> bool:
    """True si la consulta nombra al artista Y el resto casa con el titulo.

    Plegado (sin acentos ni mayusculas) y en cualquier orden: «despecha
    rosalia» y «rosalia despecha» son la misma busqueda. El artista tiene
    que estar ENTERO en la consulta («ROSALÍA & Rauw Alejandro» no vale
    para «rosalia despecha») y el resto de palabras distintivas tienen que
    estar en el titulo. Una version que la consulta no pidio no es exacta.
    """
    qd = _distinctive(query) or set(_words(query))
    ad = _distinctive(artist)
    if not qd or not ad or not ad <= qd:
        return False
    resto = qd - ad
    if not resto or not resto <= _distinctive(title):
        return False
    return not is_version_track(query, title, artist)


# Palabras de EDICION en un calificador final entre parentesis/corchetes:
# la misma grabacion reeditada («Remastered 2009», «Deluxe») es la misma
# cancion a efectos de repetidos. Ojo: «version» NO entra: «Piano Version»
# es otra grabacion y no se junta con la original.
_EDITION_WORDS = {
    "remaster", "remastered", "deluxe", "edition", "edicion", "reissue",
    "reedicion", "expanded", "anniversary", "aniversario", "bonus",
    "limited", "special", "especial",
}
_TAIL_GROUP_RE = re.compile(r"\s*[(\[][^)\]]*[)\]]\s*$")

#: Tope del rescate de la coincidencia exacta: la busqueda no espera mas por el.
RESCUE_TIMEOUT_S = 2.5

#: Tolerancia de duracion para decir que dos filas son la misma cancion.
DURATION_TOLERANCE_S = 5


def _fold_keep_signs(s: str) -> str:
    """Como `fold`, pero conservando parentesis y corchetes.

    Hace falta para recortar el calificador final ANTES de que el plegado
    convierta la puntuacion en espacios y ya no se sepa donde empezaba.
    """
    import unicodedata
    s = unicodedata.normalize("NFKD", str(s or "").lower())
    s = "".join(c for c in s if not unicodedata.combining(c))
    s = unicodedata.normalize("NFKC", s)
    return " ".join(s.split())


def song_signature(title: str, artist: str = "") -> tuple[str, str]:
    """(titulo, artista) plegados, sin calificadores finales de edicion."""
    t = _fold_keep_signs(title)
    while True:
        m = _TAIL_GROUP_RE.search(t)
        if not m:
            break
        if not (set(re.findall(r"[a-z0-9]+", m.group(0))) & _EDITION_WORDS):
            break
        # Una marca de versión dentro del grupo manda sobre la palabra de
        # edición: «(Instrumental Remastered)» o «(Live / Remastered)» son
        # OTRA grabación, no la misma reeditada, y no se recorta.
        # «version» sola no la es («2015 Remastered Version»), salvo con otra
        # palabra que la califique («Remastered Piano Version»).
        marcas = _markers_in(m.group(0))
        otras = {w for w in re.findall(r"[a-z0-9]+", m.group(0))
                 if not w.isdigit()} - _EDITION_WORDS - {"version"}
        if marcas - {"version"} or (marcas and otras):
            break
        t = t[:m.start()]
    return (fold(t).strip(" -"), " ".join(fold(artist).split()))


def same_song(sig_a: tuple[str, str], sig_b: tuple[str, str],
              dur_a: int | None, dur_b: int | None) -> bool:
    """Misma firma y duracion parecida (<=5 s, ambas conocidas).

    Sin duracion conocida no se juntan dos filas: en Archive las pistas
    de un concierto comparten titulo/artista hasta resolver, y juntarlas
    borraria temas distintos.
    """
    return (sig_a == sig_b and dur_a is not None and dur_b is not None
            and abs(dur_a - dur_b) <= DURATION_TOLERANCE_S)


def dedupe_tracks(tracks: list[Track], *,
                  same_source_only: bool = True) -> list[Track]:
    """Una fila por cancion, conservando la primera (la mejor ordenada).

    Los directos, remixes y versiones distintas no se juntan porque su
    titulo lleva otro calificador («(Live)», «(Remix)»). Por defecto solo
    se juntan filas de la misma fuente: en «Todas las fuentes» la misma
    cancion en Archive y en YouTube son alternativas legitimas.
    """
    out: list[Track] = []
    vistos: dict[tuple, list[Track]] = {}
    for t in tracks:
        sig = song_signature(t.title, t.artist)
        clave = ((t.source,) if same_source_only else ()) + sig
        reps = vistos.setdefault(clave, [])
        if any(same_song(sig, sig, r.duration_s, t.duration_s) for r in reps):
            continue
        reps.append(t)
        out.append(t)
    return out


def _loose(q: str) -> str | None:
    """Query de respaldo: usa las palabras MAS largas (titulo/artista) con OR.

    archive exige AND entre palabras, asi que "linkin park numb" solo matchea
    items que digan las TRES palabras. Con OR sobre las dos palabras mas
    largas aparecen los items que digan "numb" y "linkin park".
    """
    words = [w.strip(" -_") for w in q.split() if w.strip()]
    words = [w for w in words if w.lower() not in _STOP_Q and len(w) > 1]
    if not words:
        return None
    # la palabra mas larga suele ser el titulo de la cancion
    words = sorted(words, key=len, reverse=True)[:3]
    joined = " OR ".join(f'"{w}"' for w in words)
    return f"({joined}) AND mediatype:(audio)"


class Source:
    name = "base"
    # requiere credencial para funcionar (se chequea en /api/health)
    needs_key: str | None = None

    def __init__(self) -> None:
        self._client: httpx.AsyncClient | None = None

    @property
    def client(self) -> httpx.AsyncClient:
        if self._client is None:
            self._client = _client()
        return self._client

    async def aclose(self) -> None:
        if self._client is not None:
            await self._client.aclose()
            self._client = None

    def available(self) -> bool:
        if self.needs_key and not os.getenv(self.needs_key):
            return False
        return True

    async def search(self, q: str, limit: int = 20) -> list[Track]:
        raise NotImplementedError

    async def resolve(self, track: Track, query: str | None = None) -> Track:
        return track


# --------------------------------------------------------------------------
# Cache de resultados de iTunes: acotada (128), TTL de media hora (lo que dura
# una sesion de escucha, igual que _TRACK_RAW_CACHE), desalojo del mas viejo
# primero. `album_detail` y `album_match` repiten la MISMA lookup: en un
# telefono eso son dos peticiones de red (y bateria) por cada visita al disco.
# Los resultados se devuelven copiados para que ningun llamador pueda mutar lo
# que quedo guardado. Los errores nunca entran: el `raise_for_status` salta
# antes de guardar.
# --------------------------------------------------------------------------
ITUNES_CACHE_TTL_S = 1800.0
ITUNES_CACHE_MAX = 128

_ITUNES_CACHE: "OrderedDict[tuple, tuple[float, Any]]" = OrderedDict()
_ITUNES_CACHE_LOCK = threading.Lock()
_CACHE_MISS = object()


def clear_itunes_cache() -> None:
    """Descarta todo lo cacheado (fixture de tests entre casos)."""
    with _ITUNES_CACHE_LOCK:
        _ITUNES_CACHE.clear()


def _freeze(valor):
    """Clave hashable para un argumento (str/int, o su repr si no lo es)."""
    try:
        hash(valor)
        return valor
    except TypeError:
        return repr(valor)


def _cache_get(clave: tuple):
    ahora = time.time()
    with _ITUNES_CACHE_LOCK:
        entrada = _ITUNES_CACHE.get(clave)
        if entrada is None:
            return _CACHE_MISS
        guardado, valor = entrada
        if ahora - guardado >= ITUNES_CACHE_TTL_S:
            _ITUNES_CACHE.pop(clave, None)
            return _CACHE_MISS
        return valor


def _cache_put(clave: tuple, valor) -> None:
    ahora = time.time()
    with _ITUNES_CACHE_LOCK:
        _ITUNES_CACHE[clave] = (ahora, copy.deepcopy(valor))
        _ITUNES_CACHE.move_to_end(clave)
        # Primero vencidos, luego recorte por tope (el mas viejo primero).
        for k, (guardado, _) in list(_ITUNES_CACHE.items()):
            if ahora - guardado >= ITUNES_CACHE_TTL_S:
                _ITUNES_CACHE.pop(k, None)
        while len(_ITUNES_CACHE) > ITUNES_CACHE_MAX:
            _ITUNES_CACHE.popitem(last=False)


def _vacio(valor) -> bool:
    """Un resultado vacio (o de error) no se guarda."""
    if not valor:
        return True
    return isinstance(valor, tuple) and all(not x for x in valor)


def _cached(fn):
    """Decorador: clave = nombre del metodo + argumentos (sin `self`)."""
    nombre = fn.__name__
    firma = inspect.signature(fn)

    @functools.wraps(fn)
    async def wrapper(self, *args, **kwargs):
        ligada = firma.bind(self, *args, **kwargs)
        ligada.apply_defaults()
        clave = (nombre, tuple((k, _freeze(v)) for k, v in ligada.arguments.items()
                               if k != "self"))
        valor = _cache_get(clave)
        if valor is not _CACHE_MISS:
            return copy.deepcopy(valor)
        valor = await fn(self, *args, **kwargs)
        if not _vacio(valor):
            _cache_put(clave, valor)
        return copy.deepcopy(valor)

    return wrapper


# --------------------------------------------------------------------------
# iTunes Search API — catalogo enorme, pero SOLO preview de 30s.
# Sirve para que el usuario encuentre el tema y vea de donde viene.
# --------------------------------------------------------------------------
class ITunesSource(Source):
    name = "itunes"

    @_cached
    async def _raw_search(self, q: str, limit: int = 20) -> list[dict]:
        """Los dicts crudos de la API (con trackTimeMillis, artworkUrl100...).

        El matcher los necesita sin transformar: la duracion y el titulo
        canonico son los que usan para emparejar con YouTube.
        """
        r = await self.client.get(
            "https://itunes.apple.com/search",
            params={"term": q, "media": "music", "limit": limit})
        r.raise_for_status()
        return [t for t in r.json().get("results", [])
                if t.get("kind") == "song"]

    @_cached
    async def search_albums(self, q: str, limit: int = 8) -> list[dict]:
        """Buscar albumes (entity=album): los dicts crudos, sin transformar."""
        r = await self.client.get(
            "https://itunes.apple.com/search",
            params={"term": q, "media": "music", "entity": "album",
                    "limit": limit})
        r.raise_for_status()
        return [a for a in r.json().get("results", [])
                if a.get("collectionId") and a.get("collectionName")]

    @_cached
    async def search_artists(self, q: str, limit: int = 5) -> list[dict]:
        """Buscar artistas (entity=musicArtist): dicts crudos, sin transformar.

        El orden que devuelve iTunes es el ranking: no se reordena. Se descartan
        las entradas sin artistId/artistName, que no sirven para el frontend.
        """
        r = await self.client.get(
            "https://itunes.apple.com/search",
            params={"term": q, "media": "music", "entity": "musicArtist",
                    "limit": limit})
        r.raise_for_status()
        return [a for a in r.json().get("results", [])
                if a.get("artistId") and a.get("artistName")]

    @_cached
    async def artist_albums(self, artist_id: str | int) -> list[dict]:
        """Discografia de un artista (lookup id + entity=album), cruda.

        El primer resultado suele ser el wrapper del artista (wrapperType
        "artist"); el resto son colecciones. El llamador separa y clasifica.
        """
        r = await self.client.get(
            "https://itunes.apple.com/lookup",
            params={"id": artist_id, "entity": "album", "limit": 200})
        r.raise_for_status()
        return r.json().get("results", [])

    async def artist_top_songs(self, artist_id: str | int,
                               limit: int = 5) -> list[dict]:
        """Canciones destacadas de un artista (lookup id + entity=song), crudas.

        El mismo cliente compartido que el resto de iTunes: timeout y
        User-Agent. La cache vive en el endpoint (con el match de YouTube ya
        resuelto), asi que aqui no se guarda nada. El orden que devuelve iTunes
        es el ranking. Se conserva el wrapper del artista (wrapperType
        "artist"): trae su nombre, que hace falta cuando las canciones estan
        acreditadas a otro ("Refrain (feat. Kasane Teto)" de HAL@修羅場P).
        """
        r = await self.client.get(
            "https://itunes.apple.com/lookup",
            params={"id": artist_id, "entity": "song", "limit": limit})
        r.raise_for_status()
        return [t for t in r.json().get("results", [])
                if t.get("kind") == "song" or t.get("wrapperType") == "artist"]

    @_cached
    async def artist_songs(self, artist_id: str | int,
                           limit: int = 200) -> list[dict]:
        """Todas las canciones que iTunes conoce de un artista, crudas.

        Es el lookup con entity=song que ya usa `artist_top_songs`, pero
        con el limite entero y cacheado: el rescate de abajo lo necesita
        porque la busqueda por termino a veces ni con limit=200 devuelve
        la cancion buscada del artista (verificado contra la API real).
        """
        r = await self.client.get(
            "https://itunes.apple.com/lookup",
            params={"id": artist_id, "entity": "song", "limit": limit})
        r.raise_for_status()
        return [t for t in r.json().get("results", [])
                if t.get("kind") == "song"]

    async def exact_rescue_raws(self, q: str,
                                raws: list[dict]) -> list[dict]:
        """Dicts crudos exactos artista+titulo que la busqueda no trajo.

        Si `raws` ya trae una coincidencia exacta para la consulta no se
        gasta ni una llamada. Si no, se buscan los artistas que la consulta
        nombra enteros (maximo 2) y se mira su lookup de canciones: ahi la
        original de ROSALÍA salia tercera cuando la busqueda por termino
        no la daba ni entre 200. Best effort: cualquier fallo devuelve []
        y la busqueda sigue con lo que tenia. Todo cacheado como el resto
        de iTunes (`search_artists`/`artist_songs` llevan `@_cached`).
        """
        def _exacta(r: dict) -> bool:
            return exact_artist_title(q, r.get("trackName", ""),
                                      r.get("artistName", ""))

        if any(_exacta(r) for r in raws):
            return []
        qd = _distinctive(q) or set(_words(q))
        if len(qd) < 2:
            return []
        try:
            artistas = await self.search_artists(q, limit=3)
        except Exception as e:
            log.warning("rescate exacto: artistas fallo (%s): %s", q, e)
            return []
        vistos = {str(r.get("trackId")) for r in raws}
        rescatados: list[dict] = []
        for a in artistas[:2]:
            ad = _distinctive(a.get("artistName") or "")
            if not a.get("artistId") or not ad or not ad <= qd:
                continue
            # El artista cubre TODA la consulta («linkin park»): no queda
            # palabra de título y ninguna canción puede ser exacta. Salir
            # antes de pagar el lookup de hasta 200 canciones.
            if ad == qd:
                continue
            try:
                pool = await self.artist_songs(a["artistId"], limit=200)
            except Exception as e:
                log.warning("rescate exacto: canciones de %s fallo: %s",
                            a.get("artistName"), e)
                continue
            for raw in pool:
                tid = str(raw.get("trackId") or "")
                if tid and tid not in vistos and _exacta(raw):
                    rescatados.append(raw)
                    vistos.add(tid)
            if rescatados:
                break
        return rescatados[:5]

    @_cached
    async def lookup(self, album_id: str | int
                     ) -> tuple[dict | None, list[dict]]:
        """(coleccion, canciones) de un album, en dicts crudos.

        La respuesta trae primero el wrapper de collection: su artistName es
        el del album ("Varios artistas" en un recopilatorio), no el de cada
        pista. El llamador lo usa para la cabecera y para la busqueda grupal.
        """
        r = await self.client.get(
            "https://itunes.apple.com/lookup",
            params={"id": album_id, "entity": "song", "limit": 200})
        r.raise_for_status()
        results = r.json().get("results", [])
        collection = next((x for x in results
                           if x.get("wrapperType") == "collection"), None)
        songs = [t for t in results if t.get("kind") == "song"]
        return collection, songs

    @_cached
    async def lookup_track(self, track_id: str | int) -> dict | None:
        """Un item crudo de iTunes por trackId (lookup?id=...).

        La ruta de match puntual lo usa cuando la pista no estaba en la cache
        de la busqueda que la origino (expiro o el proceso reinicio). Cacheado
        igual que el resto: sin esto, cada fila sin `_TRACK_RAW_CACHE` paga un
        lookup nuevo aunque el mismo id ya se haya pedido antes.
        """
        r = await self.client.get(
            "https://itunes.apple.com/lookup", params={"id": track_id})
        r.raise_for_status()
        for item in r.json().get("results", []):
            if str(item.get("trackId")) == str(track_id):
                return item
        return None

    @_cached
    async def _jp_names(self, track_id: str | int) -> dict:
        """Titulo y artista del storefront de Japon para un trackId, crudos.

        Mismo cliente, timeout y cache que el resto de iTunes. Best effort: un
        fallo devuelve {} (que `_vacio` no guarda) para que la proxima busqueda
        pueda reintentar sin quedar colgada de un resultado viejo.
        """
        try:
            r = await self.client.get(
                "https://itunes.apple.com/lookup",
                params={"id": track_id, "country": "jp"})
            r.raise_for_status()
            results = r.json().get("results", [])
        except Exception as e:
            log.warning("iTunes lookup jp fallo para %s: %s", track_id, e)
            return {}
        item = next((t for t in results
                     if str(t.get("trackId")) == str(track_id)), None)
        if not item:
            return {}
        return {"title": item.get("trackName") or "",
                "artist": item.get("artistName") or ""}

    async def lookup_aliases(self, track: dict) -> dict:
        """Los nombres en japones de una pista QUE DIFIEREN de su ficha actual.

        Las fichas de iTunes suelen venir en latin y los videos de YouTube (o
        otras fuentes) en japones, y al reves: sin alias el matcher ve titulos
        distintos y el veredicto dice "NO es lo que buscabas" aunque sea la
        misma cancion. El lookup con `country=jp` da el nombre nativo cuando
        iTunes lo tiene; si dice lo mismo que la busqueda por defecto, no hay
        alias que agregar. Best effort: ante un fallo devuelve {} y la busqueda
        sigue igual.
        """
        track_id = track.get("trackId")
        if not track_id:
            return {}
        jp = await self._jp_names(track_id)
        aliases: dict[str, str] = {}
        if jp.get("title") and fold(jp["title"]) != fold(track.get("trackName")):
            aliases["title"] = jp["title"]
        if jp.get("artist") and fold(jp["artist"]) != fold(track.get("artistName")):
            aliases["artist"] = jp["artist"]
        return aliases

    async def search(self, q: str, limit: int = 20) -> list[Track]:
        # Por `_raw_search` (cacheado): es el mismo endpoint que usaba
        # esta copia de la llamada, pero compartiendo la cache del resto.
        raws = await self._raw_search(q, limit=limit)
        try:
            rescatados = await asyncio.wait_for(
                self.exact_rescue_raws(q, raws), RESCUE_TIMEOUT_S)
        except Exception as e:  # el rescate nunca tumba la busqueda
            log.warning("rescate exacto en search fallo (%s): %s", q, e)
            rescatados = []
        if rescatados:
            ids = {str(r.get("trackId")) for r in rescatados}
            raws = list(rescatados) + [r for r in raws
                                        if str(r.get("trackId")) not in ids]
        out = []
        for t in raws:
            title = t.get("trackName", "")
            artist = t.get("artistName", "")
            # iTunes devuelve tambien hablados/intros de podcast en media=music
            if not looks_like_music(title, artist):
                continue
            out.append(Track(
                source=self.name,
                source_id=str(t["trackId"]),
                title=t.get("trackName", ""),
                artist=t.get("artistName", ""),
                album=t.get("collectionName"),
                duration_s=(t.get("trackTimeMillis", 0) // 1000) or None,
                artwork_url=(t.get("artworkUrl100") or "").replace("100x100", "300x300") or None,
                preview_url=t.get("previewUrl"),
                year=(t.get("releaseDate") or "")[:4] or None,
                extra={"genre": t.get("primaryGenreName")},
            ))
        return out


# --------------------------------------------------------------------------
# Internet Archive — descargas reales completas. `collection:(etree)` es
# la coleccion de conciertos en vivo con FLAC/MP3 de calidad.
# --------------------------------------------------------------------------
class InternetArchiveSource(Source):
    name = "archive"
    # etree (conciertos en vivo) tiene solo ~4 items de audio: queda como extra.
    # audio_music y opensource_audio son donde vive el catalogo real (500k / 3M).
    COLLECTIONS = [
        "collection:(audio_music) AND mediatype:(audio)",
        "collection:(opensource_audio) AND mediatype:(audio)",
        "collection:(etree) AND mediatype:(audio)",
    ]
    AUDIO_EXT = (".mp3", ".flac", ".ogg", ".m4a", ".opus", ".wav")

    async def search(self, q: str, limit: int = 20) -> list[Track]:
        # archive matchea TODAS las palabras con AND: "linkin park numb" con
        # frase exacta da 0. Las tres consultas estrictas van en paralelo: la
        # general sola puede llenarse de programas de radio y podcasts (para
        # "blues", 12 de 12), y antes eso cortaba la busqueda antes de mirar las
        # colecciones de musica. Lo que cuenta es lo que pasa el filtro.
        strict = [
            f'({q}) AND mediatype:(audio)',
            f'({q}) AND mediatype:(audio) AND collection:(audio_music)',
            f'({q}) AND mediatype:(audio) AND collection:(opensource_audio)',
        ]
        batches = await asyncio.gather(
            *(self._search_one(query, limit) for query in strict),
            return_exceptions=True)
        errors = [b for b in batches if isinstance(b, BaseException)]
        if len(errors) == len(batches):
            raise errors[0]
        out: list[Track] = []
        seen: set[str] = set()

        def add(batch: list[Track]) -> None:
            for t in batch:
                if t.source_id in seen:
                    continue
                seen.add(t.source_id)
                t.extra["match_query"] = q
                out.append(t)

        for batch in batches:
            if not isinstance(batch, BaseException):
                add(batch)
        ranked = self._rank(q, out)
        loose = _loose(q)
        if len(ranked) >= limit or not loose:
            return ranked[:limit]
        add(await self._search_one(loose, limit))
        # con el OR, descartar lo que no coincide en nada
        return self._rank(q, out, min_relevance=0.01)[:limit]

    def _rank(self, query: str, tracks: list[Track],
              min_relevance: float = 0.0) -> list[Track]:
        """Ordena por relevancia REAL y descarta audio no-musical / irrelevante.

        El query relajado (OR) trae mucho ruido: "Numb Linkin Park" devolvia
        primero "HUBS report" y "Chaos in Portland". Se puntua con
        `relevance()` (exige mayoria de palabras distintivas) y se eliminan
        podcast/noticias/sermones con `looks_like_music()`.
        `min_relevance` descarta ademas lo que no coincide en nada (rel==0),
        que en el OR son falsos positivos por una sola palabra comun.

        El orden sale de `rank_score()`: relevancia base, con boost para el
        artista que la consulta nombra y penalizacion para sus versiones
        (remezcla, cover, karaoke, en vivo... que la consulta no pidio).
        Sin artista escrito no hay boost y manda la relevancia de siempre.
        Cada pista queda marcada con `relevance` (base) y `version` si es
        una version.
        """
        scored: list[tuple[float, float, Track]] = []
        for t in tracks:
            if not looks_like_music(t.title, t.artist):
                continue
            r = relevance(query, t.title, t.artist)
            if r <= min_relevance:
                continue
            score = rank_score(query, t.title, t.artist, base=r)
            scored.append((score, r, t))
        # Estable: a igual puntaje y relevancia se conserva el orden de
        # entrada (el de la fuente), como hasta ahora.
        scored.sort(key=lambda x: (-x[0], -x[1]))
        for _, r, t in scored:
            apply_search_rank(t, query, base=r)
        return [t for _, _, t in scored]

    async def _search_one(self, q: str, limit: int) -> list[Track]:
        params = [
            ("q", q), ("fl[]", "identifier"), ("fl[]", "title"),
            ("fl[]", "creator"), ("fl[]", "year"), ("rows", limit),
            ("output", "json"),
        ]
        r = await self.client.get(
            "https://archive.org/advancedsearch.php", params=params)
        r.raise_for_status()
        out = []
        for d in r.json()["response"]["docs"]:
            ident = d.get("identifier")
            if not ident:
                continue
            creator = d.get("creator")
            creator = ", ".join(creator) if isinstance(creator, list) else (creator or "")
            raw_title = d.get("title") or ident
            # archive deja vacio el creator en muchos items (subidas de
            # soundcloud, ripping de mp3). Si el titulo trae "Artista - Cancion"
            # se puede sacar de ahi para no dejar el nombre como "desconocido".
            title = raw_title
            artist = creator
            if not artist:
                m = re.match(r"^([^-]{2,40})\s+-\s+(.+)$", raw_title)
                if m:
                    artist = m.group(1).strip()
                    title = m.group(2).strip()
                else:
                    # el identificador suele ser junk ("yt-1s", "numb_dev"):
                    # no ponerlo como nombre de artista
                    artist = "varios"
            # Los items de etree guardan UN item por pista pero todos comparten el
            # mismo `title` (que es el nombre del concierto). Ese titulo es lo que
            # hay que usar para agrupar: el campo `show` no existe en estos items.
            show = d.get("show") or d.get("event") or d.get("venue")
            if isinstance(show, list):
                show = ", ".join(show)
            if not show:
                show = raw_title  # fallback: el titulo original ES el show
            out.append(Track(
                source=self.name,
                source_id=ident,
                title=title,
                artist=artist,
                year=str(d["year"]) if d.get("year") else None,
                extra={
                    "collection": "Internet Archive",
                    "needs_resolve": True,
                    "show": show,
                    "item_url": f"https://archive.org/details/{ident}",
                },
            ))
        return out

    async def resolve(self, track: Track, query: str | None = None) -> Track:
        """Elige el archivo que REALMENTE corresponde a la consulta.

        Antes elegia el primer mp3 por extension/tamano, que podia ser una pista
        distinta de la que se pidio. Ahora:
          1. agrupa los archivos de audio (mp3+flac del mismo take)
          2. lee los tags de cada grupo (identify.identify_with_item)
          3. puntua contra la consulta y devuelve el mejor
        """
        from .identify import identify_with_item, similarity, verdict

        r = await self.client.get(f"https://archive.org/metadata/{track.source_id}")
        r.raise_for_status()
        data = r.json()
        files = data.get("files", [])
        server = data.get("server", "archive.org")
        d1 = data.get("dir", "")
        meta = data.get("metadata", {})

        def _url(fname: str) -> str:
            from urllib.parse import quote
            return f"https://{server}{d1}/{quote(fname)}"

        def _rank_ext(ext: str) -> int:
            return {".mp3": 0, ".m4a": 1, ".opus": 2, ".ogg": 2, ".flac": 4}.get(ext, 3)

        # 1) agrupa por "track logico": quita extension y sufijos sXtNN
        import re
        groups: dict[str, list[dict]] = {}
        for f in files:
            name = f.get("name", "")
            low = name.lower()
            if not low.endswith(self.AUDIO_EXT) or low.endswith((".xml", ".meta.xml")):
                continue
            base = re.sub(r"\.[a-z0-9]{2,4}$", "", name, flags=re.I)
            groups.setdefault(base, []).append(f)

        if not groups:
            raise LookupError(f"{track.source_id}: sin archivos de audio")

        # 2) puntua cada grupo (top 6 candidatos, el resto solo por nombre)
        cands = sorted(
            groups.items(),
            key=lambda kv: (min(_rank_ext(f["name"][f["name"].rfind("."):].lower())
                                 for f in kv[1]),
                            sum(int(f.get("size") or 0) for f in kv[1])),
        )[:6]

        scored = []
        for base, gfiles in cands:
            best_file = min(
                gfiles,
                key=lambda f: (_rank_ext("." + f["name"].rsplit(".", 1)[-1].lower()),
                               -int(f.get("size") or 0)))
            url = _url(best_file["name"])
            info = await identify_with_item(
                url, best_file["name"], meta if track.source_id else None)
            real_title = info.get("title")
            sim = similarity(query, real_title) if query else 0.0
            if not query:
                # sin consulta: prioriza el nombre del archivo que se parezca al titulo del item
                sim = similarity(track.title, real_title)
            scored.append((sim, best_file, url, info, base))

        # Un archivo que no se dejo leer (403: item restringido) no se elige si
        # hay otro del item que si.
        scored = [c for c in scored if not c[3].get("_error")] or scored
        scored.sort(key=lambda t: -t[0])
        sim, best_file, url, info, base = scored[0]

        track.audio_url = url
        track.extra["format"] = best_file["name"].rsplit(".", 1)[-1].upper()
        track.extra["size_mb"] = round(int(best_file.get("size") or 0) / 1_048_576, 1)
        track.extra["filename"] = best_file["name"]
        track.extra["item_url"] = f"https://archive.org/details/{track.source_id}"
        track.extra["uploader"] = meta.get("uploader")
        track.extra["license_url"] = meta.get("licenseurl")
        track.license = meta.get("licenseurl") or meta.get("rights") or "sin licencia declarada en el item"

        # duracion del archivo elegido
        dur = best_file.get("length")
        if dur:
            try:
                track.duration_s = int(float(dur))
            except (TypeError, ValueError):
                pass

        # identidad real vs lo pedido
        real_title = info.get("title")
        if real_title:
            state, label = verdict(query or track.title, real_title)
            track.extra["real_title"] = real_title
            track.extra["real_artist"] = info.get("artist")
            track.extra["real_album"] = info.get("album")
            track.extra["match"] = state
            track.extra["match_label"] = label
            track.extra["match_score"] = round(sim, 2)
            track.extra["title_source"] = info.get("_source", "tags")
        # si el archivo no tiene nada utilizable, avisarlo explicitamente
        if info.get("_source") in ("derived", "none"):
            track.extra["match"] = "unknown"
            track.extra["match_label"] = "no se pudo verificar (el archivo no trae tags)"
        elif info.get("_error"):
            # archive.org negó o cortó la lectura (403 en items restringidos):
            # sin tags no hay veredicto, pero la UI igual tiene que mostrar uno
            track.extra["match"] = "unknown"
            track.extra["match_label"] = "no se pudo verificar (archive.org no dejó leer el archivo)"
            # La UI no intenta escucharlo: el reproductor fallaria sin motivo.
            track.extra["unreadable"] = True
        track.album = track.album or info.get("album") or track.title
        return track


# --------------------------------------------------------------------------
# Jamendo — musica indie CC con MP3 completo. Requiere client_id gratis.
# --------------------------------------------------------------------------
class JamendoSource(Source):
    name = "jamendo"
    needs_key = "JAMENDO_CLIENT_ID"

    async def search(self, q: str, limit: int = 20) -> list[Track]:
        r = await self.client.get("https://api.jamendo.com/v3.0/tracks/", params={
            "client_id": os.getenv(self.needs_key, ""),
            "format": "json", "limit": limit, "search": q,
            "groupby": "artist_id", "include": "musicinfo+licenses",
        })
        if r.status_code == 401 or "Invalid Client" in r.text:
            raise RuntimeError("Jamendo: client_id invalido o ausente")
        r.raise_for_status()
        out = []
        for t in r.json().get("results", []):
            if t.get("audio_download_allowed") not in (True, "1", 1):
                continue  # solo lo descargable
            out.append(Track(
                source=self.name,
                source_id=t["id"],
                title=t.get("name", ""),
                artist=t.get("artist_name", ""),
                album=t.get("album_name"),
                duration_s=t.get("duration"),
                artwork_url=t.get("album_image") or t.get("image"),
                audio_url=t.get("audio_url"),
                license=(t.get("license_ccurl") or "CC"),
                extra={"shareurl": t.get("shareurl")},
            ))
        return out


# --------------------------------------------------------------------------
# Wikimedia Commons — audio libre (wav/ogg), util para sonidos y dominio publico.
# --------------------------------------------------------------------------
class WikimediaSource(Source):
    name = "wikimedia"

    async def search(self, q: str, limit: int = 20) -> list[Track]:
        r = await self.client.get("https://commons.wikimedia.org/w/api.php", params={
            "action": "query", "format": "json", "generator": "search",
            "gsrsearch": f"filetype:audio {q}", "gsrnamespace": "6",
            "gsrlimit": limit, "prop": "imageinfo", "iiprop": "url|mime|size|extmetadata",
        })
        r.raise_for_status()
        out = []
        for p in r.json().get("query", {}).get("pages", {}).values():
            ii = (p.get("imageinfo") or [{}])[0]
            url = ii.get("url")
            if not url:
                continue
            title = p.get("title", "").removeprefix("File:")
            title = title.rsplit(".", 1)[0]
            # Wikimedia tiene mucho audio hablado (LL-Q... = pronunciacion de
            # una palabra de wikipedia), no musica. Solo pasar lo que es musical.
            if not looks_like_music(title, "Wikimedia Commons"):
                continue
            out.append(Track(
                source=self.name,
                source_id=str(p.get("pageid")),
                title=title,
                artist="Wikimedia Commons",
                artwork_url=None,
                audio_url=url,
                license="CC / dominio publico",
                extra={"format": (ii.get("mime") or "").split("/")[-1],
                       "size_mb": round(int(ii.get("size") or 0) / 1_048_576, 1)},
            ))
        return out


# --------------------------------------------------------------------------
# Registro
# --------------------------------------------------------------------------
ALL_SOURCES: list[Source] = [
    ITunesSource(),
    InternetArchiveSource(),
    JamendoSource(),
    WikimediaSource(),
]

BY_NAME = {s.name: s for s in ALL_SOURCES}


def _register_ytdlp():
    """Registra yt-dlp una vez, al primer uso. Se hace aca (no al importar
    el modulo) porque ytdlp_source importa sources y downloader, y ambos
    tocan sources: hacerlo al importacion de sources cerraria un ciclo."""
    if "ytdlp" not in BY_NAME:
        from .ytdlp_source import YtDlpSource
        s = YtDlpSource()
        ALL_SOURCES.append(s)
        BY_NAME[s.name] = s


async def search_all(q: str, limit: int = 20,
                     sources: list[str] | None = None) -> list[Track]:
    """Busca en paralelo en las fuentes pedidas (todas disponibles por default)."""
    _register_ytdlp()  # yt-dlp se registra al primer uso (evita ciclo de import)
    chosen = [BY_NAME[n] for n in sources] if sources else list(ALL_SOURCES)
    chosen = [s for s in chosen if s.available()]
    results = await asyncio.gather(
        *(s.search(q, limit) for s in chosen), return_exceptions=True)
    out: list[Track] = []
    for src, r in zip(chosen, results):
        if isinstance(r, Exception):
            log.warning("fuente %s fallo: %s", src.name, r)
            continue
        out.extend(r)
    return out
