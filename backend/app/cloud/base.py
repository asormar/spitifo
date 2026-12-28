"""Base COMUN de un adapter de `Storage` sobre una nube (ADR 0002, secciones 4 a 8).

Un proveedor concreto (hoy solo Google Drive) hereda de `CloudStorage` y
completa los hooks de la seccion final: la biblioteca vive en la carpeta visible
de la app, con las carpetas del usuario espejadas debajo. El indice NO esta en un
solo `index.json`: no todos los proveedores tienen escritura condicional, asi que
cada dispositivo escribe SOLO su `index-<device_id>.json` (un unico escritor por
archivo, sin conflictos) y la biblioteca es el merge de todos esos indices
(`LibraryIndex.merge`: gana el `updated_at` mas nuevo; los tombstones evitan
resucitar un borrado).

Toda salida a la red va por el `httpx.Client` inyectado, asi los tests usan
`httpx.MockTransport` y nunca tocan internet. Modulo neutral: no importa
starlette ni uvicorn ni el SDK de ningun proveedor.
"""
from __future__ import annotations

import logging
import mimetypes
import os
import secrets
import tempfile
import threading
import time
from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import replace
from pathlib import Path
from typing import Callable, ContextManager, Iterator, NamedTuple

import httpx

from ..artistinfo import ARTISTINFO_PREFIX, ArtistInfoStorageMixin
from ..art import ArtBook, ArtFormatError
from ..config import AUDIO_EXTS, IMAGE_EXTS, VIDEO_EXTS
from ..discover import DISCOVER_PREFIX, DiscoverStorageMixin
from ..fileinfo import FILEINFO_PREFIX, FileInfoStorageMixin
from ..listens import (AGG_PREFIX, MONTH_PREFIX, ListensStorageMixin,
                       PendingListens, event_id, file_lock,
                       validate_event)
from ..made_book import MADE_PREFIX, MadeStorageMixin
from ..playlists import PlaylistBook, PlaylistFormatError
from ..saved import SavedBook, SavedFormatError
from ..runtime import MEDIA_MIME_TYPES
from ..silence import SILENCE_PREFIX, SilenceStorageMixin, schedule_analysis
from ..storage import StoredFile, validate_key
from .cache import AudioCache
from .covers import MAX_COVER_BYTES, CoverCache
from .index_journal import (adopt, apply_changes, has_journal_lines,
                            journal_path, newer_than, shared_journal)
from .library_index import IndexEntry, IndexFormatError, LibraryIndex
from .snapshot import RemoteFile, SmallFileSnapshot
from . import launch_copy
from .launch_copy import LaunchCopyMixin
from .tokens import (AccountChanged, TokenSource, account_epoch,
                     account_mark, default_data_dir)

log = logging.getLogger(__name__)

#: Carpeta visible que crea la app en el proveedor (ADR 0002, seccion 1).
FOLDER_NAME = "Spitifo"

#: Prefijo de los archivos chicos por dispositivo. Uno para el indice y otro
#: para las playlists; cada dispositivo escribe SOLO el suyo y la vista es el
#: merge de todos.
INDEX_PREFIX = "index-"
PLAYLIST_PREFIX = "playlists-"
LIBRARY_PREFIX = "library-"
ART_PREFIX = "art-"

#: Prefijos de los archivos chicos por dispositivo que se guardan en la copia
#: local (`snapshot.py`). Un archivo con otro nombre nunca se cachea. `library-`
#: no es substring de ningun otro prefijo (ni al reves), asi que `name contains`
#: no mezcla canciones guardadas con indice, listas ni escuchas.
SMALL_PREFIXES = (INDEX_PREFIX, PLAYLIST_PREFIX, LIBRARY_PREFIX, ART_PREFIX,
                  MONTH_PREFIX, AGG_PREFIX, ARTISTINFO_PREFIX, DISCOVER_PREFIX,
                  FILEINFO_PREFIX, SILENCE_PREFIX, MADE_PREFIX)
#: Cuantos archivos chicos se bajan a la vez al cargar el indice y compania.
SMALL_FILE_WORKERS = 4

#: Candados de la lectura-modificacion-escritura de cada libro chico propio,
#: COMPARTIDOS entre adapters del proceso. Al cambiar de cuenta o de
#: almacenamiento se crea un adapter nuevo para el mismo dispositivo y la
#: misma carpeta mientras el viejo puede tener una escritura en vuelo
#: (`retire` solo espera la del indice): con un candado por adapter, el nuevo
#: leia "no existe", creaba su archivo y el viejo, al terminar, creaba OTRO
#: con el mismo nombre. El indice ya se protegia asi con el `upload_lock`
#: del journal compartido; estos hacen lo mismo para el resto de prefijos.
_PLAYLISTS_LOCK = threading.RLock()
_SAVED_LOCK = threading.RLock()
_ART_LOCK = threading.RLock()

#: Generacion global de escrituras de archivos chicos en este proceso: cada
#: `_store_small`/`_forget_small` la sube, y un adapter solo reusa su listado
#: combinado en cache (`_small_warm`) o se cuelga de un listado en curso si su
#: generacion sigue siendo la vigente. Sin esto, el adapter nuevo servia el
#: listado de su arranque ("no existe todavia") aunque el viejo hubiera
#: terminado de crear el archivo entre tanto, y volvia a crearlo.
_small_write_lock = threading.Lock()
_small_write_gen = 0


def _small_write_gen_now() -> int:
    with _small_write_lock:
        return _small_write_gen


def _bump_small_write_gen() -> int:
    global _small_write_gen
    with _small_write_lock:
        _small_write_gen += 1
        return _small_write_gen


#: Escrituras de cada archivo chico en este proceso, por nombre. Listas,
#: guardadas e imagenes guardan en memoria el libro PROPIO; si otro adapter del
#: proceso (uno retirado con una escritura en vuelo) escribio ese archivo desde
#: que se leyo, se relee antes de escribir encima. Si no, se pisaba lo que el
#: otro acababa de guardar (X44, visto con Drive real).
_own_write_gens: dict[str, int] = {}


def _own_write_gen(name: str) -> int:
    with _small_write_lock:
        return _own_write_gens.get(name, 0)


def _note_own_write(name: str) -> None:
    with _small_write_lock:
        _own_write_gens[name] = _own_write_gens.get(name, 0) + 1

#: Las escuchas se anotan en disco y suben juntas: cada subida manda el
#: agregado entero (~2 MB con 10 000 canciones). Sube con tantos eventos...
LISTENS_FLUSH_EVERY = 10
#: ...o tanto despues de la ultima escucha (la sesion termino)...
LISTENS_IDLE_S = 600.0
#: ...o si lo mas viejo lleva esperando tanto.
LISTENS_MAX_AGE_S = 3600.0
#: Lo que dejo el proceso anterior sube poco despues de arrancar.
LISTENS_START_S = 20.0
#: Tras un fallo se reintenta solo, doblando la espera hasta el tope.
LISTENS_RETRY_S = 60.0
LISTENS_RETRY_MAX_S = 1800.0

#: Tamano de cada lectura de `open_range`, igual que el adapter local.
CHUNK = 64 * 1024

#: Hasta cuanto por delante de lo ya bajado puede empezar un rango y esperar a
#: la bajada en curso. Mas lejos (retomar a mitad, el indice al final de un MP4)
#: se pide ese rango a la nube para no tardar todo lo que falta.
WAIT_AHEAD = 1024 * 1024
#: Segundos sin ningun lector antes de cortar una bajada que abrio un stream y
#: que ningun prefetch espera. Un seek cierra una peticion y abre otra: dentro
#: de este margen no se pierde lo bajado.
ABANDON_GRACE = 2.0
#: Segundos sin que ningun lector pida bytes antes de cortarla aunque quede uno:
#: un cuerpo que no se cierra no la retiene. Si vuelve, pide a la nube el resto.
ABANDON_STALL = 60.0

#: Cuanto vale el indice en memoria antes de releerlo de la nube.
INDEX_TTL = 30.0
#: Cuanto vale la cuota en memoria: la pantalla de conexion la pide al abrirse
#: y mientras espera el sign-in, no hace falta preguntarle a la nube cada vez.
QUOTA_TTL = 60.0
#: Status que se reintentan solos, con backoff.
RETRY_STATUS = frozenset({429, 500, 502, 503, 504})
MAX_RETRIES = 3

#: Cuanto se recuerda que una clave NO estaba en el indice. Una descarga nueva
#: pregunta por 1 a 3 claves que sabe que son nuevas (audio + portadas): sin
#: esto cada una fuerza su propia relectura completa del indice.
MISSING_TTL = 10.0


class UploadCancelled(Exception):
    """`on_bytes` la levanta para cortar un `put_files` en curso."""


#: Lo mas que `retire` espera una subida del indice en curso.
RETIRE_WAIT_S = 15.0


class QuotaExceeded(RuntimeError):
    """La cuenta de la nube esta llena: la UI avisa y la pista se queda local."""


class LibraryChanged(RuntimeError):
    """El indice por subir es de otra biblioteca (cambio la cuenta de la nube):
    no se sube; su diario espera a que vuelva."""


# ------------------------------------------------------------------- ayudantes
def _parent(key: str) -> str:
    return key.rsplit("/", 1)[0] if "/" in key else ""


def _prefix_of(name: str, prefixes: tuple[str, ...]) -> str:
    """El prefijo del listado que trajo `name` (Drive busca con `contains`)."""
    for prefix in prefixes:
        if name.startswith(prefix):
            return prefix
    return next((p for p in prefixes if p in name), prefixes[0])


def _ext_of(key: str) -> str:
    name = key.rsplit("/", 1)[-1]
    if "." not in name:
        return ""
    return name.rsplit(".", 1)[-1].upper()


def _mime_of(key: str) -> str:
    """MIME de la clave. Cae a la tabla de media si `mimetypes` no lo sabe.

    El runtime ya registra los tipos al arrancar; esto es el respaldo por si el
    adapter se usa sin llamar a `configure_runtime` (los tests, por ejemplo).
    """
    mime = mimetypes.guess_type(key)[0]
    if mime:
        return mime
    return MEDIA_MIME_TYPES.get(Path(key).suffix.lower(),
                                "application/octet-stream")


def _first(audio, name: str) -> str:
    try:
        value = audio.get(name)
    except Exception:
        return ""
    if not value:
        return ""
    return str(value[0])


def _read_tags(path: Path) -> tuple[str, str, str, float | None,
                                     int | None, int | None, str | None]:
    """Titulo, artista, album, duracion y orden de disco del archivo LOCAL.

    Se leen de UNA sola apertura con mutagen y viajan en el indice: los demas
    dispositivos muestran la biblioteca sin bajar los archivos.
    """
    title = artist = album = ""
    duration: float | None = None
    track_no: int | None = None
    disc_no: int | None = None
    album_id: str | None = None
    try:
        # tagkeys importa mutagen: aqui y no arriba, el arranque no lo carga.
        from mutagen import File as MFile
        from ..tagkeys import easy_album_id, easy_number
        audio = MFile(str(path), easy=True)
        if audio is not None:
            title = _first(audio, "title")
            artist = _first(audio, "artist")
            album = _first(audio, "album")
            track_no = easy_number(audio, "tracknumber")
            disc_no = easy_number(audio, "discnumber")
            album_id = easy_album_id(audio)
            info = getattr(audio, "info", None)
            if info is not None:
                duration = round(float(info.length), 1)
    except Exception:
        pass
    return title, artist, album, duration, track_no, disc_no, album_id


def _read_path(path: Path, start: int, n: int) -> Iterator[bytes]:
    """Bytes de un archivo local ya cacheado, en `[start, start+n)`."""
    if n <= 0:
        return
    with open(path, "rb") as f:
        f.seek(start)
        restante = n
        while restante > 0:
            chunk = f.read(min(CHUNK, restante))
            if not chunk:
                break
            restante -= len(chunk)
            yield chunk


def _unlink_temp(path: Path | None) -> None:
    if path is not None:
        try:
            path.unlink()
        except OSError:
            pass


class _RemoteBody:
    """Cuerpo de una descarga ya abierta: exactamente `n` bytes y despues cierra.

    Es una clase y no un generador porque un generador que nunca arranco no
    corre su `finally` al cerrarse: si el cliente corta antes del primer byte,
    la conexion quedaria tomada del pool.
    """

    def __init__(self, stream, resp: httpx.Response, n: int) -> None:
        self._stream = stream
        self._chunks = resp.iter_bytes()
        self._left = n
        self._closed = False

    def __iter__(self) -> _RemoteBody:
        return self

    def __next__(self) -> bytes:
        while self._left > 0 and not self._closed:
            try:
                chunk = next(self._chunks)
            except StopIteration:
                break
            except BaseException:
                self.close()
                raise
            if not chunk:
                continue
            chunk = chunk[: self._left]
            self._left -= len(chunk)
            return chunk
        self.close()
        raise StopIteration

    def close(self) -> None:
        if not self._closed:
            self._closed = True
            self._stream.__exit__(None, None, None)

    def __del__(self) -> None:
        self.close()


class _Download:
    """Una descarga ENTERA en curso, que se escribe en un temporal de la cache.

    La comparten el prefetch y los streams del mismo `(remote_id, revision)`.
    Con un prefetch esperando baja sin parar; si no, solo avanza cuando un
    lector pide bytes que faltan (un cliente que corto no gasta red aunque su
    cuerpo tarde en cerrarse), y si pasa mucho sin pedidos se abandona. Todo lo
    que cambia se toca bajo `CloudStorage._downloads_cond`.
    """

    def __init__(self, entry: IndexEntry, held: bool) -> None:
        self.entry = entry
        self.held = held          # un prefetch la espera: no se corta
        self.want = 0             # el byte mas lejano que pidio un lector
        self.path: Path | None = None
        self.size = 0             # bytes ya legibles en `path`
        self.opened = False       # la nube contesto, o la descarga ya termino
        self.refused = False      # la nube no dejo conectar (`error` dice por que)
        self.done = False
        self.error: BaseException | None = None
        self.readers = 0
        self.files: set = set()   # el temporal abierto por cada lector
        self.asked = 0.0          # el ultimo pedido de un lector
        self.idle_since = 0.0     # cuando se fue el ultimo lector
        self.abandoned = False


