"""Leer la musica que el usuario trae de otra app (T115).

El usuario descarga SUS datos desde la web oficial del servicio y se los da a
spitifo: spitifo nunca entra en esa cuenta ni le habla al servicio. Este modulo
lee esos archivos y los convierte en una lista neutra de canciones, listas,
albumes y artistas. Se traen los me gusta, las listas propias, los albumes
guardados y los artistas seguidos. El historial de escucha NO se importa: los
archivos de historial se reconocen solo para ignorarlos (y para decir que un
ZIP trae solo eso).

Formatos (ver `.ux-sim/import/investigacion.md`):

- Spotify: `YourLibrary.json` y `Playlist*.json`, sueltos o en el ZIP.
- YouTube Music: Google Takeout (ZIP o CSV sueltos), reconocido por cabeceras.
- Apple Music: `Library.xml` de la app Musica del Mac (plist) o el ZIP de
  privacy.apple.com, con ZIP anidados y `Apple Music Library Tracks.json`.
- Otra app: CSV de Soundiiz, TuneMyMusic o generico, y M3U/M3U8.

Los archivos se reconocen POR SU CONTENIDO (cabeceras y claves del JSON), nunca
por el nombre: Google traduce los nombres y Apple reordena columnas.

Modulo PURO: no toca la red ni escribe en disco. Solo lee la ruta o los bytes
que se le dan. Los ZIP se leen sin extraerlos, con topes de tamano, de
entradas y de profundidad (nada de zip bombs), y sin seguir rutas con `..`,
absolutas ni enlaces simbolicos.
"""
from __future__ import annotations

import csv
import hashlib
import io
import json
import plistlib
import re
import stat
import unicodedata
import zipfile
from dataclasses import dataclass, field
from difflib import SequenceMatcher
from pathlib import PurePosixPath

# ------------------------------------------------------------------ limites
#: Tope del archivo subido. Un export de Spotify pesa unos MB; el de Apple,
#: con solo «Apple Media Services», cientos como mucho.
MAX_UPLOAD_BYTES = 1024 * 1024 * 1024
#: Tope de lo que se lee descomprimido de UNA entrada del ZIP.
MAX_ENTRY_BYTES = 200 * 1024 * 1024
#: En el telefono (Chaquopy) la memoria es mucha menos: una entrada se lee
#: entera en memoria y luego se parsea.
MAX_ENTRY_BYTES_ANDROID = 64 * 1024 * 1024
#: Tope de lo que se lee descomprimido en total, sumando todas las entradas.
MAX_TOTAL_BYTES = 600 * 1024 * 1024
#: Entradas que se miran en un ZIP (Takeout trae una por lista).
MAX_ENTRIES = 20000
#: ZIP dentro de ZIP: el de Apple trae uno o dos niveles.
MAX_DEPTH = 3
#: Una entrada que se infla mas que esto respecto a lo comprimido es sospechosa.
MAX_RATIO = 400
#: Canciones de una importacion. Una biblioteca enorme cabe; mas no.
MAX_TRACKS = 20000
#: Textos que se guardan (como `saved.MAX_TITLE_LEN`).
MAX_TEXT = 300

SERVICES = ("spotify", "youtube", "apple", "other")
SERVICE_NAMES = {"spotify": "Spotify", "youtube": "YouTube Music",
                 "apple": "Apple Music", "other": "otra app"}

#: Extensiones que se miran dentro de un ZIP. El resto (fotos, PDF) se salta.
_READ_EXT = (".json", ".csv", ".xml", ".plist", ".m3u", ".m3u8", ".zip", ".txt")


class ImportFileError(ValueError):
    """El archivo no se puede importar. `code` lo entiende la interfaz.

    - `danado`: no se puede abrir o leer (ZIP roto, JSON o CSV ilegible, vacio).
    - `grande`: pasa los topes de tamano o de entradas.
    - `otro`: es de otro servicio; `detected` dice cual.
    - `incompleto`: es del servicio, pero no trae biblioteca ni listas.
    - `desconocido`: no se reconoce ningun formato.
    """

    def __init__(self, code: str, detail: str = "", detected: str | None = None):
        super().__init__(detail or code)
        self.code = code
        self.detected = detected


# ----------------------------------------------------------------- modelos
@dataclass
class Track:
    """Una cancion tal como viene en el archivo (textos originales)."""

    title: str
    artist: str
    album: str = ""
    duration: float | None = None
    isrc: str = ""
    #: Video ID de YouTube, si el archivo lo trae (Takeout). Con el, la cancion
    #: ya tiene donde escucharse.
    video_id: str = ""


@dataclass
class ImportPlaylist:
    name: str
    tracks: list[Track] = field(default_factory=list)
    description: str = ""


@dataclass
class ImportData:
    """Todo lo que se encontro en los archivos de UNA importacion."""

    service: str
    likes: list[Track] = field(default_factory=list)
    playlists: list[ImportPlaylist] = field(default_factory=list)
    albums: list[tuple[str, str]] = field(default_factory=list)
    artists: list[str] = field(default_factory=list)
    #: Pistas locales, podcasts, episodios, audiolibros y videos que no son
    #: musica: se cuentan y no se traen.
    local: int = 0
    podcasts: int = 0
    #: Se vio historial de escucha (se ignora).
    history: bool = False
    #: Detectado por contenido, por archivo: para el error «es de otro servicio».
    detected: set[str] = field(default_factory=set)

    def empty(self) -> bool:
        return not (self.likes or self.playlists or self.albums or self.artists)

    def extend(self, other: "ImportData") -> None:
        self.likes += other.likes
        self.playlists += other.playlists
        self.albums += other.albums
        self.artists += other.artists
        self.local += other.local
        self.podcasts += other.podcasts
        self.history = self.history or other.history
        self.detected |= other.detected


# ---------------------------------------------------------- normalizacion
_SUFFIX_RE = re.compile(
    r"\s*(?:[-–—]\s*(?:\d{4}\s+)?(?:remaster(?:ed)?|remasterizad[oa]|single|"
    r"radio edit|mono|stereo|bonus track)(?:\s+(?:version|\d{4}))?.*$)",
    re.I)
_BRACKET_RE = re.compile(
    r"\s*[\(\[](?:[^)\]]*?(?:remaster|deluxe|explicit|clean|single|bonus|"
    r"expanded|edition|edicion|edición|version 20\d\d|feat\.?|ft\.?|with |"
    r"con )[^)\]]*)[\)\]]", re.I)
_FEAT_RE = re.compile(r"\s+(?:feat\.?|ft\.?|featuring)\s+.*$", re.I)
_ARTIST_SPLIT_RE = re.compile(
    r"\s*(?:,|&|\+|/|;|\bx\b|\by\b|\band\b|\bfeat\.?|\bft\.?|\bfeaturing\b|"
    r"\bvs\.?)\s*", re.I)
_TOPIC_RE = re.compile(r"\s+-\s+topic$", re.I)


def fold(text: str | None) -> str:
    """Minusculas sin tildes, con `&` y `y` unificados y espacios simples."""
    if not text:
        return ""
    t = unicodedata.normalize("NFKD", str(text))
    t = "".join(c for c in t if not unicodedata.combining(c)).casefold()
    t = t.replace("&", " and ")
    t = re.sub(r"[^\w\s]", " ", t)
    t = re.sub(r"\s+", " ", t).strip()
    return t


def clean_title(title: str | None) -> str:
    """El titulo sin «- Remastered 2011», «(Deluxe)», «[Explicit]» ni «feat.»."""
    t = (title or "").strip()
    t = _BRACKET_RE.sub("", t)
    t = _SUFFIX_RE.sub("", t)
    t = _FEAT_RE.sub("", t)
    return t.strip() or (title or "").strip()