class _SharedBody:
    """`[start, start+n)` leido del temporal de una `_Download`, a su ritmo.

    Si la descarga termina sin haber llegado, pide por su cuenta SOLO lo que
    falta. Es una clase por lo mismo que `_RemoteBody`: tiene que soltar su
    lugar aunque nunca se haya iterado. Quien lo crea ya reservo ese lugar.
    """

    def __init__(self, storage: CloudStorage, download: _Download,
                 start: int, n: int) -> None:
        self._closed = True  # si `open` falla no hay nada que soltar
        self._rest: Iterator[bytes] | None = None
        self._file = open(download.path, "rb")
        self._closed = False
        self._storage = storage
        self._download = download
        self._pos = start
        self._left = n

    def __iter__(self) -> _SharedBody:
        return self

    def __next__(self) -> bytes:
        if self._rest is not None:
            return next(self._rest)
        if not self._closed and self._left > 0:
            download, cond = self._download, self._storage._downloads_cond
            with cond:
                download.asked = time.monotonic()
                while download.size <= self._pos and not download.done:
                    if download.want < self._pos:
                        download.want = self._pos
                        cond.notify_all()
                    cond.wait()
                # Abandonada, su temporal ya no se toca.
                ready = (0 if download.abandoned
                         else download.size - self._pos)
            if ready > 0:
                self._file.seek(self._pos)
                chunk = self._file.read(min(CHUNK, self._left, ready))
                self._pos += len(chunk)
                self._left -= len(chunk)
                if not self._left:
                    self._release()
                return chunk
            self._release()
            self._rest = self._storage._cached_or_remote(
                download.entry, self._pos, self._left)
            return next(self._rest)
        self.close()
        raise StopIteration

    def _release(self) -> None:
        if not self._closed:
            self._closed = True
            self._file.close()
            self._storage._detach(self._download, self._file)

    def close(self) -> None:
        self._release()
        close = getattr(self._rest, "close", None)
        if close is not None:
            close()

    def __del__(self) -> None:
        self.close()


class _Blob(NamedTuple):
    """Bytes de un archivo chico y si salieron de la copia local."""

    data: bytes
    cached: bool


class _Listing(NamedTuple):
    """Un listado de archivos chicos en curso: que pidio y donde deja lo visto.

    `write_gen` es la generacion global de escrituras chicas al salir: si otro
    adapter escribe mientras tanto, este listado puede no verlo y nadie debe
    reusarlo ni colgarse de el.
    """

    prefixes: frozenset[str]
    result: Future
    write_gen: int = -1


def default_device_id(data_dir: Path) -> str:
    """Id aleatorio del dispositivo, guardado una vez en `data_dir/device_id`.

    Es la clave de `index-<device>.json`: cada dispositivo escribe el suyo y
    nadie mas, asi que no hay escrituras concurrentes que resolver.
    """
    data_dir = Path(data_dir)
    path = data_dir / "device_id"
    try:
        value = path.read_text("utf-8").strip()
        if value:
            return value
    except OSError:
        pass
    value = secrets.token_hex(8)
    data_dir.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=data_dir, prefix=".device-", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(value)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    return value


def upload_ranges(total: int, chunk: int) -> list[tuple[int, int]]:
    """Rangos INCLUSIVOS `(start, end)` que cubren `total` bytes de a `chunk`."""
    if total <= 0:
        return []
    if chunk <= 0:
        raise ValueError("chunk tiene que ser > 0")
    ranges: list[tuple[int, int]] = []
    start = 0
    while start < total:
        end = min(start + chunk, total) - 1
        ranges.append((start, end))
        start = end + 1
    return ranges