def main_artist(artist: str | None) -> str:
    """El primer artista de «A, B», «A & B» o «A feat. B»."""
    a = _TOPIC_RE.sub("", (artist or "").strip())
    parts = [p for p in _ARTIST_SPLIT_RE.split(a) if p and p.strip()]
    return (parts[0] if parts else a).strip()


def norm_title(title: str | None) -> str:
    return fold(clean_title(title))


def norm_artist(artist: str | None) -> str:
    return fold(main_artist(artist))


def similarity(a: str, b: str) -> float:
    """Parecido de dos textos ya normalizados, de 0 a 1.

    El mayor entre la razon de difflib y la de conjuntos de palabras (que
    perdona el orden: «Quiroga Marta» y «Marta Quiroga» son el mismo).
    """
    if not a or not b:
        return 0.0
    if a == b:
        return 1.0
    seq = SequenceMatcher(None, a, b).ratio()
    ta, tb = set(a.split()), set(b.split())
    tok = len(ta & tb) / max(len(ta), len(tb)) if ta and tb else 0.0
    return max(seq, tok)


def track_key(track: Track) -> tuple[str, str]:
    """Clave de duplicados: (artista normalizado, titulo normalizado)."""
    return norm_artist(track.artist), norm_title(track.title)


def import_song_hash(service: str, track: Track) -> str:
    """Parte estable del id `imp:` de una cancion importada.

    Mismo servicio, artista, titulo y album dan el mismo id: reimportar el
    mismo archivo no duplica. Con Video ID (YouTube) manda el video, asi la
    misma cancion de la biblioteca y de una lista son una sola.
    """
    if track.video_id:
        base = f"{service}|vid|{track.video_id}"
    else:
        base = "|".join((service, norm_artist(track.artist),
                         norm_title(track.title), fold(track.album)))
    return hashlib.sha1(base.encode("utf-8")).hexdigest()[:20]


# --------------------------------------------------------------- textos
def _txt(value: object) -> str:
    if value is None or isinstance(value, (dict, list, bool)):
        return ""
    t = str(value).replace("\x00", "").strip()
    return t[:MAX_TEXT]


_VIDEO_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
_ISRC_RE = re.compile(r"^[A-Z]{2}[A-Z0-9]{3,4}\d{7}$")


def _isrc(value: object) -> str:
    t = _txt(value).upper().replace("-", "")
    return t if _ISRC_RE.match(t) else ""


def _duration(value: object, unit: str = "auto") -> float | None:
    """Duracion en segundos desde «201s», «3:21», «201000» (ms) o «201»."""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        n = float(value)
        if unit == "ms" or (unit == "auto" and n > 10000):
            n /= 1000.0
        return n if 0 < n < 36000 else None
    t = str(value).strip().lower()
    if not t:
        return None
    m = re.match(r"^(\d+(?:\.\d+)?)\s*s$", t)
    if m:
        return _duration(float(m.group(1)), "s")
    m = re.match(r"^(?:(\d+):)?(\d{1,2}):(\d{2})$", t)
    if m:
        h, mi, s = int(m.group(1) or 0), int(m.group(2)), int(m.group(3))
        return float(h * 3600 + mi * 60 + s) or None
    try:
        return _duration(float(t.replace(",", ".")), unit)
    except ValueError:
        return None


def _track(title: object, artist: object, album: object = "", **kw) -> Track | None:
    t, a = _txt(title), _txt(artist)
    if not t:
        return None
    return Track(title=t, artist=a, album=_txt(album), **kw)


# --------------------------------------------------------------- decodificar
def _decode(data: bytes) -> str:
    """Texto de un archivo: UTF-8 (con o sin BOM), UTF-16 o Latin-1."""
    if data.startswith(b"\xef\xbb\xbf"):
        return str(memoryview(data)[3:], "utf-8", errors="replace")
    if data.startswith((b"\xff\xfe", b"\xfe\xff")):
        return data.decode("utf-16", errors="replace")
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return data.decode("latin-1", errors="replace")


def _load_json(data: bytes) -> object:
    try:
        return json.loads(_decode(data))
    except (ValueError, RecursionError) as exc:
        raise ImportFileError("danado", "JSON ilegible") from exc


# ------------------------------------------------------------------- Spotify
def _spotify_library(raw: dict) -> ImportData:
    out = ImportData("spotify", detected={"spotify"})
    for item in raw.get("tracks") or []:
        if isinstance(item, dict):
            t = _track(item.get("track"), item.get("artist"), item.get("album"))
            if t:
                out.likes.append(t)
    for item in raw.get("albums") or []:
        if isinstance(item, dict) and _txt(item.get("album")):
            out.albums.append((_txt(item.get("artist")), _txt(item.get("album"))))
    for item in raw.get("artists") or []:
        if isinstance(item, dict) and _txt(item.get("name")):
            out.artists.append(_txt(item.get("name")))
    for key in ("episodes", "shows"):
        if isinstance(raw.get(key), list):
            out.podcasts += len(raw[key])
    return out


def _spotify_playlists(raw: dict) -> ImportData:
    out = ImportData("spotify", detected={"spotify"})
    for pl in raw.get("playlists") or []:
        if not isinstance(pl, dict) or not _txt(pl.get("name")):
            continue
        lst = ImportPlaylist(name=_txt(pl.get("name"))[:100],
                             description=_txt(pl.get("description"))[:500])
        for item in pl.get("items") or []:
            if not isinstance(item, dict):
                continue
            tr = item.get("track")
            if isinstance(tr, dict):
                t = _track(tr.get("trackName"), tr.get("artistName"),
                           tr.get("albumName"))
                if t:
                    lst.tracks.append(t)
            elif item.get("localTrack"):
                out.local += 1
            elif item.get("episode") or item.get("audiobook"):
                out.podcasts += 1
        out.playlists.append(lst)
    return out


def _is_history_list(raw: list) -> str | None:
    """`spotify` o `youtube` si la lista es un historial de escucha."""
    for item in raw[:5]:
        if not isinstance(item, dict):
            continue
        keys = set(item)
        if keys & {"endTime", "msPlayed", "ts", "ms_played",
                   "master_metadata_track_name", "spotify_track_uri"}:
            return "spotify"
        if {"header", "titleUrl"} & keys or ("time" in keys and "products" in keys):
            return "youtube"
    return None


# --------------------------------------------------------------------- Apple
def _apple_tracks_json(raw: list) -> ImportData:
    out = ImportData("apple", detected={"apple"})
    for item in raw:
        if not isinstance(item, dict):
            continue
        kind = fold(_txt(item.get("Content Type") or item.get("Media Type")))
        if kind and ("video" in kind or "podcast" in kind):
            out.podcasts += 1
            continue
        t = _track(item.get("Title"), item.get("Artist") or item.get("Album Artist"),
                   item.get("Album"),
                   duration=_duration(item.get("Track Duration"), "ms"))
        if t:
            out.likes.append(t)
    return out