# ------------------------------------------------------------------- adapter
class CloudStorage(ListensStorageMixin, ArtistInfoStorageMixin,
                   DiscoverStorageMixin, MadeStorageMixin, FileInfoStorageMixin,
                   SilenceStorageMixin, LaunchCopyMixin):
    """`Storage` sobre una nube. El proveedor concreto implementa los hooks.

    Esta clase tiene todo lo que NO depende del proveedor: reintentos, el indice
    por dispositivo con su merge, la cache, los rangos y la cuota. Los hooks de
    la seccion final son lo unico que cambia entre proveedores.
    """

    def __init__(self, tokens: TokenSource, client: httpx.Client, device_id: str,
                 cache: AudioCache | None = None, folder_name: str = FOLDER_NAME,
                 clock: Callable[[], float] = time.time,
                 sleep: Callable[[float], None] = time.sleep,
                 snapshot: SmallFileSnapshot | None = None,
                 journal_dir: Path | None = None) -> None:
        self.tokens = tokens
        self.client = client
        self.device_id = device_id
        self.cache = cache
        self.covers = None if cache is None else CoverCache(cache.root / "covers")
        self.folder_name = folder_name
        self._clock = clock
        self.sleep = sleep
        # Lock "general": ids de carpeta y la cuota en memoria. El indice, las
        # playlists, las guardadas y las imagenes tienen cada uno el suyo (mas
        # abajo): cargar uno no espera a que termine de cargar otro.
        self._lock = threading.RLock()
        self._index_lock = threading.RLock()
        # Compartidos entre adapters (ver `_PLAYLISTS_LOCK`): un adapter nuevo
        # no puede leer-modificar-escribir el mismo libro mientras el retirado
        # tiene su escritura en vuelo.
        self._playlists_lock = _PLAYLISTS_LOCK
        self._saved_lock = _SAVED_LOCK
        self._art_lock = _ART_LOCK
        # `_own_write_gen` del archivo propio de cada libro cuando se leyo.
        self._own_playlists_gen = self._own_saved_gen = self._own_art_gen = -1
        # Ids de carpeta del proveedor ya resueltos, por ruta relativa ("" es la
        # raiz de la biblioteca): la logica de carpetas vive en cada adapter.
        self._folders: dict[str, str] = {}
        # Copia local de los archivos chicos y de los ids de carpeta (None =
        # sin copia: todo se baja de la nube en cada carga, como siempre).
        self._snap = snapshot
        # Lo que dijo el ultimo listado de cada archivo chico:
        # `remote_id -> (name, stamp, prefix)`.
        self._small: dict[str, tuple[str, str, str]] = {}
        self._small_lock = threading.Lock()
        # Un unico listado de TODOS los prefijos chicos, para que el arranque
        # en frio no pida un `files.list` por cada registro (indice, playlists,
        # guardadas, imagenes, escuchas, artistinfo, descartes, fileinfo).
        self._small_warm: list[RemoteFile] | None = None
        self._small_warm_at = float("-inf")
        # Generacion global de escrituras chicas de cuando salio `_small_warm`:
        # si otro adapter escribio despues, ese listado ya no sirve.
        self._small_warm_gen = -1
        # Claves que el ultimo listado forzado confirmo ausentes, con cuando:
        # una descarga nueva pregunta por audio + portadas, tres claves nuevas
        # que de otro modo forzarian tres relecturas completas del indice.
        self._missing: dict[str, float] = {}
        # Si hay un cambio del indice propio aplicado en memoria pero todavia
        # sin subir (dentro de un `batch_index_writes`, o un `flush_index`
        # que fallo), y cuantos `batch_index_writes` hay anidados ahora mismo.
        self._own_dirty = False
        self._index_batch_depth = 0
        # Una sola subida del indice propio a la vez: dos descargas que
        # terminan juntas no pueden subir versiones fuera de orden (la mas
        # vieja pisaria a la nueva) ni crear dos `index-<device>.json`.
        self._index_flush_lock = threading.Lock()
        # Journal local de cambios del indice: una descarga NO re-sube el indice
        # entero, solo agrega una linea. Se compacta cuando toca (`journal_due`),
        # al cerrar un grupo, antes de cambiar de cuenta y al apagar (ver
        # `compact_index_journal`).
        self._journal_dir = Path(journal_dir or default_data_dir())
        self._journal = shared_journal(
            journal_path(self._journal_dir, device_id), clock=clock)
        self._journal_loaded = False
        # De que biblioteca es el journal en uso; None hasta la primera lectura.
        self._journal_library: str | None = None
        # Escuchas aceptadas que aun no subieron, y cuando toca subirlas.
        self._listens_log = PendingListens(
            self._journal_dir / f"pending-listens-{device_id}.jsonl")
        self._listens_timer_lock = threading.Lock()
        self._listens_timer = None
        self._listens_since: float | None = None
        # Lo que este adapter escribio, `{nombre: ref}` (`flush_listens`).
        self._listens_refs: dict[str, str] = {}
        self._listens_retry_at = 0.0
        self._listens_fails = 0
        # Marca del inicio de sesion con el que se armo, y si ya se pregunto
        # de que cuenta es.
        self._listens_mark = account_mark()
        self._listens_asked = False
        # La biblioteca a la que van las escuchas que se estan subiendo.
        self._listens_target: str | None = None
        # La biblioteca de la que salieron las lineas del journal que se estan
        # subiendo (solo `flush_index`).
        self._index_target: str | None = None
        # Adapter ya reemplazado (`retire`): no vuelve a subir el indice.
        self._retired = False
        # De que cuenta es: tras un cambio (`account_left`) no sube archivos.
        self._account = account_epoch()
        # Ultima linea del journal en uso cuando se olvidaron los ids de
        # carpeta: lo anotado despues subio a la carpeta que se resolvio luego.
        self._folders_reset_seq = 0
        self._journal_compact_lock = threading.Lock()
        # Borrados que solo estan en el journal (`delete_files(journal=True)`):
        # no esperan al umbral de compactacion, se suben en cuanto se pueda.
        self._deletes_noted = 0
        self._deletes_sent = 0
        # Sube cada vez que un archivo chico se crea o se borra: un listado
        # combinado pedido ANTES de ese cambio no se guarda como fresco.
        self._small_gen = 0
        # Listados en curso que todavia pueden servir a quien llegue (bajo
        # `_small_lock`). Cualquier escritura propia los saca a todos: se
        # pidieron antes y pueden no verla.
        self._listings: list[_Listing] = []
        # True mientras los ids de carpeta vengan del disco y ninguna request
        # los haya confirmado: un listado vacio con ellos se vuelve a verificar.
        self._folders_from_disk = False
        if snapshot is not None:
            self._folders = snapshot.folders()
            self._folders_from_disk = bool(self._folders)
        self._index: LibraryIndex | None = None
        self._index_at = float("-inf")
        #: La ultima carga no pudo bajar algun indice: faltan canciones.
        self._index_incomplete = False
        self._own = LibraryIndex()
        self._own_index_id: str | None = None
        # True si el indice PROPIO existe pero no se pudo leer: escribirlo asi
        # lo pisaria con una copia casi vacia y se perderia la biblioteca.
        self._own_unreadable = False
        # Mismo esquema para las playlists: libro mergeado en memoria, libro
        # propio, id del archivo propio y si ese archivo estaba ilegible.
        self._playlists: PlaylistBook | None = None
        self._playlists_at = float("-inf")
        self._own_playlists = PlaylistBook()
        self._own_playlists_id: str | None = None
        self._own_playlists_unreadable = False
        # Mismo esquema para las canciones guardadas (ADR 0004).
        self._saved: SavedBook | None = None
        self._saved_at = float("-inf")
        self._own_saved = SavedBook()
        self._own_saved_id: str | None = None
        self._own_saved_unreadable = False
        # Mismo esquema para las imagenes personalizadas (ADR 0005).
        self._art: ArtBook | None = None
        self._art_at = float("-inf")
        self._own_art = ArtBook()
        self._own_art_id: str | None = None
        self._own_art_unreadable = False
        self._quota_cache: dict | None = None
        self._quota_cache_at = float("-inf")
        # Descargas enteras en curso por (remote_id, revision): el prefetch y
        # los streams de un mismo archivo comparten una sola. Es un lock hoja:
        # bajo el no se toma ningun otro ni se sale a la red.
        self._downloads_cond = threading.Condition()
        self._downloads: dict[tuple[str, str], _Download] = {}
        self.abandon_grace = ABANDON_GRACE
        self.abandon_stall = ABANDON_STALL
        if self._listens_log.path.is_file():
            self._listens_arm(LISTENS_START_S)

    # --------------------------------------------------------- HTTP con reintentos
    def _auth(self) -> dict[str, str]:
        while True:
            source = self.tokens
            token = source.access_token()
            # `retire` cambia el origen ANTES de que entre otra cuenta: un token
            # pedido al anterior puede ser ya de la nueva.
            if source is self.tokens:
                return {"Authorization": f"Bearer {token}"}

    def _reject_token(self, headers: dict[str, str]) -> None:
        """Un 401: el token que se mando ya no vale. Se le avisa al origen QUE
        token fue, para que no tire uno mas nuevo que otra request ya trajo; el
        origen de Android ademas pide un refresco y `_auth` espera su respuesta
        (los demas solo se enteran de que hay que renovar)."""
        bearer = headers.get("Authorization", "")
        token = bearer[len("Bearer "):] if bearer.startswith("Bearer ") else None
        reject = getattr(self.tokens, "reject", None)
        if reject is not None:
            reject(token)
        else:
            self.tokens.invalidate()

    def _is_retryable(self, resp: httpx.Response) -> bool:
        """Default: los status que se reintentan solos. El proveedor puede sumar."""
        return resp.status_code in RETRY_STATUS

    def _delay(self, resp: httpx.Response, attempt: int) -> float:
        retry_after = resp.headers.get("Retry-After")
        if retry_after:
            try:
                return max(0.0, float(retry_after))
            except ValueError:
                pass
        return float(min(2 ** attempt, 8))

    def _translate_error(self, resp: httpx.Response) -> None:
        """Traduce un error del proveedor a una excepcion propia. Default: nada.

        Se llama antes de `raise_for_status`: aca el proveedor levanta lo que la
        UI tiene que distinguir (p. ej. la cuenta llena).
        """

    def _request(self, method: str, url: str, expect: tuple[int, ...] = (),
                 auth: bool = True, **kw) -> httpx.Response:
        """Request con bearer, un reintento ante 401 y backoff ante 429/5xx.

        Un 401 pide un token nuevo al origen y reintenta UNA vez (ADR 0002,
        seccion 8). Los 429 y los 5xx se reintentan hasta `MAX_RETRIES`
        respetando `Retry-After`. `expect` lista status no-2xx que son respuesta
        valida (p. ej. el `308` de una sesion resumable a medio subir): no cortan.
        Con `auth=False` NO se manda el bearer: es para las URLs ya
        pre-autenticadas que algunos proveedores devuelven para descargar o para
        subir por partes, y que rechazan un Authorization de mas.
        """
        headers = dict(kw.pop("headers", None) or {})
        if auth:
            headers.update(self._auth())
        attempt = 0
        retried_auth = False
        while True:
            resp = self.client.request(method, url, headers=headers, **kw)
            if auth and resp.status_code == 401 and not retried_auth:
                self._reject_token(headers)
                headers.update(self._auth())
                retried_auth = True
                continue
            if self._is_retryable(resp) and attempt < MAX_RETRIES:
                self.sleep(self._delay(resp, attempt))
                attempt += 1
                continue
            self._translate_error(resp)
            if resp.status_code not in expect:
                resp.raise_for_status()
            return resp

    @contextmanager
    def _stream(self, method: str, url: str, auth: bool = True,
                **kw) -> Iterator[httpx.Response]:
        """Como `_request` pero en streaming: el 401 se reintenta antes del body.

        `auth=False` vale por lo mismo que en `_request`: una URL
        pre-autenticada no puede recibir el bearer.
        """
        headers = dict(kw.pop("headers", None) or {})
        if auth:
            headers.update(self._auth())
        attempt = 0
        retried_auth = False
        while True:
            request = self.client.build_request(method, url, headers=headers,
                                                **kw)
            resp = self.client.send(request, stream=True)
            if auth and resp.status_code == 401 and not retried_auth:
                resp.close()
                self._reject_token(headers)
                headers.update(self._auth())
                retried_auth = True
                continue
            if self._is_retryable(resp) and attempt < MAX_RETRIES:
                delay = self._delay(resp, attempt)
                resp.close()
                self.sleep(delay)
                attempt += 1
                continue
            break
        try:
            self._translate_error(resp)
            resp.raise_for_status()
            yield resp
        finally:
            resp.close()

    # ------------------------------------------------------------ archivos chicos
    def warm_small_files(self) -> None:
        """Un solo `files.list` para TODOS los prefijos chicos de una vez.

        Se llama al arrancar (antes de que el indice, las playlists, las
        guardadas o las imagenes pidan el suyo): deja un listado combinado
        fresco que `_list_small` reusa durante `INDEX_TTL`, asi que el primer
        pedido de cada registro no dispara su propio `files.list`.
        """
        self._list_small(*SMALL_PREFIXES)

    def _list_small(self, *prefixes: str, fresh: bool = False) -> list[RemoteFile]:
        """Listado de los archivos chicos con alguno de `prefixes` (una request).

        Si un listado reciente de TODOS los prefijos (`warm_small_files`, o un
        pedido anterior que ya los cubria) sigue fresco, se reusa filtrado en
        memoria y no se pide nada a la nube. Si hay uno EN CURSO que cubre los
        prefijos y no hubo escrituras propias desde que salio, se espera su
        resultado (o su error). Si no, se pide con `_run_listing`.

        `fresh` (una relectura forzada) siempre pregunta a la nube: forzar es
        justamente querer ver lo que otro dispositivo escribio recien, y un
        listado que salio antes puede no traerlo.

        Quien espera no puede tener `_lock` tomado: el listado en curso lo pide
        para resolver los ids de carpeta.
        """
        running: _Listing | None = None
        with self._small_lock:
            warm, warm_at = self._small_warm, self._small_warm_at
            gen = self._small_gen
            write_gen = _small_write_gen_now()
            if (not fresh and warm is not None
                    and self._small_warm_gen == write_gen
                    and (self._clock() - warm_at) < INDEX_TTL):
                return [rf for rf in warm if rf.name.startswith(prefixes)]
            if not fresh:
                # Uno en curso sirve solo si salio despues de la ultima
                # escritura de cualquier adapter: si no, puede no ver un
                # archivo recien creado y el llamador lo volveria a crear.
                running = next((item for item in reversed(self._listings)
                                if item.prefixes.issuperset(prefixes)
                                and item.write_gen == write_gen), None)
            if running is None:
                mine = _Listing(frozenset(prefixes), Future(), write_gen)
                self._listings.append(mine)
        if running is not None:
            return [rf for rf in self._wait_listing(running)
                    if rf.name.startswith(prefixes)]
        try:
            files = self._run_listing(prefixes, fresh, gen, write_gen)
        except BaseException as exc:
            self._end_listing(mine)
            mine.result.set_exception(exc)
            raise
        self._end_listing(mine)
        mine.result.set_result(files)
        return files

    def _wait_listing(self, listing: _Listing) -> list[RemoteFile]:
        """Lo que traiga un listado en curso; si falla, levanta el mismo error."""
        return listing.result.result()

    def _end_listing(self, listing: _Listing) -> None:
        with self._small_lock:
            if listing in self._listings:
                self._listings.remove(listing)

    def _run_listing(self, prefixes: tuple[str, ...], fresh: bool,
                     gen: int, write_gen: int = -1) -> list[RemoteFile]:
        """Pide el listado a la nube: la unica entrada a `_list_small_files`.

        Deja lo que dijo (para decidir despues si la copia local sirve) y saca
        de la copia local lo que ya no existe en la nube. `gen` es el
        `_small_gen` de antes de pedirlo y `write_gen` la generacion global de
        escrituras chicas de antes de pedirlo: si otro adapter escribio en
        medio, lo visto puede ser mas viejo que su escritura y no se guarda
        como listado combinado fresco.
        """
        files = list(self._list_small_files(prefixes))
        by_prefix: dict[str, set[str]] = {prefix: set() for prefix in prefixes}
        with self._small_lock:
            for rf in files:
                prefix = _prefix_of(rf.name, prefixes)
                by_prefix[prefix].add(rf.remote_id)
                self._small[rf.remote_id] = (rf.name, rf.stamp, prefix)
            if (set(prefixes) == set(SMALL_PREFIXES)
                    and gen == self._small_gen
                    and write_gen == _small_write_gen_now()):
                self._small_warm = files
                self._small_warm_at = self._clock()
                self._small_warm_gen = write_gen
            elif fresh:
                # Lo que se acaba de ver es mas nuevo que el listado
                # combinado: este ya no sirve para ningun prefijo.
                self._small_warm = None
                self._small_warm_gen = -1
        if self._snap is not None:
            for prefix, keep in by_prefix.items():
                self._snap.prune(prefix, keep)
            self._snap.save()
        return files

    def _cached_small(self, remote_id: str) -> bytes | None:
        """Bytes de la copia local si la version listada no cambio."""
        if self._snap is None:
            return None
        with self._small_lock:
            info = self._small.get(remote_id)
        if info is None or not info[1]:
            return None
        return self._snap.get(remote_id, info[1])

    def _fetch_small(self, remote_id: str) -> bytes:
        """Baja el archivo y deja la copia local (sin escribir el estado)."""
        with self._small_lock:
            info = self._small.get(remote_id)
        data = self._read_file(remote_id)
        if self._snap is not None and info is not None and info[1]:
            self._snap.put(remote_id, info[0], info[2], info[1], data)
        return data

    def _read_small(self, remote_id: str) -> bytes:
        """Bytes de un archivo chico: de la copia local o, si cambio, de la nube."""
        data = self._cached_small(remote_id)
        if data is not None:
            return data
        data = self._fetch_small(remote_id)
        if self._snap is not None:
            self._snap.save()
        return data

    def _read_many(self,
                   files: list[RemoteFile]) -> dict[str, "_Blob | Exception"]:
        """Bytes de varios archivos chicos: copia local y, lo que falte, en paralelo.

        Un fallo de un archivo no tira a los demas: queda como excepcion en su
        lugar y el llamador la levanta cuando le toca, en el orden del listado
        (igual que cuando se leia uno por uno).
        """
        out: dict[str, _Blob | Exception] = {}
        missing: list[RemoteFile] = []
        for rf in files:
            data = self._cached_small(rf.remote_id)
            if data is None:
                missing.append(rf)
            else:
                out[rf.remote_id] = _Blob(data, True)

        def fetch(rf: RemoteFile) -> "_Blob | Exception":
            try:
                return _Blob(self._fetch_small(rf.remote_id), False)
            except Exception as exc:
                return exc

        if len(missing) > 1:
            workers = min(SMALL_FILE_WORKERS, len(missing))
            with ThreadPoolExecutor(max_workers=workers,
                                    thread_name_prefix="small-file") as pool:
                results = list(pool.map(fetch, missing))
        else:
            results = [fetch(rf) for rf in missing]
        for rf, result in zip(missing, results):
            out[rf.remote_id] = result
        if self._snap is not None:
            self._snap.save()
        return out

    def _warm_small(self, refs: list[str]) -> None:
        """Baja en paralelo los archivos que falten, antes de leerlos de a uno.

        Lo usan quienes van a leer TODOS los archivos de un listado (fichas,
        descartes, agregados de escucha). Los errores se ignoran: la lectura
        posterior los vuelve a intentar y decide que hacer con ellos.
        """
        if len(refs) < 2:
            return
        files: list[RemoteFile] = []
        with self._small_lock:
            for ref in refs:
                info = self._small.get(ref)
                if info is not None:
                    files.append(RemoteFile(ref, info[0], info[1]))
        if len(files) > 1:
            self._read_many(files)

    def _parse_small(self, rf: RemoteFile, blob: "_Blob | Exception", parse):
        """`parse(bytes)` del archivo; si la copia local no parsea, la tira y rebaja.

        Los bytes de una version son siempre los mismos, asi que esto solo cubre
        una copia danada que aun asi paso la verificacion: ante la duda se
        prefiere lo que diga la nube a quedar trabado en un archivo "ilegible".
        """
        if isinstance(blob, Exception):
            raise blob
        try:
            return parse(blob.data)
        except Exception:
            if not blob.cached or self._snap is None:
                raise
            log.warning("la copia local de %s no parsea: se baja de nuevo",
                        rf.name)
            self._snap.discard(rf.remote_id)
            return parse(self._read_small(rf.remote_id))

    def _remember_small(self, remote_id: str, name: str, stamp: str,
                        data: bytes) -> None:
        """Deja en la copia local lo que acabamos de subir, con la version nueva.

        Asi el proximo arranque no vuelve a bajar nuestras propias escrituras.
        """
        prefix = next((p for p in SMALL_PREFIXES if name.startswith(p)), "")
        with self._small_lock:
            self._small[remote_id] = (name, stamp, prefix)
        if self._snap is None or not stamp or not prefix:
            return
        self._snap.put(remote_id, name, prefix, stamp, data)
        self._snap.save()

    def _drop_warm_locked(self) -> None:
        """Un archivo chico nuevo o borrado deja viejo el listado combinado."""
        self._small_warm = None
        self._small_warm_gen = -1
        self._small_gen += 1
        self._listings.clear()

    def _forget_small(self, remote_id: str) -> None:
        with self._small_lock:
            self._small.pop(remote_id, None)
            self._drop_warm_locked()
            # Otro adapter con este archivo en su listado en cache tiene que
            # volver a listar: tambien para no resucitarlo al escribir.
            _bump_small_write_gen()
        if self._snap is not None:
            self._snap.discard(remote_id)
            self._snap.save()

    def _store_small(self, name: str, data: bytes,
                     ref: str | None = None) -> str:
        """Crea (`ref` None) o reemplaza un archivo chico y devuelve su ref."""
        try:
            return self._store_small_once(name, data, ref)
        finally:
            # Tambien si fallo: pudo llegar a Drive antes del error.
            _note_own_write(name)

    def _store_small_once(self, name: str, data: bytes,
                          ref: str | None = None) -> str:
        if ref:
            meta = self._replace_file(ref, data)
            remote_id = ref
            with self._small_lock:
                # El listado combinado sigue valiendo (mismos archivos), pero
                # uno en curso puede traer la version anterior. La generacion
                # global sube igual (otro adapter no debe reusar un listado
                # en curso suyo) y la de este queda al dia: su cache sigue
                # nombrando los mismos archivos.
                self._listings.clear()
                self._small_warm_gen = _bump_small_write_gen()
        else:
            meta = self._create_file(name, data)
            remote_id = str(meta["id"])
            with self._small_lock:
                self._drop_warm_locked()
                _bump_small_write_gen()
        self._remember_small(remote_id, name, self._stamp_of(meta), data)
        return remote_id

    # ---------------------------------------------------------- carpetas cacheadas
    def _persist_folders(self) -> None:
        """Guarda los ids de carpeta resueltos para el proximo arranque."""
        if self._snap is not None:
            self._snap.set_folders(self._folders)

    def _forget_folders(self) -> None:
        """Olvida TODOS los ids de carpeta (memoria y disco): hay que buscarlos.

        La marca de secuencia solo se mueve al perder la carpeta del diario en
        uso. Un 404 tardio (una subida que salio con el id viejo) llega con la
        carpeta nueva ya resuelta, o sin ninguna, y no la adelanta: si no, lo
        ya subido a la nueva quedaria por debajo y no pasaria a su diario.
        """
        seq = self._journal.snapshot()[1]
        with self._lock:
            if self._library_id() == self._journal_library:
                self._folders_reset_seq = seq
            self._folders.clear()
            self._folders_from_disk = False
            self._persist_folders()

    def _with_fresh_folders(self, action: Callable[[], object]):
        """Corre `action`; si una carpeta cacheada ya no existe (404) la rebusca.

        Un id viejo (carpeta borrada o cuenta distinta) hace fallar la request
        con 404. Se olvidan los ids y se repite UNA vez con la busqueda normal.
        """
        had_ids = bool(self._folders)
        try:
            return action()
        except httpx.HTTPStatusError as exc:
            if not had_ids or exc.response.status_code != 404:
                raise
        log.info("una carpeta cacheada ya no existe: se busca de nuevo")
        self._forget_folders()
        return action()

    # --------------------------------------------------------------------- indice
    def _own_name(self) -> str:
        return f"index-{self.device_id}.json"

    def _load_index(self, force: bool = False, flush: bool = True) -> LibraryIndex:
        """Merge de todos los `index-*.json` de la biblioteca, con TTL en memoria.

        Un indice que no parsea se saltea y se loguea: no puede tumbar la
        biblioteca entera. Se recuerda, ademas, el id del indice PROPIO.

        `force` primero sube cualquier cambio propio pendiente
        (`flush_index`): si no, la relectura pisaria la vista en memoria con
        lo que todavia NO esta en la nube y el cambio recien hecho
        desaparecia hasta el proximo escrito.

        Toda relectura pone encima de la copia propia lo que el journal tiene
        sin compactar (descargas y borrados): eso todavia no esta en la nube.
        """
        if force and flush:
            try:
                self.flush_index()
            except LibraryChanged as exc:
                # Se sigue: este listado pone en uso la biblioteca nueva.
                log.warning("lo pendiente era de otra biblioteca: %s", exc)
        with self._index_lock:
            if self._index is not None and (
                    self._retired or (not force and (
                        self._clock() - self._index_at) < INDEX_TTL)):
                # Retirado no relee: lo que ya subio se anota en su diario
                # aunque su cuenta ya no este.
                return self._index
            merged = LibraryIndex()
            own = LibraryIndex()
            own_id: str | None = None
            own_unreadable = False
            incomplete = False
            files = [rf for rf in self._list_small(INDEX_PREFIX, fresh=force)
                     if rf.name.startswith(INDEX_PREFIX)]
            blobs = self._read_many(files)
            for rf in files:
                remote_id, name = rf.remote_id, rf.name
                try:
                    parsed = self._parse_small(rf, blobs[remote_id],
                                               LibraryIndex.from_bytes)
                except (httpx.HTTPError, IndexFormatError) as exc:
                    log.warning("indice ilegible %s: %s", name, exc)
                    incomplete = incomplete or isinstance(exc, httpx.HTTPError)
                    if name == self._own_name():
                        own_id = remote_id
                        own_unreadable = True
                    continue
                merged = merged.merge(parsed)
                if name == self._own_name():
                    # Duplicados ya existentes con este nombre (X44): el
                    # libro PROPIO es el merge de todos, no el ultimo leido.
                    # No se borra ninguno; la proxima escritura reemplaza
                    # uno con todo junto y el lector sigue mergeando el otro.
                    own = parsed if own_id is None else own.merge(parsed)
                    own_id = remote_id
            # Antes de poner nada local encima: de que biblioteca es esto.
            self._bind_journal()
            self._recover_journals(merged)
            if self._own_dirty:
                # Un cambio propio todavia sin subir (una tanda abierta, o una
                # subida que fallo): la copia de la nube es VIEJA para
                # nuestras claves. Somos el unico escritor de nuestro
                # archivo, asi que manda la de memoria, mergeada encima.
                own = self._own
                own_id = own_id or self._own_index_id
                own_unreadable = False
                merged = own.merge(merged)
            if not self._journal_loaded:
                # Primera carga: retomar la secuencia y los pendientes que dejo
                # el proceso anterior.
                self._journal_loaded = True
                self._journal.load()
            # En CADA carga, no solo en la primera: lo anotado solo en el
            # journal no esta en la nube. `_index_lock` esta tomado, asi que no
            # entra una linea nueva a mitad, y `drop_applied` solo saca lineas
            # cuya subida termino (`flush_index` pide este lock antes de darla
            # por hecha): lo que falte aqui ya esta en lo leido de la nube.
            cambios, _seq = self._journal.snapshot()
            if cambios:
                own = apply_changes(own, cambios)
                merged = own.merge(merged)
            self._index = merged
            self._index_incomplete = incomplete
            self._index_at = self._clock()
            self._own_index_id = own_id
            self._own = own
            self._own_unreadable = own_unreadable
            return merged

    def _library_id(self) -> str | None:
        """Hook: identifica la biblioteca que se acaba de listar (en Drive, el id
        de su carpeta: distinto en cada cuenta). Sin red. None = sin identidad,
        un solo journal."""
        return None

    def _recover_journals(self, view: LibraryIndex) -> None:
        """Hook: suma al journal en uso lo pendiente de otro cuyos archivos ya
        estan en esta biblioteca. `view` es lo recien leido de la nube."""

    def _bind_journal(self) -> None:
        """Pone en uso el journal de la biblioteca leida. Con `_index_lock`.

        Si el adapter ya servia otra (la carpeta `Spitifo` se recreo), lo
        pendiente en memoria era de aquella y se suelta. Del journal pasa a la
        nueva solo lo anotado despues de perder la carpeta vieja: su audio se
        subio a la nueva. Lo anterior apunta a audio de la vieja (borrada o en
        la papelera) y espera en su diario, por si vuelve.
        """
        library = self._library_id()
        if not library or library == self._journal_library:
            return
        previous = None
        if self._journal_library is not None:
            if self._retired:
                return
            log.warning("cambio la carpeta de la biblioteca: lo anotado antes "
                        "espera en el diario de la anterior")
            self._own_dirty = False
            self._missing.clear()
            previous = self._journal
        path = journal_path(self._journal_dir, self.device_id, library)
        adopt(journal_path(self._journal_dir, self.device_id), path)
        self._journal = shared_journal(path, clock=self._clock)
        if previous is not None:
            try:
                self._journal.absorb(previous, self._folders_reset_seq)
            except OSError as exc:
                log.warning("no se pudo pasar el diario a la carpeta nueva: %s",
                            exc)
        self._journal_library = library
        self._journal_loaded = False

    def _park_changes(self, library: str | None,
                      change: Callable[[LibraryIndex], None]
                      ) -> LibraryIndex | None:
        """Anota en el diario de `library` lo que `change` hace en ELLA (sube
        audio o manda lapidas de lo que esta en ella), si la biblioteca en uso
        ya es otra (la carpeta `Spitifo` se recreo mientras tanto). Devuelve
        esas entradas si quedaron anotadas ahi (el indice en memoria no se
        toca) y None si no hay nada que apartar.

        Sin esto, la anotacion iria al diario en uso o `_bind_journal` la
        arrastraria a el (la marca solo sabe cuando se perdio la carpeta, no
        cuando empezo cada subida o borrado), y el indice de la carpeta nueva
        listaria audio de la vieja o marcaria como borrado lo que nunca tuvo,
        y el de la vieja no se enteraria. En el diario de `library` espera,
        como el resto de lo pendiente de una carpeta perdida, a que esa
        biblioteca vuelva.

        None tambien si no se sabe en cual se esta, si el adapter esta retirado
        o si ese diario no se puede escribir: se anota como siempre. Nada se
        tira: lo peor es que quede en el diario en uso.
        """
        with self._index_lock:
            current = self._library_id()
            if not library or not current or current == library:
                return None
            if self._journal_library == library:
                if self._retired:
                    return None
                # Lo anotado hasta ahora (hasta la marca) pasa al diario nuevo
                # ANTES de que lleguen estas lineas, que ya no se mueven.
                self._index = None
                self._bind_journal()
                if self._journal_library == library:
                    return None
            apartado = LibraryIndex()
            change(apartado)
            target = shared_journal(
                journal_path(self._journal_dir, self.device_id, library),
                clock=self._clock)
            try:
                target.load()
                target.append(list(apartado.entries.values()))
            except OSError as exc:
                log.warning("no se pudo anotar en el diario de la carpeta "
                            "anterior: %s", exc)
                return None
            log.warning("el cambio es de la carpeta anterior: espera en su "
                        "diario")
            return apartado

    def _check_index_target(self, name: str, library: str) -> None:
        """El proveedor lo llama antes de CREAR un archivo en `library`: un
        indice con cambios del journal solo se crea en la biblioteca de ese
        journal."""
        expected = self._listens_target
        if (expected and library != expected
                and name.startswith((MONTH_PREFIX, AGG_PREFIX))):
            raise LibraryChanged(f"{name} es de otra biblioteca")
        expected = self._index_target
        if expected and name == self._own_name() and library != expected:
            raise LibraryChanged(f"{name} es de otra biblioteca")

    def _write_own(self, change: Callable[[LibraryIndex], None], *,
                   journal: bool = False,
                   library: str | None = None) -> LibraryIndex:
        """Aplica `change` al indice PROPIO y lo publica.

        Un solo escritor por archivo: no hace falta escritura condicional.
        Despues mergea el resultado en la vista en memoria. Fuera de un
        `batch_index_writes`, la subida es sincronica, como siempre: esta
        llamada no vuelve hasta que el archivo esta en la nube. Dentro de uno,
        el cambio se aplica en memoria YA (se ve de inmediato) pero la subida
        se demora hasta que el bloque termina.

        Con `journal=True` (las descargas) la publicacion es una linea corta en
        el journal LOCAL: ni una relectura ni una re-subida del indice por
        tema. Se compacta cuando toca (`journal_due`), al cerrar el grupo, antes
        de cambiar de cuenta y al apagar la app.

        Lo que cambia queda con un `updated_at` posterior al que se veia y al
        de su linea en el journal, aunque el reloj se haya atrasado. Una clave
        que `change` quita queda como tombstone. Devuelve el indice propio
        resultante.

        Si el journal no se puede leer, se anota TODO lo que cambia antes de
        tocar la memoria. Si no se puede escribir (disco lleno), el cambio se
        publica subiendo el indice en el acto: el archivo ya esta en la nube y
        no puede quedar sin indexar. Retirado no sube, asi que levanta OSError.

        `library` es la biblioteca en la que esta lo que `change` anota (a la
        que se subio el audio, o de la que se borra; solo esos `change` la
        dan). Si la en uso ya es otra, las lineas van al diario de aquella y
        no al de la nueva (`_park_changes`); se devuelve un indice con solo
        esas entradas.
        """
        parked = self._park_changes(library, change) if library else None
        if parked is not None:
            return parked
        with self._index_lock:
            self._load_index()
            if self._own_unreadable:
                # Un corte de red pasajero: se reintenta una vez antes de rendirse.
                # Sin subir antes: con el indice propio ilegible no hay nada
                # propio pendiente, y `flush_index` pediria `_index_flush_lock`
                # con `_index_lock` tomado (bloqueo mutuo con otra subida).
                self._load_index(force=True, flush=False)
            if self._own_unreadable:
                raise RuntimeError(
                    f"no se pudo leer {self._own_name()}: no se sobrescribe")
            # El journal va encima ANTES de cambiar: una relectura pudo fallar
            # y dejar `_own` sin alguna linea, que despues ganaria por hora.
            pendientes, _seq = self._journal.snapshot()
            self._apply_journal(pendientes)
            antes = self._own.entries
            own = LibraryIndex(entries=dict(antes))
            change(own)
            # Sin tombstone, la copia del journal o de la nube la reviviria.
            for key, previa in antes.items():
                if key not in own.entries:
                    own.entries[key] = (previa if previa.deleted else replace(
                        previa, deleted=True, updated_at=self._clock()))
            vista = self._index.entries if self._index is not None else {}
            cambiados: list[IndexEntry] = []
            for key, entry in list(own.entries.items()):
                if antes.get(key) == entry:
                    continue
                for previa in (antes.get(key), vista.get(key)):
                    if previa is not None:
                        entry = newer_than(entry, previa.updated_at)
                own.entries[key] = entry
                cambiados.append(entry)
            sin_anotar = False
            if pendientes is None:
                # No se sabe que lineas hay: la ultima de cada clave que cambia
                # tiene que ser la nueva. Si falla, la subida inmediata es lo
                # unico que guarda el cambio.
                sin_anotar = not self._try_append(cambiados)
            self._own = own
            # El indice recien escrito es el mas fresco para SUS claves: en un
            # empate de `updated_at` (el reloj de Windows tiene resolucion
            # gruesa) el merge comun le daria la razon al valor viejo que ya
            # estaba en memoria.
            self._index = own.merge(self._index or LibraryIndex())
            if self._snap is not None:
                launch_copy.drop(self._snap.directory)
            self._index_at = self._clock()
            batching = self._index_batch_depth > 0
            if journal and pendientes is not None:
                sin_anotar = not self._try_append(cambiados)
            # Con journal, `_own_dirty` se deja como estaba: si una subida
            # anterior fallo, esa si hay que terminarla al compactar.
            if not journal or sin_anotar:
                self._own_dirty = True
                # Un borrado se anota siempre: si la subida no llega y el
                # proceso se cierra, solo el journal lo recuerda. Y si este aun
                # tiene una linea de una clave que cambia aqui, se anota el
                # estado nuevo: la linea vieja no puede volver a aplicarse.
                # Retirado no sube nada: el journal es lo unico que queda.
                if not journal and pendientes is not None:
                    sin_anotar = not self._try_append(
                        [e for e in cambiados
                         if e.deleted or e.key in pendientes or self._retired])
            if sin_anotar and self._retired:
                raise OSError("no se pudo anotar el cambio en el journal")
        if sin_anotar or not (journal or batching):
            # Si no quedo anotado, no se espera a la tanda.
            self.flush_index()
        return own

    def _try_append(self, entries: list[IndexEntry]) -> bool:
        """Anota `entries` en el journal. False (y un aviso) si no se puede."""
        try:
            self._journal.append(entries)
        except OSError as exc:
            log.warning("no se pudo anotar en el journal %s: %s",
                        self._journal.path, exc)
            return False
        return True

    def flush_index(self) -> None:
        """Sube el indice propio YA si tiene cambios sin subir. Bloqueante.

        La llaman `_load_index(force=True)` (antes de cualquier relectura
        forzada: si no, pisaria la vista en memoria con una copia vieja de lo
        que todavia no esta en la nube), `batch_index_writes` al cerrar su
        bloque, y el apagado de la app. Fuera de un bloque de tanda esto es un
        no-op casi siempre: `_write_own` ya dejo todo subido.

        Las subidas van de a una (`_index_flush_lock`), sin tener tomado
        `_index_lock` durante la red: la segunda espera a la primera y sube
        la version mas nueva al MISMO archivo.
        """
        with self._index_flush_lock:
            if self._retired or not self._own_dirty:
                return
            with self._uploading():
                self._upload_own()

    @contextmanager
    def _uploading(self) -> Iterator[None]:
        """El turno de subir el indice de esta biblioteca, tambien frente a otro
        adapter (uno retirado cuya subida no habia terminado)."""
        lock = self._journal.upload_lock
        waited = not lock.acquire(blocking=False)
        if waited:
            lock.acquire()
        try:
            if waited:
                # La otra subida pudo crear el archivo: se busca antes de
                # crear otro con el mismo nombre.
                ref = next((rf.remote_id for rf in self._list_small(
                    INDEX_PREFIX, fresh=True) if rf.name == self._own_name()),
                    None)
                with self._index_lock:
                    self._own_index_id = ref or self._own_index_id
            yield
        finally:
            lock.release()

    def _upload_own(self) -> None:
        """El cuerpo de `flush_index`, con su turno tomado."""
        with self._index_lock:
            if not self._own_dirty:
                return
            # Se descarta solo lo de ESTA lectura, y se aplica a lo que se
            # sube: una relectura anterior pudo fallar y dejar `_own` sin
            # esas lineas. Si falla esta, `seq` es 0: no se descarta nada.
            cambios, seq = self._journal.snapshot()
            self._apply_journal(cambios)
            own = self._own
            own_id = self._own_index_id
            library = self._journal_library
            deletes = self._deletes_noted
        # Sin lineas del journal es solo la escritura en curso: se puede
        # crear aunque la carpeta haya sido reemplazada.
        self._index_target = library if cambios != {} else None
        try:
            remote_id = self._store_small(self._own_name(), own.to_bytes(),
                                          own_id)
        except LibraryChanged:
            # La carpeta se recreo: lo de la nueva pasa a su diario y la
            # proxima lectura la relee. Retirado, espera en el suyo.
            with self._index_lock:
                self._index = None
                if not self._retired:
                    self._bind_journal()
                if self._journal_library == library:
                    raise
            log.warning("la carpeta de la biblioteca cambio: se sube despues")
            return
        finally:
            self._index_target = None
        with self._index_lock:
            if library != self._journal_library:
                # Cambio mientras subia: `seq` es del otro journal.
                return
            self._own_index_id = remote_id
            if self._own is own:
                self._own_dirty = False
            if seq:
                self._journal.drop_applied(seq)
                self._deletes_sent = deletes
        # Si `self._own` cambio de nuevo mientras esto subia, queda sucio:
        # el proximo `flush_index` (o el cierre de la app) lo termina.

    def _apply_journal(
            self, cambios: dict[str, IndexEntry | float] | None) -> None:
        """Pone `cambios` del journal sobre el indice propio y la vista en
        memoria. Con `_index_lock` tomado."""
        if cambios:
            self._own = apply_changes(self._own, cambios)
            self._index = self._own.merge(self._index or LibraryIndex())

    def compact_index_journal(self) -> None:
        """Funde el journal en `index-<device>.json` con UNA subida.

        Regla: los cambios del journal se aplican al indice propio en memoria,
        se sube ese indice una vez y solo despues `flush_index` descarta del
        journal las lineas ya incluidas. Si el proceso se corta en medio, el
        journal se vuelve a aplicar al arrancar (los upserts son idempotentes):
        ninguna pista ya subida se pierde. Un cambio que llegue DURANTE la
        subida tiene seq mayor y se conserva para la siguiente compactacion.
        """
        with self._journal_compact_lock:
            if self._index is None and self._journal_leftover():
                # Sin haber leido nada, el indice propio en memoria esta vacio:
                # subirlo pisaria el de la nube.
                self._load_index()
            with self._index_lock:
                if self._index is None or self._own_unreadable:
                    # Sin leer (el diario fallo arriba) o ilegible: subir
                    # pisaria una biblioteca que no tenemos. El journal queda
                    # para la proxima compactacion.
                    return
                cambios, _seq = self._journal.snapshot()
                if cambios:
                    # La vista en memoria ya los trae; reaplicar no cuesta.
                    self._apply_journal(cambios)
                    self._own_dirty = True
            if self._own_dirty:
                self.flush_index()

    def journal_stats(self) -> dict:
        """Cuantos cambios del indice esperan compactacion (para Ajustes)."""
        return self._journal.stats()

    def journal_mark(self) -> int:
        """Hasta donde llega hoy el diario: para `journal_pending_upto`."""
        return self._journal.last_seq()

    def journal_pending_upto(self, mark: int) -> int:
        """Cuantos cambios de antes de `mark` siguen sin subir."""
        return self._journal.pending_upto(mark)

    def journal_due(self, *, leftover: bool = False) -> bool:
        """True si ya toca compactar, por cantidad, por tiempo o porque hay un
        borrado sin subir.

        Con `leftover`, tambien si hay lineas en disco aun sin contar: lo que
        dejo el proceso anterior.
        """
        return (leftover and self._journal_leftover()
                or (self._deletes_noted > self._deletes_sent
                    and self._journal.stats()["pending"] > 0)
                or self._journal.should_compact())

    def _journal_leftover(self) -> bool:
        """True si el disco tiene cambios que podrian faltar en la nube."""
        if self._journal_library is None:
            # Sin leer la nube, el de la carpeta que se uso la ultima vez (los
            # ids del disco). Sin ellos no se sabe cual es: cualquiera.
            return has_journal_lines(self._journal_dir, self.device_id,
                                     self._library_id())
        return bool(self._journal.snapshot()[0])

    def retire(self, wait: float = RETIRE_WAIT_S) -> None:
        """El adapter se reemplaza (otra cuenta u otro almacenamiento).

        Espera hasta `wait` segundos la subida en curso. Desde aqui no sube mas
        el indice (lo que anote una descarga rezagada queda en el diario de su
        biblioteca) ni usa el token de otra cuenta (`pinned`).
        """
        with self._listens_timer_lock:
            if self._listens_timer is not None:
                self._listens_timer.cancel()
        free = self._index_flush_lock.acquire(timeout=max(0.0, wait))
        try:
            self._retired = True
            pin = getattr(self.tokens, "pinned", None)
            if pin is not None:
                self.tokens = pin()
        finally:
            if free:
                self._index_flush_lock.release()

    def account_left(self) -> bool:
        """True si desde que se armo el adapter se desconecto o hubo un sign-in.

        Solo frena subir archivos (`put_files`): la subida del indice previa al
        cambio sigue, hasta que `retire` y el cambio de token la cortan.
        """
        return self._account != account_epoch()

    def check_account(self) -> None:
        """`AccountChanged` si la cuenta de este adapter ya se dejo."""
        if self.account_left():
            raise AccountChanged("la cuenta de este adapter ya no esta")

    @contextmanager
    def batch_index_writes(self) -> Iterator[None]:
        """Agrupa varios `_write_own` (una descarga de un album) en UNA sola
        subida del indice al salir del bloque, en vez de una por tema.

        Los archivos de audio y portada de cada tema YA estan subidos antes de
        que `_write_own` se llame (eso no cambia): lo unico que se demora es
        el registro de que existen. Si el proceso se corta a mitad del bloque,
        lo que ya se subio sigue en la nube pero el indice puede no reflejar
        las ultimas descargas del lote; el proximo arranque las vuelve a ver
        si se reintenta la descarga, y `flush_index` corre solo al cerrar la
        app para achicar esa ventana.
        """
        with self._index_lock:
            self._index_batch_depth += 1
        try:
            yield
        finally:
            with self._index_lock:
                self._index_batch_depth -= 1
                depth = self._index_batch_depth
            if depth == 0:
                self.flush_index()
                # Fin de grupo: subir lo que el journal tenga, aunque no haya
                # llegado al umbral de compactacion por tiempo/cantidad.
                if self._journal.stats()["pending"]:
                    self.compact_index_journal()

    def _entry(self, key: str, *, allow_force: bool = True) -> IndexEntry | None:
        """Entrada viva de la clave. Recarga UNA vez si no esta en memoria.

        Ignora el TTL si la clave ya se conoce: `/api/audio` llama esto en
        cada seek y no puede esperar a releer todos los indices de la nube.
        `list()` es quien mantiene la vista fresca.

        Con `allow_force=False` (una clave que el llamador sabe que recien va
        a crear, p. ej. `put_files`) nunca fuerza la relectura: si no esta en
        la vista en memoria, se la trata como ausente sin gastar un
        `files.list`. Con la fuerza permitida, una clave que YA se confirmo
        ausente hace poco (`MISSING_TTL`) tampoco repite el listado completo:
        tres claves nuevas de una misma descarga (audio + portadas) fuerzan
        como mucho una relectura, no tres.

        Lo que esta vivo en la vista se contesta sin `_index_lock`:
        `_load_index` lo retiene mientras lista y baja los indices por la red, y
        un play de algo ya en la cache no puede esperar eso. Leer la referencia
        es atomico, la vista publicada no se modifica (cada cambio publica otra)
        y quien la invalida pone None, que vuelve a esperar. Mientras dura una
        relectura se ve la vista anterior.
        """
        index = self._index
        if index is not None:
            entry = index.entries.get(key)
            if entry is not None and not entry.deleted:
                return entry
        with self._index_lock:
            index = self._index
        if index is None:
            index = self._load_index()
        entry = index.entries.get(key)
        if entry is None and allow_force:
            now = self._clock()
            with self._small_lock:
                missed_at = self._missing.get(key)
            if missed_at is None or (now - missed_at) >= MISSING_TTL:
                index = self._load_index(force=True)
                entry = index.entries.get(key)
                with self._small_lock:
                    if entry is None:
                        self._missing[key] = now
                    else:
                        self._missing.pop(key, None)
        if entry is None or entry.deleted:
            return None
        return entry

    # ---------------------------------------------------------------- playlists
    def _own_playlists_name(self) -> str:
        return f"{PLAYLIST_PREFIX}{self.device_id}.json"

    def load_playlists(self, force: bool = False) -> PlaylistBook:
        """Merge de todos los `playlists-*.json`, con el mismo TTL del indice.

        Un archivo que no parsea se saltea y se loguea, y se recuerda si era el
        PROPIO: escribir encima perderia las playlists del usuario.
        """
        with self._playlists_lock:
            if (not force and self._playlists is not None
                    and (self._clock() - self._playlists_at) < INDEX_TTL):
                return self._playlists
            seen = _own_write_gen(self._own_playlists_name())
            merged = PlaylistBook()
            own = PlaylistBook()
            own_id: str | None = None
            own_unreadable = False
            files = [rf for rf in self._list_small(PLAYLIST_PREFIX, fresh=force)
                     if rf.name.startswith(PLAYLIST_PREFIX)]
            blobs = self._read_many(files)
            for rf in files:
                remote_id, name = rf.remote_id, rf.name
                try:
                    parsed = self._parse_small(rf, blobs[remote_id],
                                               PlaylistBook.from_bytes)
                except (httpx.HTTPError, PlaylistFormatError) as exc:
                    log.warning("playlists ilegibles %s: %s", name, exc)
                    if name == self._own_playlists_name():
                        own_id = remote_id
                        own_unreadable = True
                    continue
                merged = merged.merge(parsed)
                if name == self._own_playlists_name():
                    # Duplicados ya existentes (X44): el libro PROPIO es el
                    # merge de todos, no el ultimo leido. No se borra ninguno.
                    own = parsed if own_id is None else own.merge(parsed)
                    own_id = remote_id
            self._playlists = merged
            self._playlists_at = self._clock()
            self._own_playlists_id = own_id
            self._own_playlists = own
            self._own_playlists_unreadable = own_unreadable
            self._own_playlists_gen = seen
            return merged

    def save_playlist(
            self, change: Callable[[PlaylistBook], None]) -> PlaylistBook:
        """Aplica `change` al archivo PROPIO y lo sube (crear o reemplazar).

        Un solo escritor por archivo, como el indice: no hace falta escritura
        condicional. Despues mergea el resultado en la vista en memoria.
        """
        with self._playlists_lock:
            self.load_playlists()
            if (self._own_playlists_unreadable or self._own_playlists_gen
                    != _own_write_gen(self._own_playlists_name())):
                # Un corte de red pasajero (se reintenta una vez antes de
                # rendirse), u otro adapter escribio el archivo propio.
                self.load_playlists(force=True)
            if self._own_playlists_unreadable:
                raise RuntimeError(
                    f"no se pudieron leer {self._own_playlists_name()}: "
                    "no se sobrescribe")
            own = PlaylistBook(playlists=dict(self._own_playlists.playlists))
            change(own)
            body = own.to_bytes()
            self._own_playlists_id = self._store_small(
                self._own_playlists_name(), body, self._own_playlists_id)
            self._own_playlists = own
            self._own_playlists_gen = _own_write_gen(self._own_playlists_name())
            # Igual que con el indice: lo recien escrito gana los empates de
            # `updated_at` contra la copia que ya estaba en memoria.
            self._playlists = own.merge(self._playlists or PlaylistBook())
            self._playlists_at = self._clock()
            return self._playlists

    # ---------------------------------------------------------------- guardadas
    def _own_saved_name(self) -> str:
        return f"{LIBRARY_PREFIX}{self.device_id}.json"

    def load_saved(self, force: bool = False) -> SavedBook:
        """Merge de todos los `library-*.json`, con el mismo TTL del indice.

        Un archivo que no parsea se saltea y se loguea, y se recuerda si era el
        PROPIO: escribir encima perderia las canciones guardadas del usuario.
        """
        with self._saved_lock:
            if (not force and self._saved is not None
                    and (self._clock() - self._saved_at) < INDEX_TTL):
                return self._saved
            seen = _own_write_gen(self._own_saved_name())
            merged = SavedBook()
            own = SavedBook()
            own_id: str | None = None
            own_unreadable = False
            files = [rf for rf in self._list_small(LIBRARY_PREFIX, fresh=force)
                     if rf.name.startswith(LIBRARY_PREFIX)]
            blobs = self._read_many(files)
            for rf in files:
                remote_id, name = rf.remote_id, rf.name
                try:
                    parsed = self._parse_small(rf, blobs[remote_id],
                                               SavedBook.from_bytes)
                except (httpx.HTTPError, SavedFormatError) as exc:
                    log.warning("canciones guardadas ilegibles %s: %s", name, exc)
                    if name == self._own_saved_name():
                        own_id = remote_id
                        own_unreadable = True
                    continue
                merged = merged.merge(parsed)
                if name == self._own_saved_name():
                    # Duplicados ya existentes (X44): el libro PROPIO es el
                    # merge de todos, no el ultimo leido. No se borra ninguno.
                    own = parsed if own_id is None else own.merge(parsed)
                    own_id = remote_id
            self._saved = merged
            self._saved_at = self._clock()
            self._own_saved_id = own_id
            self._own_saved = own
            self._own_saved_unreadable = own_unreadable
            self._own_saved_gen = seen
            return merged

    def load_own_saved(self) -> SavedBook:
        """Solo las guardadas del archivo PROPIO de este dispositivo.

        `save_saved` solo cambia este archivo: quien completa trabajo tiene que
        mirar aqui (el merge trae tambien lo de otros dispositivos, que no puede
        guardar).
        """
        with self._saved_lock:
            self.load_saved()
            return SavedBook(songs=dict(self._own_saved.songs))

    #: Cada escritura del libro sube el archivo entero: quien escribe a menudo
    #: (el completado de importaciones) agrupa mas.
    costly_writes = True

    def save_saved(self, change: Callable[[SavedBook], None]) -> SavedBook:
        """Aplica `change` al archivo PROPIO y lo sube (crear o reemplazar).

        Un solo escritor por archivo, como el indice: no hace falta escritura
        condicional. Despues mergea el resultado en la vista en memoria.
        """
        with self._saved_lock:
            self.load_saved()
            if (self._own_saved_unreadable or self._own_saved_gen
                    != _own_write_gen(self._own_saved_name())):
                # Un corte de red pasajero (se reintenta una vez antes de
                # rendirse), u otro adapter escribio el archivo propio.
                self.load_saved(force=True)
            if self._own_saved_unreadable:
                raise RuntimeError(
                    f"no se pudieron leer {self._own_saved_name()}: "
                    "no se sobrescribe")
            own = SavedBook(songs=dict(self._own_saved.songs))
            change(own)
            body = own.to_bytes()
            self._own_saved_id = self._store_small(
                self._own_saved_name(), body, self._own_saved_id)
            self._own_saved = own
            self._own_saved_gen = _own_write_gen(self._own_saved_name())
            # Lo recien escrito gana los empates de `updated_at` contra la copia
            # que ya estaba en memoria (el reloj de Windows tiene poca precision).
            self._saved = own.merge(self._saved or SavedBook())
            self._saved_at = self._clock()
            return self._saved

    # ----------------------------------------------------------------- imagenes
    def _own_art_name(self) -> str:
        return f"{ART_PREFIX}{self.device_id}.json"

    def load_art(self, force: bool = False) -> ArtBook:
        """Merge de todos los `art-*.json`, con el mismo TTL del indice.

        Un archivo que no parsea se saltea y se loguea, y se recuerda si era el
        PROPIO: escribir encima perderia las imagenes del usuario.
        """
        with self._art_lock:
            if (not force and self._art is not None
                    and (self._clock() - self._art_at) < INDEX_TTL):
                return self._art
            seen = _own_write_gen(self._own_art_name())
            merged = ArtBook()
            own = ArtBook()
            own_id: str | None = None
            own_unreadable = False
            files = [rf for rf in self._list_small(ART_PREFIX, fresh=force)
                     if rf.name.startswith(ART_PREFIX)]
            blobs = self._read_many(files)
            for rf in files:
                remote_id, name = rf.remote_id, rf.name
                try:
                    parsed = self._parse_small(rf, blobs[remote_id],
                                               ArtBook.from_bytes)
                except (httpx.HTTPError, ArtFormatError) as exc:
                    log.warning("imagenes ilegibles %s: %s", name, exc)
                    if name == self._own_art_name():
                        own_id = remote_id
                        own_unreadable = True
                    continue
                merged = merged.merge(parsed)
                if name == self._own_art_name():
                    # Duplicados ya existentes (X44): el libro PROPIO es el
                    # merge de todos, no el ultimo leido. No se borra ninguno.
                    own = parsed if own_id is None else own.merge(parsed)
                    own_id = remote_id
            self._art = merged
            self._art_at = self._clock()
            self._own_art_id = own_id
            self._own_art = own
            self._own_art_unreadable = own_unreadable
            self._own_art_gen = seen
            return merged

    def save_art(self, change: Callable[[ArtBook], None]) -> ArtBook:
        """Aplica `change` al archivo PROPIO y lo sube (crear o reemplazar).

        Un solo escritor por archivo, como saved: no hace falta escritura
        condicional. Despues mergea el resultado en la vista en memoria.
        """
        with self._art_lock:
            self.load_art()
            if (self._own_art_unreadable or self._own_art_gen
                    != _own_write_gen(self._own_art_name())):
                # Un corte de red pasajero (se reintenta una vez antes de
                # rendirse), u otro adapter escribio el archivo propio.
                self.load_art(force=True)
            if self._own_art_unreadable:
                raise RuntimeError(
                    f"no se pudieron leer {self._own_art_name()}: "
                    "no se sobrescribe")
            own = ArtBook(records=dict(self._own_art.records))
            change(own)
            body = own.to_bytes()
            self._own_art_id = self._store_small(
                self._own_art_name(), body, self._own_art_id)
            self._own_art = own
            self._own_art_gen = _own_write_gen(self._own_art_name())
            # Lo recien escrito gana los empates de `updated_at` contra la copia
            # que ya estaba en memoria (el reloj de Windows tiene poca precision).
            self._art = own.merge(self._art or ArtBook())
            self._art_at = self._clock()
            return self._art

    # ------------------------------------------------------------------ listens
    def _listens_device(self) -> str:
        return self.device_id

    def _listens_list(self) -> list[tuple[str, str]]:
        """`(remote_id, name)` de los mensuales y agregados de escucha."""
        return [(rf.remote_id, rf.name)
                for rf in self._list_small(MONTH_PREFIX, AGG_PREFIX)]

    def _listens_read(self, ref: str) -> bytes:
        return self._read_small(ref)

    def _listens_write(self, name: str, data: bytes,
                       ref: str | None = None) -> str:
        ref = self._store_small(name, data, ref)
        self._listens_refs[name] = ref
        return ref

    def _ref_alive(self, ref: str) -> bool:
        """Hook: `ref` sigue en la carpeta de la biblioteca (red)."""
        return False

    def _listens_delete(self, ref: str) -> None:
        self._trash(ref)
        self._forget_small(ref)

    #: Reemplazable en los tests.
    _listens_new_timer = staticmethod(threading.Timer)

    def append_listens(self, events: list[dict],
                       now: float | None = None) -> int:
        """Anota las escuchas en disco (con `fsync`) y las deja por subir.

        Subir en cada cancion mandaba el agregado entero cada vez. Otro
        dispositivo las ve cuando suben: ver `_listens_plan`. Si no se pueden
        anotar (disco lleno), se suben en el acto, como el adapter local. Un
        lote vacio es el aviso de que se dejo de escuchar: sube lo pendiente.
        """
        clean = [validate_event(event) for event in events]
        if not clean:
            self._listens_rest()
            return 0
        stamped = [{**event, "dev": self.device_id} for event in clean]
        try:
            self._listens_log.append(self._listens_mark, stamped)
        except OSError as exc:
            log.warning("no se pudieron anotar las escuchas: %s", exc)
            self.flush_listens(now, extra=stamped)
            return len(clean)
        self._listens_learn()
        self._listens_plan()
        return len(clean)

    def _listens_account(self) -> str | None:
        """Hook: id de la cuenta del token de ahora (red). None = no lo da."""
        return None

    def _listens_learn(self) -> None:
        """Deja anotado, una vez por inicio de sesion, de que cuenta es su
        marca: sin eso, lo anotado no se podria reconocer tras reconectar. Con
        las escuchas ya en disco; sin red se reintenta al subir."""
        if (self._listens_asked
                or self._listens_mark in self._listens_log.owners()):
            return
        self._listens_asked = True
        try:
            account = self._listens_account()
        except Exception as exc:
            log.info("aun no se sabe de que cuenta son las escuchas: %s", exc)
            return
        # Si mientras se preguntaba entro otra cuenta, el id no es de la marca.
        if account and account_mark() == self._listens_mark:
            self._listens_log.remember(self._listens_mark, account)

    def flush_listens(self, now: float | None = None,
                      extra: list[dict] | None = None) -> None:
        """Sube YA las escuchas pendientes de esta cuenta. Sin ellas, sin red.

        Solo sube lo que se puede probar que es de ella: anotado con una marca
        de la misma cuenta. Sin id de cuenta, solo lo de la marca de ahora. El
        resto se queda en disco. La carpeta es la que se use hoy: si la de
        antes se borro, van a la nueva.
        """
        with self._listens_lock(), file_lock(
                self._listens_log.flush_lock_path):
            pending = self._listens_log.read()
            if not pending and not extra:
                return
            try:
                account = self._listens_account()
            except httpx.HTTPError as exc:
                # La nube no da el id (negado, limite, caida, lento): queda la
                # regla de la marca, que no deja todo sin subir. Sin red fallan
                # las llamadas de abajo y se reintenta; sin token, ya.
                if (isinstance(exc, httpx.HTTPStatusError)
                        and exc.response.status_code == 401):
                    raise
                account = None
            if account:
                self._listens_log.remember(self._listens_mark, account)
                owners = self._listens_log.owners()
                owners.setdefault(self._listens_mark, account)
                mine = {mark for mark, _ in pending
                        if owners.get(mark) == account}
                ours = owners[self._listens_mark] == account
            else:
                mine, ours = {self._listens_mark}, True
            if extra and not ours:
                raise AccountChanged("el token ya es de otra cuenta")
            events = [event for mark, event in pending if mark in mine]
            events += extra or []
            if not events:
                return
            files = {rf.name: rf.remote_id for rf in self._list_small(
                MONTH_PREFIX, AGG_PREFIX, fresh=True)}
            # Un listado atrasado puede no traer lo recien creado: crearlo de
            # nuevo lo duplicaria y contaria dos veces.
            for name, ref in list(self._listens_refs.items()):
                if name not in files and self._ref_alive(ref):
                    files[name] = ref
            stamp = int(now if now is not None else time.time())
            self._listens_target = self._library_id()
            try:
                self._sync_listens(files, events, stamp)
            finally:
                self._listens_target = None
            self._listens_since = None
            try:
                self._listens_log.remove(mine, {event_id(e) for e in events})
            except OSError as exc:
                # Se vuelven a mandar la proxima vez, sin contarse dos veces.
                log.warning("no se pudo vaciar lo ya subido: %s", exc)

    def _listens_pending_events(self) -> list[dict]:
        try:
            pending = self._listens_log.read()
        except OSError as exc:
            log.warning("no se pudieron leer las escuchas pendientes: %s", exc)
            return []
        owners = self._listens_log.owners()
        account = owners.get(self._listens_mark)
        return [event for mark, event in pending
                if mark == self._listens_mark
                or (account and owners.get(mark) == account)]

    def _listens_rest(self) -> None:
        """Se dejo de escuchar (pausa larga, app oculta): lo pendiente sube ya,
        salvo que se este esperando para reintentar."""
        if self._listens_log.path.is_file():
            self._listens_arm(self._listens_backoff(self._clock()))

    def _listens_plan(self) -> None:
        """Cuando subir: con `LISTENS_FLUSH_EVERY` eventos, `LISTENS_IDLE_S`
        despues de la ultima escucha o `LISTENS_MAX_AGE_S` despues de la mas
        vieja. Ademas suben al arrancar, al apagar y antes de cambiar de cuenta.
        """
        try:
            count = sum(mark == self._listens_mark
                        for mark, _ in self._listens_log.read())
        except OSError:
            count = LISTENS_FLUSH_EVERY
        now = self._clock()
        if self._listens_since is None:
            self._listens_since = now
        delay = 0.0 if count >= LISTENS_FLUSH_EVERY else min(
            LISTENS_IDLE_S,
            max(0.0, self._listens_since + LISTENS_MAX_AGE_S - now))
        self._listens_arm(max(delay, self._listens_backoff(now)))

    def _listens_backoff(self, now: float) -> float:
        """Lo que falta para reintentar. Con tope: un reloj atrasado de golpe no
        deja las subidas paradas."""
        return min(max(0.0, self._listens_retry_at - now), LISTENS_RETRY_MAX_S)

    def _listens_arm(self, delay: float) -> None:
        """Un solo temporizador: el nuevo reemplaza al anterior."""
        with self._listens_timer_lock:
            if self._retired:
                return
            if self._listens_timer is not None:
                self._listens_timer.cancel()
            self._listens_timer = self._listens_new_timer(delay,
                                                          self._listens_due)
            self._listens_timer.daemon = True
            self._listens_timer.start()

    def _listens_due(self) -> None:
        """Lo que corre el temporizador."""
        if self._retired:
            return
        try:
            self.flush_listens()
        except Exception as exc:
            self._listens_fails += 1
            wait = min(LISTENS_RETRY_S * 2 ** min(self._listens_fails - 1, 16),
                       LISTENS_RETRY_MAX_S)
            if self._listens_fails == 1:  # una racha se avisa una sola vez
                log.warning("no se pudieron subir las escuchas: %s", exc)
            self._listens_retry_at = self._clock() + wait
            self._listens_arm(wait)
        else:
            self._listens_fails = 0
            self._listens_retry_at = 0.0

    # --------------------------------------------------------------- artistinfo
    def _artistinfo_device(self) -> str:
        return self.device_id

    def _artistinfo_list(self) -> list[tuple[str, str]]:
        """`(remote_id, name)` de las fichas de todos los dispositivos."""
        return [(rf.remote_id, rf.name)
                for rf in self._list_small(ARTISTINFO_PREFIX)]

    def _artistinfo_read(self, ref: str) -> bytes:
        return self._read_small(ref)

    def _artistinfo_write(self, name: str, data: bytes,
                          ref: str | None = None) -> str:
        return self._write_small(name, data, ref)

    # ----------------------------------------------------------------- discover
    def _discover_device(self) -> str:
        return self.device_id

    def _discover_list(self) -> list[tuple[str, str]]:
        """`(remote_id, name)` de los descartes de todos los dispositivos."""
        return [(rf.remote_id, rf.name)
                for rf in self._list_small(DISCOVER_PREFIX)]

    def _discover_read(self, ref: str) -> bytes:
        return self._read_small(ref)

    def _discover_write(self, name: str, data: bytes,
                        ref: str | None = None) -> str:
        return self._write_small(name, data, ref)

    # --------------------------------------------------------------------- made
    def _made_device(self) -> str:
        return self.device_id

    def _made_list(self) -> list[tuple[str, str]]:
        """`(remote_id, name)` de las semanas de todos los dispositivos."""
        return [(rf.remote_id, rf.name)
                for rf in self._list_small(MADE_PREFIX)]

    def _made_read(self, ref: str) -> bytes:
        return self._read_small(ref)

    def _made_write(self, name: str, data: bytes,
                    ref: str | None = None) -> str:
        return self._write_small(name, data, ref)

    # ----------------------------------------------------------------- fileinfo
    def _fileinfo_device(self) -> str:
        return self.device_id

    def _fileinfo_list(self) -> list[tuple[str, str]]:
        """`(remote_id, name)` de los registros de todos los dispositivos."""
        return [(rf.remote_id, rf.name)
                for rf in self._list_small(FILEINFO_PREFIX)]

    def _fileinfo_read(self, ref: str) -> bytes:
        return self._read_small(ref)

    def _fileinfo_write(self, name: str, data: bytes,
                        ref: str | None = None) -> str:
        return self._write_small(name, data, ref)

    # ----------------------------------------------------------------- silence
    def _silence_device(self) -> str:
        return self.device_id

    def _silence_list(self) -> list[tuple[str, str]]:
        """`(remote_id, name)` de los silencios de todos los dispositivos."""
        return [(rf.remote_id, rf.name)
                for rf in self._list_small(SILENCE_PREFIX)]

    def _silence_read(self, ref: str) -> bytes:
        return self._read_small(ref)

    def _silence_write(self, name: str, data: bytes,
                       ref: str | None = None) -> str:
        return self._write_small(name, data, ref)

    def _schedule_silence(self, key: str) -> None:
        """Encola el analisis del archivo QUE YA esta en la cache (de a uno,
        en un hilo de fondo): nunca bloquea al stream ni a la descarga que
        lo trajo, y nunca baja nada solo para analizarlo."""
        try:
            schedule_analysis(self, key)
        except Exception as exc:
            log.debug("no se pudo encolar el silencio de %s: %s", key, exc)

    def _schedule_silence_hit(self, key: str, entry: IndexEntry) -> None:
        """Mide tambien lo que ya estaba en la cache al sonar desde ella.

        Un archivo cacheado antes de esta version (o por un prefetch de
        otra sesion) suena directo de la cache, sin descarga que termine
        ni prefetch que lo encole: sin esto nunca se mediria. Una vez por
        proceso y revision, porque cada seek pasa por aca.
        """
        token = (entry.remote_id, entry.revision)
        seen = self.__dict__.setdefault("_silence_hits", set())
        if token in seen:
            return
        seen.add(token)
        self._schedule_silence(key)

    def _write_small(self, name: str, data: bytes,
                     ref: str | None = None) -> str:
        """Crea o reemplaza un archivo chico y devuelve su ref."""
        return self._store_small(name, data, ref)

    # ---------------------------------------------------------------------- puerto
    def list(self) -> list[StoredFile]:
        exts = {e.lower() for e in (*AUDIO_EXTS, *VIDEO_EXTS, *IMAGE_EXTS)}
        out: list[StoredFile] = []
        for entry in self._load_index().live():
            key = entry.key
            if any(part.startswith(".") for part in key.split("/")):
                continue
            if Path(key).suffix.lower() not in exts:
                continue
            out.append(StoredFile(key=key, size=entry.size,
                                  mtime=entry.updated_at,
                                  etag=entry.revision or None,
                                  duration=entry.duration,
                                  title=entry.title or None,
                                  artist=entry.artist or None,
                                  album=entry.album or None,
                                  track_no=entry.track_no,
                                  disc_no=entry.disc_no,
                                  album_id=entry.album_id))
        out.sort(key=lambda f: f.key)
        return out

    def stat(self, key: str, *, allow_force: bool = True) -> StoredFile:
        validate_key(key)
        entry = self._entry(key, allow_force=allow_force)
        if entry is None:
            raise FileNotFoundError(key)
        return StoredFile(key=key, size=entry.size, mtime=entry.updated_at,
                          etag=entry.revision or None, duration=entry.duration,
                          track_no=entry.track_no, disc_no=entry.disc_no,
                          album_id=entry.album_id)

    def open_range(self, key: str, start: int = 0,
                   end: int | None = None) -> Iterator[bytes]:
        """Bytes de `key` en `[start, end]`. `end` INCLUSIVO, como HTTP.

        Valida y confirma que existe ANTES de devolver el iterador (igual que el
        adapter local): el 404 no puede aparecer recien al leer el primer chunk.
        """
        validate_key(key)
        entry = self._entry(key)
        if entry is None:
            raise FileNotFoundError(key)
        size = entry.size
        start = max(0, start)
        if end is not None and end >= size:
            end = size - 1
        n = size - start if end is None else end - start + 1
        n = max(0, n)
        if (n > 0 and self.covers is not None and entry.remote_id
                and entry.revision and 0 < entry.size <= MAX_COVER_BYTES
                and Path(entry.key).suffix.lower() in IMAGE_EXTS):
            return self._open_cover(entry, start, n)
        if n > 0 and self.cache is not None and entry.remote_id:
            cached = self.cache.get(entry.remote_id, entry.revision)
            if cached is not None:
                self._schedule_silence_hit(key, entry)
                return _read_path(cached, start, n)
            return self._open_shared(entry, start, n)
        return self._open_stream(entry, start, n)

    def _open_cover(self, entry: IndexEntry, start: int,
                    n: int) -> Iterator[bytes]:
        """Una portada: de disco, o bajada ENTERA y guardada para la proxima."""
        data = self.covers.get(entry.remote_id, entry.revision, entry.size)
        if data is None:
            data = b"".join(self._open_stream(entry, 0, entry.size))
            if len(data) == entry.size:
                self.covers.put(entry.remote_id, entry.revision, data)
        return iter((data[start:start + n],))

    # ------------------------------------------------- descargas compartidas
    def _cached_or_remote(self, entry: IndexEntry, start: int,
                          n: int) -> Iterator[bytes]:
        cached = self.cache.get(entry.remote_id, entry.revision)
        if cached is not None:
            return _read_path(cached, start, n)
        return self._open_stream(entry, start, n)

    def _open_shared(self, entry: IndexEntry, start: int,
                     n: int) -> Iterator[bytes]:
        """Un rango que no esta en cache, sumandose a la descarga en curso.

        Sin descarga en curso, un pedido del audio ENTERO abre una (queda en la
        cache); un rango suelto o un video van directo a la nube. Igual que
        `_open_stream`, los errores salen ANTES de devolver el cuerpo.
        """
        token = (entry.remote_id, entry.revision)
        cond = self._downloads_cond
        mine = joined = None
        with cond:
            running = self._downloads.get(token)
            if running is None:
                if (start == 0 and n == entry.size
                        and Path(entry.key).suffix.lower() in AUDIO_EXTS):
                    mine = self._downloads[token] = _Download(entry, held=False)
            elif start <= running.size + WAIT_AHEAD:
                while not running.opened:
                    cond.wait()
                if running.refused:
                    # Quien conecto agoto los reintentos: Drive esta mal, y
                    # repetir otra tanda por cada pedido que esperaba solo
                    # alarga la espera. Falla igual que el primero.
                    raise running.error
                if not running.done:
                    joined = running
                    self._reserve(joined)
        if joined is not None:
            body = self._attach(joined, start, n)
            if body is not None:
                return body
        if mine is None:
            return self._cached_or_remote(entry, start, n)
        return self._start_shared(token, mine, start, n)

    def _start_shared(self, token: tuple[str, str], download: _Download,
                      start: int, n: int) -> Iterator[bytes]:
        """Arranca la bajada recien registrada y devuelve su primer lector.

        Pase lo que pase, no queda registrada sin nadie que la termine: colgaria
        todos los plays siguientes de ese archivo.
        """
        entry = download.entry
        opened = body = None
        try:
            # Pudo terminar otra entre el vistazo a la cache y el registro.
            cached = self.cache.has(*token)
            if not cached:
                opened = self._open_download(token, download)
                with self._downloads_cond:
                    self._reserve(download)
                body = self._attach(download, start, n)
                threading.Thread(target=self._pump,
                                 args=(token, download, *opened),
                                 name="drive-download", daemon=True).start()
        except BaseException as exc:
            try:
                if body is not None:
                    body.close()
                if opened is not None:
                    out, stream, _resp = opened
                    out.close()
                    stream.__exit__(None, None, None)
            finally:
                self._finish_download(token, download, exc)
            if opened is None and isinstance(exc, OSError):
                # No se pudo escribir el temporal: se sirve sin guardar.
                return self._open_stream(entry, start, n)
            raise
        if cached:
            self._finish_download(token, download)
            return self._cached_or_remote(entry, start, n)
        return body if body is not None else self._open_stream(entry, start, n)

    def _reserve(self, download: _Download) -> None:
        """Cuenta un lector mas, que impide borrar el temporal antes de que lo
        abra. Con `_downloads_cond` tomado."""
        download.readers += 1
        download.asked = time.monotonic()

    def _attach(self, download: _Download, start: int,
                n: int) -> _SharedBody | None:
        """El cuerpo de un lugar ya reservado; si no abre, lo suelta. Sin el
        lock: abrir el temporal puede tardar."""
        try:
            body = _SharedBody(self, download, start, n)
        except BaseException as exc:
            self._detach(download)
            if isinstance(exc, OSError):
                return None
            raise
        with self._downloads_cond:
            download.files.add(body._file)
        return body

    def _detach(self, download: _Download, file=None) -> None:
        with self._downloads_cond:
            download.files.discard(file)
            download.readers -= 1
            if not download.readers:
                download.idle_since = time.monotonic()
                self._downloads_cond.notify_all()
            temp = self._unused_temp(download)
        _unlink_temp(temp)

    def _unused_temp(self, download: _Download) -> Path | None:
        """El temporal, si ya nadie lo escribe ni lo va a leer. Con
        `_downloads_cond` tomado; se borra despues de soltarlo."""
        if download.done and (download.abandoned or not download.readers):
            return download.path
        return None

    def _open_download(self, token: tuple[str, str], download: _Download):
        """Crea el temporal y pide el archivo entero. Devuelve lo que `_pump`
        necesita; si falla, la descarga queda cerrada y nadie la espera."""
        out = None
        asked = False
        try:
            fd, tmp = tempfile.mkstemp(dir=self.cache.root,
                                       prefix=".prefetch-", suffix=".tmp")
            download.path = Path(tmp)
            out = os.fdopen(fd, "wb")
            asked = True
            stream = self._stream_whole(download.entry)
            resp = stream.__enter__()
        except BaseException as exc:
            if out is not None:
                out.close()
            # Solo un fallo de la nube (no del temporal local) y que sea un
            # error de verdad, no una interrupcion, lo heredan los que esperan.
            download.refused = asked and isinstance(exc, Exception)
            self._finish_download(token, download, exc)
            raise
        with self._downloads_cond:
            download.opened = True
            self._downloads_cond.notify_all()
        return out, stream, resp

    def _pump(self, token: tuple[str, str], download: _Download, out,
              stream, resp: httpx.Response) -> None:
        """Baja al temporal avisando cada trozo y guarda el archivo en la cache.

        No levanta: el resultado queda en `download.error`.
        """
        entry = download.entry
        cond = self._downloads_cond
        error: BaseException | None = None
        try:
            try:
                # El cuerpo se escribe a disco a medida que llega: nada de
                # juntar el archivo entero en memoria.
                with out:
                    for chunk in resp.iter_bytes():
                        out.write(chunk)
                        out.flush()
                        with cond:
                            download.size += len(chunk)
                            cond.notify_all()
                            if not self._wait_demand(token, download):
                                error = RuntimeError("descarga abandonada")
                                break
            finally:
                stream.__exit__(None, None, None)
            if error is None:
                if download.size < entry.size:
                    raise httpx.ReadError("la descarga llego incompleta")
                self.cache.put(entry.remote_id, entry.revision, download.path,
                               _ext_of(entry.key))
                # El archivo entero ya esta en la cache (lo bajo un stream o
                # un prefetch): es el momento de medir su silencio de borde,
                # en el hilo de fondo y de a uno, sin frenar este cierre.
                self._schedule_silence(entry.key)
        except BaseException as exc:
            error = exc
            log.warning("descarga de %s fallo: %s: %s", entry.key,
                        type(exc).__name__, exc)
        self._finish_download(token, download, error)

    def _wait_demand(self, token: tuple[str, str],
                     download: _Download) -> bool:
        """Frena la bajada hasta que haga falta mas. Con `_downloads_cond`
        tomado; False si quedo abandonada."""
        parked = time.monotonic()
        while (not download.held and download.want < download.size
                and download.size < download.entry.size):
            now = time.monotonic()
            wait = max(parked, download.asked) + self.abandon_stall - now
            if not download.readers:
                wait = min(wait,
                           download.idle_since + self.abandon_grace - now)
            if wait <= 0:
                # Se saca bajo el mismo lock: nadie mas entra.
                del self._downloads[token]
                download.abandoned = True
                return False
            self._downloads_cond.wait(wait)
        return True

    def _finish_download(self, token: tuple[str, str], download: _Download,
                         error: BaseException | None = None) -> None:
        with self._downloads_cond:
            download.error = error
            download.done = download.opened = True
            if self._downloads.get(token) is download:
                del self._downloads[token]
            # Los lectores quietos de una abandonada no van a cerrar el suyo.
            idle = download.files.copy() if download.abandoned else ()
            temp = self._unused_temp(download)
            self._downloads_cond.notify_all()
        for file in idle:
            file.close()
        _unlink_temp(temp)

    def prefetch(self, key: str) -> bool:
        """Baja `key` ENTERO a la cache, SIN pinnearlo: adelanto del proximo tema.

        La UI lo pide al empezar un tema para que el siguiente arranque de la
        cache en vez de la red (auto-advance). El archivo queda unpinned, asi que
        el LRU puede sacarlo: es un adelanto, no algo que el usuario pidio.

        Devuelve False si no hay cache, la clave no esta en el indice o la
        entrada no tiene `remote_id`; True si ya estaba en cache o si termino de
        bajarlo. Si un stream ya lo esta bajando, espera a esa descarga (y evita
        que se corte), y si falla lo intenta una vez por su cuenta; si ya la
        espera otro prefetch, devuelve False enseguida. Las excepciones salen al
        llamador: la ruta las loguea.
        """
        validate_key(key)
        cache = self.cache
        if cache is None:
            return False
        entry = self._entry(key)
        if entry is None or not entry.remote_id:
            return False
        remote_id, revision = entry.remote_id, entry.revision
        if cache.has(remote_id, revision):
            self._schedule_silence(key)
            return True
        token = (remote_id, revision)
        cond = self._downloads_cond
        for retried in (False, True):
            with cond:
                download = self._downloads.get(token)
                mine = download is None
                if mine:
                    download = self._downloads[token] = _Download(entry,
                                                                  held=True)
                elif download.held:
                    return False
                else:
                    download.held = True
                    cond.notify_all()
                    while not download.done:
                        cond.wait()
            if mine:
                try:
                    if cache.has(*token):
                        self._finish_download(token, download)
                        self._schedule_silence(key)
                        return True
                    opened = self._open_download(token, download)
                except BaseException as exc:
                    self._finish_download(token, download, exc)
                    raise
                self._pump(token, download, *opened)
            if download.error is None:
                self._schedule_silence(key)
                return True
            if mine or retried or download.refused:
                break
        raise download.error

    def put_file(self, key: str, src: Path) -> StoredFile:
        """Sube `src` a `key` y lo BORRA (el puerto MUEVE)."""
        return self.put_files([(key, src)])[0]

    def put_files(self, items: list[tuple[str, Path]], *,
                  journal: bool = False,
                  fileinfo: tuple[str, dict] | None = None,
                  on_bytes: Callable[[int, int], None] | None = None
                  ) -> list[StoredFile]:
        """Sube varios archivos y los indexa con UNA sola escritura del indice.

        Cada descarga trae el audio y sus dos portadas: el indice propio se
        reescribe entero en cada `put_file`, asi que tres escrituras costarian
        tres veces el indice. Si uno falla, lo que ya se subio SI se indexa y
        despues se levanta el error. Cada `src` se BORRA al terminar.

        - `journal=True`: el registro va al journal local (una linea), no a
          una re-subida del indice entero.
        - `fileinfo`: el veredicto se escribe EN EL MISMO lote de hilos, en
          paralelo con el audio y las portadas, en vez de ser una segunda
          request serial justo despues.
        - `on_bytes(done, total)`: progreso de la fase de subida, para que la
          barra no se congele en 100 % durante el PUT mas largo. Se llama
          antes y despues de cada archivo y por cada bloque que manda el
          proveedor (`done` no retrocede, ni con reintentos); si levanta
          `UploadCancelled`, no se
          empieza ninguna subida mas, lo nuevo que ya subio va a la papelera
          sin indexarse y se levanta `UploadCancelled`. Lo que piso un archivo
          que ya estaba (o no se pudo borrar) si se indexa: la nube ya lo
          tiene. El ultimo aviso, justo antes de indexar, es el punto de no
          retorno. Una subida ya empezada no se interrumpe por una cancelacion.

        Si la cuenta se deja (`account_left`), no se empieza ninguna subida, la
        que avisa su avance se corta en el bloque siguiente y la llamada
        levanta `AccountChanged`. Lo que ya habia subido queda anotado en su
        biblioteca.
        """
        self.check_account()
        for key, _src in items:
            validate_key(key)
        total = 0
        for _key, raw_src in items:
            try:
                total += Path(raw_src).stat().st_size
            except OSError:
                pass
        progreso = [0]
        progreso_lock = threading.Lock()
        cortada = threading.Event()

        def _notify(done: int) -> None:
            if on_bytes is None or cortada.is_set():
                return
            try:
                on_bytes(done, total)
            except UploadCancelled:
                cortada.set()
            except Exception as exc:  # el progreso nunca tumba la subida
                log.debug("on_bytes fallo: %s", exc)

        def _save_info() -> None:
            if fileinfo is None or cortada.is_set():
                return
            try:
                self.save_fileinfo(*fileinfo)
            except Exception as exc:
                # Best effort, como `record_download`: el archivo ya esta subido.
                log.warning("no se pudo guardar el veredicto: %s", exc)

        def _prepare(item: tuple[str, Path]
                    ) -> "tuple[IndexEntry, IndexEntry | None, Path] | Exception":
            key, raw_src = item
            try:
                src = Path(raw_src)
                size = src.stat().st_size
                ext = _ext_of(key)
                # Un jpg no tiene tags que leer (y mutagen no lo parsea): se
                # sube con la metadata vacia. El video si se intenta; si
                # mutagen falla, queda vacia.
                if Path(key).suffix.lower() in IMAGE_EXTS:
                    title = artist = album = ""
                    duration: float | None = None
                    track_no: int | None = None
                    disc_no: int | None = None
                    album_id: str | None = None
                else:
                    (title, artist, album, duration,
                     track_no, disc_no, album_id) = _read_tags(src)
                # Para escribir si se espera una relectura en curso: otro
                # dispositivo pudo reemplazar el archivo que se va a pisar.
                with self._index_lock:
                    existing = self._entry(key, allow_force=False)
                existing_id = existing.remote_id if existing is not None else None
                with progreso_lock:
                    _notify(progreso[0])
                if cortada.is_set():
                    return UploadCancelled()
                enviado = [0]

                def _bloque(sent: int) -> None:
                    # Levantar aqui aborta el envio en curso.
                    self.check_account()
                    # Un reintento vuelve a mandar desde atras: no se descuenta.
                    with progreso_lock:
                        if sent > enviado[0]:
                            progreso[0] += sent - enviado[0]
                            enviado[0] = sent
                            _notify(progreso[0])

                self.check_account()
                remote_id, revision = self._upload(
                    key, src, size, _mime_of(key), existing_id,
                    None if on_bytes is None else _bloque)
                with progreso_lock:
                    progreso[0] += size - enviado[0]
                    _notify(progreso[0])
            except Exception as exc:
                return exc
            entry = IndexEntry(key=key, remote_id=remote_id, revision=revision,
                               title=title, artist=artist, album=album,
                               duration=duration, size=size, format=ext,
                               updated_at=self._clock(), track_no=track_no,
                               disc_no=disc_no, album_id=album_id)
            return entry, existing, src

        # Un fallo de un archivo no frena a los demas (igual que `_read_many` y
        # `_trash_keys`): cada uno es independiente, asi que se intentan todos
        # y se indexa lo que salio bien. El primer error encontrado es el que
        # se levanta al final.
        futuro_info = None
        if len(items) > 1 or fileinfo is not None:
            workers = min(SMALL_FILE_WORKERS, max(1, len(items)))
            with ThreadPoolExecutor(max_workers=workers,
                                    thread_name_prefix="put-files") as pool:
                futures = [pool.submit(_prepare, item) for item in items]
                if fileinfo is not None:
                    futuro_info = pool.submit(_save_info)
                results = [f.result() for f in futures]
                if futuro_info is not None:
                    futuro_info.result()
        else:
            results = [_prepare(item) for item in items]
        _notify(total)

        prepared: list[tuple[IndexEntry, IndexEntry | None, Path]] = []
        failure: Exception | None = None
        for result in results:
            if isinstance(result, Exception):
                if failure is None:
                    failure = result
                continue
            prepared.append(result)

        if cortada.is_set():
            # La cancelacion gana a cualquier fallo de subida.
            failure = UploadCancelled()
            quedan: list[tuple[IndexEntry, IndexEntry | None, Path]] = []
            for entry, existing, src in prepared:
                if existing is None:
                    try:
                        self._trash(entry.remote_id)
                        continue
                    except Exception as exc:
                        # Mejor en la biblioteca, donde se puede borrar, que
                        # huerfano en la nube.
                        log.warning("no se pudo borrar %s al cancelar: %s",
                                    entry.key, exc)
                quedan.append((entry, existing, src))
            prepared = quedan

        mtimes: dict[str, float] = {}
        if prepared:
            # La carpeta en que quedo el audio (una subida con el id viejo pudo
            # pasar a la nueva por un 404, asi que se lee DESPUES de subir): si
            # cambia antes de anotarlo, las lineas no son de la biblioteca
            # nueva (`_park_changes`).
            library = self._library_id()

            def change(index: LibraryIndex) -> None:
                for entry, _existing, _src in prepared:
                    index.upsert(entry)

            written = self._write_own(change, journal=journal,
                                      library=library)
            # La subida relee el journal y puede adelantar la hora: la mtime
            # es la que dan `stat()` y `list()`. Sin vista (anotado en el
            # diario de otra biblioteca), la de la propia entrada.
            with self._index_lock:
                vista = self._index.entries if self._index is not None else {}
                for entry, _existing, _src in prepared:
                    mtimes[entry.key] = vista.get(
                        entry.key, written.entries[entry.key]).updated_at

        out: list[StoredFile] = []
        for entry, existing, src in prepared:
            image = Path(entry.key).suffix.lower() in IMAGE_EXTS
            if self.cache is not None and not image:
                if existing is not None and existing.revision != entry.revision:
                    # La revision vieja ya no es lo que el usuario tiene: puede salir.
                    self.cache.unpin(existing.remote_id, existing.revision)
                # El usuario lo bajo a proposito: se guarda y se pinea antes de
                # soltar el temporal (ADR 0002, seccion 7). Las portadas no: son
                # chicas y se piden por rango como cualquier otro archivo.
                self.cache.put(entry.remote_id, entry.revision, src,
                               entry.format)
                self.cache.pin(entry.remote_id, entry.revision)
            src.unlink()
            out.append(StoredFile(key=entry.key, size=entry.size,
                                  mtime=mtimes[entry.key],
                                  etag=entry.revision,
                                  duration=entry.duration))
        # La cuenta se dejo mientras subia: no cuenta como hecho, aunque los
        # bytes llegaran. La cancelacion sigue ganando.
        if not cortada.is_set():
            self.check_account()
        if failure is not None:
            raise failure
        return out

    def delete(self, key: str) -> None:
        failed = self.delete_files([key])
        if key in failed:
            raise failed[key]

    def delete_files(self, keys: list[str],
                     followers: dict[str, list[str]] | None = None, *,
                     journal: bool = False,
                     ) -> dict[str, Exception]:
        """Manda varios archivos a la papelera con UNA sola escritura del indice.

        El indice propio se reescribe entero en cada cambio: borrar un tema y sus
        dos portadas de a uno lo subia tres veces (en Drive, 1,6 s cada vez).
        `followers` son los archivos que van detras de cada clave (sus portadas):
        solo se borran si la clave se borro o ya no estaba, asi un tema que falla
        conserva su portada. Las papeleras de cada tanda van en paralelo.
        Devuelve el error de cada clave, o seguidor, que no se borro; uno que no
        estaba vuelve como FileNotFoundError, y el seguidor de una clave que
        fallo no aparece (no se intento). Si falla la escritura del indice, se
        levanta: lo ya enviado a la papelera queda ahi.

        Con `journal=True` las lapidas van al journal local (en disco al volver)
        y el indice se sube despues: quien llama avisa al compactador
        (`downloads.compact_when_due`). Con el journal sin leer o sin escribir
        se sube antes de volver, como sin el.
        """
        followers = followers or {}
        every = [*keys, *(f for key in keys for f in followers.get(key, ()))]
        for key in every:
            validate_key(key)
        index = self._load_index()
        if any(key not in index.entries for key in every):
            index = self._load_index(force=True)
        # Las claves son de la biblioteca de ESTE indice, y se lee antes de
        # mandar a la papelera: si la carpeta se recrea mientras, la lapida no
        # es de la nueva (`_park_changes`). Se borra en la vieja por id.
        library = self._journal_library
        failed: dict[str, Exception] = {}
        gone = self._trash_keys(index, keys, failed)
        after = [f for key in keys
                 if key not in failed or isinstance(failed[key], FileNotFoundError)
                 for f in followers.get(key, ())]
        gone += self._trash_keys(index, after, failed)

        if gone:
            now = self._clock()

            def change(own: LibraryIndex) -> None:
                for entry in gone:
                    own.remove(entry.key, now)

            # Sin poder leerlo no se sabe que lineas hay: se sube ya.
            journal = journal and self._journal.snapshot()[0] is not None
            self._write_own(change, journal=journal, library=library)
            if journal:
                with self._index_lock:
                    self._deletes_noted += 1
            if self.cache is not None:
                for entry in gone:
                    self.cache.unpin(entry.remote_id, entry.revision)
        return failed

    def _trash_keys(self, index: LibraryIndex, keys: list[str],
                    failed: dict[str, Exception]) -> list[IndexEntry]:
        """Papelera en paralelo de las claves vivas; anota los fallos en `failed`."""
        entries: list[IndexEntry] = []
        for key in keys:
            entry = index.entries.get(key)
            if entry is None or entry.deleted:
                failed[key] = FileNotFoundError(key)
            else:
                entries.append(entry)

        def trash(entry: IndexEntry) -> Exception | None:
            try:
                self._trash(entry.remote_id)
            except Exception as exc:
                return exc
            return None

        if len(entries) > 1:
            workers = min(SMALL_FILE_WORKERS, len(entries))
            with ThreadPoolExecutor(max_workers=workers,
                                    thread_name_prefix="trash") as pool:
                results = list(pool.map(trash, entries))
        else:
            results = [trash(entry) for entry in entries]
        gone: list[IndexEntry] = []
        for entry, exc in zip(entries, results):
            if exc is None:
                gone.append(entry)
            else:
                failed[entry.key] = exc
        return gone

    def quota(self) -> dict:
        """Espacio de la cuenta: `{limit, usage, app}` en bytes.

        `limit` es None en cuentas sin tope. `usage` es todo lo de la cuenta
        (el proveedor suele compartirlo entre sus servicios); `app` es lo que
        ocupa la biblioteca de Spitifo, sumado desde el indice sin otra llamada.
        `_quota_remote` (red) y `self.list()` (puede ser red, si el indice
        esta vencido) no dependen una de la otra: van en paralelo.
        """
        with self._lock:
            if self._quota_cache is not None and (
                    self._clock() - self._quota_cache_at) < QUOTA_TTL:
                return dict(self._quota_cache)
        with ThreadPoolExecutor(max_workers=2,
                                thread_name_prefix="quota") as pool:
            remote_future = pool.submit(self._quota_remote)
            app_future = pool.submit(lambda: sum(f.size for f in self.list()))
            limit, usage = remote_future.result()
            app = app_future.result()
        quota = {"limit": limit, "usage": usage, "app": app}
        with self._lock:
            self._quota_cache = quota
            self._quota_cache_at = self._clock()
        return dict(quota)

    def flush_all(self) -> None:
        """Sube YA cualquier cambio del indice o escucha que haya quedado sin
        subir.

        Para el apagado de la app y antes de cambiar de cuenta o de
        almacenamiento: `batch_index_writes` ya sube solo al salir de su bloque,
        pero esto es la red de seguridad si algo quedo a medio terminar (p. ej.
        el proceso no llego a salir del bloque).
        """
        try:
            self.flush_index()
            # Es el ultimo momento para que el indice de la nube no se quede sin
            # los cambios que ya tiene el journal local.
            if self._journal.stats()["pending"]:
                self.compact_index_journal()
        finally:
            self.flush_listens()

    # -------------------------------------------------------------------- hooks
    # Lo unico que cambia entre proveedores. Son chicos a proposito: el indice,
    # la cache, los reintentos y los rangos viven arriba, en esta misma clase.

    def _list_index_files(self) -> list[RemoteFile]:
        """Los `index-*.json` de la carpeta biblioteca."""
        return self._list_small(INDEX_PREFIX)

    def _list_small_files(self, prefixes: tuple[str, ...]) -> list[RemoteFile]:
        """`RemoteFile(remote_id, name, stamp)` de los archivos chicos con alguno
        de `prefixes`, en UNA request si el proveedor puede.

        `stamp` es la version que informa el proveedor (en Drive, `modifiedTime`
        + `version` + `size`): si no cambia, el contenido tampoco y se reusa la
        copia local. Los llamadores NO lo usan directo: pasan por `_list_small`.
        """
        raise NotImplementedError

    def _read_file(self, remote_id: str) -> bytes:
        """Bytes completos de un archivo chico del proveedor (el indice)."""
        raise NotImplementedError

    def _create_file(self, name: str, data: bytes) -> dict:
        """Crea un archivo chico en la carpeta biblioteca. Devuelve su metadata."""
        raise NotImplementedError

    def _replace_file(self, remote_id: str, data: bytes) -> dict:
        """Pisa el contenido de un archivo chico. Devuelve su metadata."""
        raise NotImplementedError

    def _stamp_of(self, meta: dict) -> str:
        """`stamp` de la metadata que devuelven `_create_file`/`_replace_file`.

        Tiene que coincidir con el que el listado da para ese mismo archivo.
        Vacio (el default) = no se guarda copia local de lo que escribimos.
        """
        return ""

    def _upload(self, key: str, src: Path, size: int, media_type: str,
                existing_remote_id: str | None,
                on_sent: Callable[[int], None] | None = None
                ) -> tuple[str, str]:
        """Sube `src` a `key` y devuelve `(remote_id, revision)`.

        `existing_remote_id` es el archivo que ya ocupa `key`, o None si es
        nuevo. `size` es el tamano de `src`: el proveedor decide con eso si
        sube de una o por partes. `on_sent(n)` avisa, mientras sube, que ya
        salieron `n` bytes de `src` (siempre menos que `size`: el total lo
        confirma el retorno). Solo levanta `AccountChanged`, y la subida se
        deja ahi.
        """
        raise NotImplementedError

    def _open_stream(self, entry: IndexEntry, start: int,
                     n: int) -> Iterator[bytes]:
        """Abre la descarga y devuelve el cuerpo YA como iterador de `n` bytes.

        La request sale antes de devolver: una credencial revocada o la nube
        caida tienen que levantar aca, cuando `/api/audio` todavia puede
        contestar 503/502. Si saliera recien al iterar, los headers del 206 ya se
        habrian mandado y solo quedaria cortar la conexion.
        """
        raise NotImplementedError

    def _stream_whole(self, entry: IndexEntry) -> ContextManager[httpx.Response]:
        """Context manager con la descarga ENTERA de `entry` (va a la cache).

        El proveedor lo arma con `contextlib.contextmanager`.
        """
        raise NotImplementedError

    def _trash(self, remote_id: str) -> None:
        """Manda el archivo a la papelera del proveedor."""
        raise NotImplementedError

    def _quota_remote(self) -> tuple[int | None, int]:
        """`(limit, usage)` de la cuenta en bytes. `limit` es None sin tope."""
        raise NotImplementedError

    def describe(self) -> str:
        """Etiqueta humana de donde vive la biblioteca (la muestra la UI)."""
        raise NotImplementedError