def _apple_library_xml(raw: dict) -> ImportData:
    """`Library.xml` de la app Musica: pistas y listas propias."""
    out = ImportData("apple", detected={"apple"})
    tracks = raw.get("Tracks")
    if not isinstance(tracks, dict):
        raise ImportFileError("desconocido", "plist sin pistas")
    by_id: dict[str, Track] = {}
    for tid, item in tracks.items():
        if not isinstance(item, dict):
            continue
        if item.get("Podcast") or item.get("Movie") or item.get("TV Show") \
                or item.get("Music Video") or item.get("Has Video"):
            out.podcasts += 1
            continue
        t = _track(item.get("Name"), item.get("Artist") or item.get("Album Artist"),
                   item.get("Album"),
                   duration=_duration(item.get("Total Time"), "ms"))
        if t:
            by_id[str(tid)] = t
            out.likes.append(t)
    for pl in raw.get("Playlists") or []:
        if not isinstance(pl, dict):
            continue
        # La biblioteca entera, las listas del sistema, las inteligentes y las
        # carpetas no son listas propias.
        if (pl.get("Master") or pl.get("Distinguished Kind") is not None
                or pl.get("Smart Info") or pl.get("Folder")
                or pl.get("Visible") is False):
            continue
        name = _txt(pl.get("Name"))
        if not name:
            continue
        lst = ImportPlaylist(name=name[:100],
                             description=_txt(pl.get("Description"))[:500])
        for it in pl.get("Playlist Items") or []:
            if isinstance(it, dict):
                t = by_id.get(str(it.get("Track ID")))
                if t:
                    lst.tracks.append(t)
        out.playlists.append(lst)
    return out


# ---------------------------------------------------------------------- CSV
def _header_key(cell: str) -> str:
    return re.sub(r"[^a-z0-9]", "", fold(cell))


#: Alias de columnas (ya sin espacios ni tildes), en cualquier idioma comun.
_COLS = {
    "title": ("title", "songtitle", "trackname", "track", "name", "song",
              "titulo", "cancion", "nombre", "nomdelapiste", "titre", "titel",
              "songname", "tracktitle"),
    "artist": ("artist", "artistname", "artistname1", "artists", "artistnames",
               "artista", "artistas", "interprete", "artiste", "kunstler",
               "performer", "albumartist"),
    "album": ("album", "albumtitle", "albumname", "disco"),
    "isrc": ("isrc",),
    "duration": ("duration", "durationms", "tracklength", "length", "duracion",
                 "duree", "dauer", "time", "tiempo"),
    "video": ("videoid",),
    "playlist": ("playlist", "playlistname", "playlisttitle", "lista",
                 "nombredelalista", "playlistnom"),
    "upc": ("upc", "nbtracks"),
    "artistid": ("artistid", "nbfans"),
}


def _columns(header: list[str]) -> dict[str, int]:
    keys = [_header_key(h) for h in header]
    out: dict[str, int] = {}
    for name, aliases in _COLS.items():
        for alias in aliases:
            if alias in keys:
                out[name] = keys.index(alias)
                break
    # Takeout puede traer «Artist Name 1», «Artist Name 2»…: el primero manda.
    if "artist" not in out:
        for i, k in enumerate(keys):
            if k.startswith("artistname") or k.startswith("artist"):
                out["artist"] = i
                break
    return out


def _sniff_delimiter(text: str) -> str:
    first = text.split("\n", 1)[0]
    counts = {d: first.count(d) for d in (",", ";", "\t")}
    return max(counts, key=counts.get) if any(counts.values()) else ","


def _read_csv(data: bytes) -> list[list[str]]:
    text = _decode(data)
    try:
        rows = list(csv.reader(io.StringIO(text), delimiter=_sniff_delimiter(text)))
    except csv.Error as exc:
        raise ImportFileError("danado", "CSV ilegible") from exc
    return [r for r in rows if any(c.strip() for c in r)]


def _playlist_name_from_file(name: str) -> str:
    stem = PurePosixPath(name.replace("\\", "/")).stem
    stem = re.sub(r"\s*[-_]\s*(?:videos|vídeos|videos de|video)$", "", stem, flags=re.I)
    return stem.strip()[:100] or "Lista importada"


def _parse_csv(data: bytes, name: str) -> ImportData:
    rows = _read_csv(data)
    if not rows:
        raise ImportFileError("danado", "CSV vacio")
    head, body = rows[0], rows[1:]
    cols = _columns(head)
    keys = {_header_key(h) for h in head}

    def cell(row: list[str], col: str) -> str:
        i = cols.get(col)
        return row[i].strip() if i is not None and i < len(row) else ""

    # Historial de Apple o de otra app: se reconoce y se ignora.
    if keys & {"eventtype", "playdurationmilliseconds", "trackdescription",
               "eventstarttimestamp"}:
        return ImportData("apple", history=True, detected={"apple"})
    # Metadatos de las listas de Takeout (`playlists.csv`): no traen canciones.
    if "playlistid" in keys and "video" not in cols:
        return ImportData("youtube", detected={"youtube"})

    if "video" in cols:
        out = ImportData("youtube", detected={"youtube"})
        if "title" in cols:
            # Biblioteca de YouTube Music: «Video ID, Song Title, …».
            for row in body:
                vid = cell(row, "video")
                t = _track(cell(row, "title"), cell(row, "artist"),
                           cell(row, "album"),
                           video_id=vid if _VIDEO_RE.match(vid) else "",
                           duration=_duration(cell(row, "duration")))
                if t:
                    out.likes.append(t)
            out.likes = [t for t in out.likes if t.video_id or t.artist]
        else:
            # Una lista de Takeout: solo Video ID y fecha, sin titulo.
            lst = ImportPlaylist(name=_playlist_name_from_file(name))
            for row in body:
                vid = cell(row, "video")
                if _VIDEO_RE.match(vid):
                    lst.tracks.append(Track(title="", artist="", video_id=vid))
            out.playlists.append(lst)
        return out

    out = ImportData("other", detected={"other"})
    if "artistid" in cols and "isrc" not in cols and "title" in cols:
        # Artistas de Soundiiz: «name, platform, artistId, nbFans, url».
        for row in body:
            n = _txt(cell(row, "title"))
            if n:
                out.artists.append(n)
        return out
    if "title" in cols and "upc" in cols and "isrc" not in cols:
        # Albumes de Soundiiz: «title, artist, upc, …».
        for row in body:
            al = _txt(cell(row, "title"))
            if al:
                out.albums.append((_txt(cell(row, "artist")), al))
        return out
    if "title" not in cols:
        raise ImportFileError("desconocido", "CSV sin columna de titulo")

    by_list: dict[str, ImportPlaylist] = {}
    for row in body:
        t = _track(cell(row, "title"), cell(row, "artist"), cell(row, "album"),
                   isrc=_isrc(cell(row, "isrc")),
                   duration=_duration(cell(row, "duration")))
        if not t:
            continue
        lname = _txt(cell(row, "playlist"))[:100] if "playlist" in cols else ""
        if lname:
            by_list.setdefault(lname, ImportPlaylist(name=lname)).tracks.append(t)
        else:
            out.likes.append(t)
    out.playlists.extend(by_list.values())
    return out


# ---------------------------------------------------------------------- M3U
_EXTINF_RE = re.compile(r"^#EXTINF:\s*(-?\d+(?:\.\d+)?)?[^,]*,(.*)$", re.I)


def _split_artist_title(text: str) -> tuple[str, str]:
    for sep in (" - ", " – ", " — "):
        if sep in text:
            a, t = text.split(sep, 1)
            return a.strip(), t.strip()
    return "", text.strip()


def _parse_m3u(data: bytes, name: str) -> ImportData:
    text = _decode(data)
    out = ImportData("other", detected={"other"})
    lst = ImportPlaylist(name=_playlist_name_from_file(name))
    pending: tuple[float | None, str] | None = None
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        if line.upper().startswith("#PLAYLIST:"):
            lst.name = _txt(line.split(":", 1)[1])[:100] or lst.name
            continue
        m = _EXTINF_RE.match(line)
        if m:
            secs = float(m.group(1)) if m.group(1) else None
            pending = (secs if secs and secs > 0 else None, m.group(2).strip())
            continue
        if line.startswith("#"):
            continue
        if pending:
            dur, label = pending
        else:
            dur = None
            label = PurePosixPath(line.replace("\\", "/")).stem
        artist, title = _split_artist_title(label)
        t = _track(title, artist, duration=dur)
        if t:
            lst.tracks.append(t)
        pending = None
    if not lst.tracks:
        raise ImportFileError("danado", "M3U sin canciones")
    out.playlists.append(lst)
    return out


# --------------------------------------------------------------- un archivo
def parse_bytes(name: str, data: bytes) -> ImportData:
    """Lee UN archivo suelto (no ZIP) y dice que trae. Reconoce por contenido."""
    head = data.lstrip(b"\xef\xbb\xbf \t\r\n")[:64]
    low = name.lower()
    if head.startswith((b"{", b"[")):
        raw = _load_json(data)
        if isinstance(raw, dict):
            if isinstance(raw.get("playlists"), list):
                return _spotify_playlists(raw)
            if isinstance(raw.get("tracks"), list) and (
                    "artists" in raw or "albums" in raw or "shows" in raw):
                return _spotify_library(raw)
        if isinstance(raw, list):
            hist = _is_history_list(raw)
            if hist:
                return ImportData(hist, history=True, detected={hist})
            if any(isinstance(i, dict) and "Title" in i for i in raw[:20]):
                return _apple_tracks_json(raw)
            if not raw:
                return ImportData("other")
        raise ImportFileError("desconocido", "JSON que no es de ningun servicio")
    if head.startswith(b"<?xml") or head.startswith(b"<plist") or head.startswith(b"bplist"):
        try:
            raw = plistlib.loads(data)
        except Exception as exc:
            raise ImportFileError("danado", "plist ilegible") from exc
        if isinstance(raw, dict):
            return _apple_library_xml(raw)
        raise ImportFileError("desconocido", "plist sin biblioteca")
    if low.endswith((".m3u", ".m3u8")) or head.upper().startswith(b"#EXTM3U"):
        return _parse_m3u(data, name)
    if low.endswith((".csv", ".txt", ".tsv")) or b"," in head or b";" in head:
        return _parse_csv(data, name)
    raise ImportFileError("desconocido", "formato no reconocido")


# --------------------------------------------------------------------- ZIP
class _Budget:
    """Cuenta lo que se lleva leido descomprimido, entre ZIP anidados."""

    def __init__(self) -> None:
        self.total = 0
        self.entries = 0


def _bad_name(name: str) -> bool:
    p = name.replace("\\", "/")
    if p.startswith("/") or re.match(r"^[A-Za-z]:", p):
        return True
    return any(part == ".." for part in p.split("/"))


def entry_cap() -> int:
    """Lo mas que se lee de una entrada en este dispositivo."""
    from .cloud.android import is_android
    if is_android():
        return min(MAX_ENTRY_BYTES, MAX_ENTRY_BYTES_ANDROID)
    return MAX_ENTRY_BYTES


def _read_entry(zf: zipfile.ZipFile, info: zipfile.ZipInfo,
                budget: _Budget) -> bytes | bytearray:
    """Lee una entrada con tope. Devuelve el propio `bytearray` (sin copiarlo:
    con una entrada grande, `bytes(out)` doblaba el pico de memoria)."""
    cap = entry_cap()
    if info.file_size > cap:
        raise ImportFileError("grande", "entrada demasiado grande")
    if info.compress_size and info.file_size / max(info.compress_size, 1) > MAX_RATIO \
            and info.file_size > 1024 * 1024:
        raise ImportFileError("grande", "entrada sospechosa (zip bomb)")
    # El tamano declarado puede mentir: se lee con tope igual.
    out = bytearray()
    with zf.open(info) as fh:
        while True:
            chunk = fh.read(1024 * 1024)
            if not chunk:
                break
            out += chunk
            budget.total += len(chunk)
            if len(out) > cap or budget.total > MAX_TOTAL_BYTES:
                raise ImportFileError("grande", "ZIP demasiado grande")
    return out


def _parse_zip(zf: zipfile.ZipFile, budget: _Budget, depth: int) -> ImportData:
    if depth > MAX_DEPTH:
        raise ImportFileError("grande", "demasiados ZIP anidados")
    found = ImportData("other")
    infos = zf.infolist()
    budget.entries += len(infos)
    if budget.entries > MAX_ENTRIES:
        raise ImportFileError("grande", "demasiadas entradas")
    for info in infos:
        if info.is_dir() or _bad_name(info.filename):
            continue
        mode = (info.external_attr >> 16) & 0o170000
        if mode and stat.S_ISLNK(mode):
            continue
        low = info.filename.lower()
        if not low.endswith(_READ_EXT):
            continue
        data = _read_entry(zf, info, budget)
        if low.endswith(".zip"):
            try:
                inner = zipfile.ZipFile(io.BytesIO(data))
            except zipfile.BadZipFile:
                continue
            with inner:
                found.extend(_parse_zip(inner, budget, depth + 1))
            continue
        try:
            found.extend(parse_bytes(info.filename, data))
        except ImportFileError as exc:
            # Dentro de un ZIP hay archivos que no son nuestros (un README, un
            # JSON de pagos): se saltan sin romper la importacion.
            if exc.code == "grande":
                raise
    return found


def parse_upload(name: str, path_or_bytes) -> ImportData:
    """Lee un archivo subido: un ZIP (con ZIP anidados) o un archivo suelto.

    `path_or_bytes` es la ruta temporal o los bytes. No extrae nada a disco.
    """
    is_zip = False
    if isinstance(path_or_bytes, (bytes, bytearray)):
        data = bytes(path_or_bytes)
        if len(data) > MAX_UPLOAD_BYTES:
            raise ImportFileError("grande", "archivo demasiado grande")
        is_zip = data[:4] == b"PK\x03\x04"
        source = io.BytesIO(data)
    else:
        with open(path_or_bytes, "rb") as fh:
            is_zip = fh.read(4) == b"PK\x03\x04"
        source = path_or_bytes
        data = None
    if is_zip:
        try:
            zf = zipfile.ZipFile(source)
        except (zipfile.BadZipFile, OSError) as exc:
            raise ImportFileError("danado", "ZIP roto") from exc
        try:
            with zf:
                return _parse_zip(zf, _Budget(), 1)
        except (zipfile.BadZipFile, EOFError, OSError, RuntimeError) as exc:
            # RuntimeError: ZIP cifrado. zlib.error hereda de Exception.
            raise ImportFileError("danado", "ZIP ilegible") from exc
        except ImportFileError:
            raise
        except Exception as exc:  # zlib.error, entradas corruptas
            raise ImportFileError("danado", "ZIP ilegible") from exc
    if data is None:
        with open(path_or_bytes, "rb") as fh:
            cap = entry_cap()
            data = fh.read(cap + 1)
        if len(data) > cap:
            raise ImportFileError("grande", "archivo demasiado grande")
    if not data.strip():
        raise ImportFileError("danado", "archivo vacio")
    return parse_bytes(name, data)


def check_service(data: ImportData, service: str) -> ImportData:
    """Comprueba que lo leido es del servicio elegido y trae algo que importar.

    Levanta `ImportFileError` con `otro`, `incompleto` o `desconocido`.
    """
    foreign = data.detected - {"other"}
    if service == "other":
        if foreign and "other" not in data.detected:
            raise ImportFileError("otro", detected=sorted(foreign)[0])
    elif service not in data.detected:
        if foreign:
            raise ImportFileError("otro", detected=sorted(foreign)[0])
        if "other" in data.detected and not data.empty():
            raise ImportFileError("otro", detected="other")
        raise ImportFileError("desconocido")
    if data.empty():
        if data.history:
            raise ImportFileError("incompleto")
        raise ImportFileError("incompleto" if data.detected else "desconocido")
    data.service = service
    return data
