"""Adapter de la biblioteca en el disco local. Es el de referencia.

Conserva el layout de carpetas de siempre: `<artista>/<artista> - <titulo>.<ext>`
relativo a `root`, que es exactamente lo que venia haciendo el downloader.
"""
from __future__ import annotations

import errno
import hashlib
import logging
import os
import secrets
import shutil
import tempfile
import threading
from pathlib import Path
from typing import Callable, Iterable, Iterator

from ..artistinfo import ARTISTINFO_PREFIX, ArtistInfoStorageMixin
from ..art import ART_DIR, ArtBook, ArtFormatError
from ..config import AUDIO_EXTS, IMAGE_EXTS, VIDEO_EXTS
from ..discover import DISCOVER_PREFIX, DiscoverStorageMixin
from ..fileinfo import FILEINFO_PREFIX, FileInfoStorageMixin
from ..listens import AGG_PREFIX, MONTH_PREFIX, ListensStorageMixin
from ..made_book import MADE_PREFIX, MadeStorageMixin
from ..playlists import PlaylistBook, PlaylistFormatError
from ..saved import SavedBook, SavedFormatError
from ..silence import SILENCE_PREFIX, SilenceStorageMixin
from . import InvalidKey, StoredFile, validate_key
from .adopt import adopt
from .media_cache import MediaCache

log = logging.getLogger(__name__)

#: Tamano de cada lectura de `open_range`. 64 KiB es lo que usa el downloader
#: para bajar y lo que acostumbra el streaming.
CHUNK = 64 * 1024
#: Lecturas de etiquetas a la vez en el primer escaneo. Abrir un archivo nuevo
#: cuesta ~5 ms en Windows (el antivirus lo revisa la primera vez) y casi todo
#: es espera: con 8 a la vez, 5.000 canciones bajan de ~26 s a ~2 s.
MEDIA_READERS = 8

#: Carpeta oculta con el estado propio del dispositivo (playlists). `list()` ya
#: salta los dot-dirs, asi que nunca aparece como biblioteca.
STATE_DIR = ".spitifo"
PLAYLISTS_FILE = "playlists.json"
SAVED_FILE = "library.json"
ART_FILE = "art.json"
#: Subcarpeta de `SPITIFO_STATE_DIR` para las miniaturas `<cancion>.jpg`.
#: Aparte del resto del estado y con ruta fija: Android la saca de la copia de
#: seguridad (res/xml/*backup*), que tiene tope de 25 MB para toda la app.
COVERS_DIR = "covers"
#: Id estable de este dispositivo. Se usa en los nombres de los archivos de
#: escucha, igual que el `device_id` del conector de nube.
DEVICE_ID_FILE = "device-id"
#: Duracion y etiquetas ya leidas, por clave: SQLite (`media_cache.py`), con
#: migracion unica del `media-cache.json` de las versiones anteriores.


def _device_id(directory: Path) -> str:
    """Id aleatorio persistido una sola vez en `directory/device-id`."""
    path = directory / DEVICE_ID_FILE
    try:
        value = path.read_text("utf-8").strip()
        if value:
            return value
    except OSError:
        pass
    value = secrets.token_hex(8)
    directory.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=directory, prefix=".device-", suffix=".tmp")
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


def _tag(audio, name: str) -> str | None:
    """Primer valor de una etiqueta de mutagen (en modo `easy`), o None."""
    try:
        value = audio.get(name)
    except Exception:
        return None
    if not value:
        return None
    text = str(value[0]).strip()
    return text or None


def _cross_device_error(exc: OSError) -> bool:
    # Windows: ERROR_NOT_SAME_DEVICE; POSIX: EXDEV.
    return exc.errno == errno.EXDEV or getattr(exc, "winerror", None) == 17


def _media_info(p: Path) -> tuple[float | None, str | None, str | None,
                                  str | None, int | None, int | None,
                                  str | None]:
    """Duracion, titulo, artista, album, track_no, disc_no y album_id.

    `list()` ya abria cada archivo con mutagen para la duracion; las etiquetas
    salen del mismo objeto, asi que no suman otra lectura del disco. `easy`
    unifica los nombres (ID3, MP4 y Vorbis responden a "artist"). Lo que no se
    pueda leer queda en None.
    """
    try:
        # tagkeys importa mutagen: aqui y no arriba, el arranque no lo carga.
        from mutagen import File as MFile
        from ..tagkeys import easy_album_id, easy_number
        f = MFile(p, easy=True)
    except Exception:
        return None, None, None, None, None, None, None
    if f is None:
        return None, None, None, None, None, None, None
    duration = None
    try:
        if f.info is not None:
            duration = round(float(f.info.length), 1)
    except Exception:
        pass
    return (duration, _tag(f, "title"), _tag(f, "artist"),
            _tag(f, "album"), easy_number(f, "tracknumber"),
            easy_number(f, "discnumber"), easy_album_id(f))


def _resolved(path: Path) -> Path:
    r"""`path.resolve()` sin el prefijo de ruta larga de Windows.

    Si otro hilo crea la carpeta mientras se resuelve (dos descargas del mismo
    artista nuevo), Python deja el `\\?\` puesto y la ruta ya no parece estar
    dentro de la raiz.
    """
    real = str(path.resolve())
    if real.startswith("\\\\?\\UNC\\"):
        return Path("\\\\" + real[8:])
    return Path(real.removeprefix("\\\\?\\"))


def _private_dir(variable: str, root: Path) -> Path | None:
    """Subcarpeta de `root` dentro de la carpeta privada que diga `variable`.

    Una por biblioteca (sha256 de su ruta): las claves son relativas y una
    carpeta no puede servir lo de otra. Si la biblioteca cambia de ruta empieza
    de cero y lo de la ruta anterior queda guardado donde estaba.
    """
    base = os.getenv(variable)
    if not base:
        return None
    digest = hashlib.sha256(os.fsencode(Path(root).resolve())).hexdigest()
    return Path(base) / digest[:16]


def scan_cache_dir(root: Path) -> Path:
    """Carpeta de las dos caches que se rehacen solas: etiquetas
    (`media_cache.py`) e instantanea de `/api/library`.

    En Android la biblioteca esta en la Music publica, donde el sistema solo
    deja escribir audio, asi que la app pasa `SPITIFO_SCAN_CACHE_DIR`, una
    carpeta privada. Sin la variable (escritorio, servidor), `.spitifo/` como
    siempre.
    """
    return (_private_dir("SPITIFO_SCAN_CACHE_DIR", root)
            or Path(root) / STATE_DIR)


class LocalStorage(ListensStorageMixin, ArtistInfoStorageMixin,
                   DiscoverStorageMixin, MadeStorageMixin, FileInfoStorageMixin,
                   SilenceStorageMixin):
    """`Storage` sobre una carpeta del disco (la biblioteca publica en Android)."""

    def __init__(self, root: Path, device_id: str | None = None) -> None:
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True)
        # Donde va el estado (guardadas, listas, portadas elegidas, escuchas…):
        # `.spitifo/` y `.art/` dentro de la biblioteca, salvo en Android, que
        # pasa `SPITIFO_STATE_DIR` porque bajo Music/ solo deja escribir audio.
        private = _private_dir("SPITIFO_STATE_DIR", self.root)
        self.state = private or self.root / STATE_DIR
        self._art_root = private or self.root
        # Las miniaturas junto a la cancion tampoco son audio: van con ello.
        self._covers = (private and
                        private.parent / COVERS_DIR / private.name)
        if private is not None:
            adopt(self.root / STATE_DIR, self.root / ART_DIR, private,
                  books={SAVED_FILE: SavedBook, PLAYLISTS_FILE: PlaylistBook,
                         ART_FILE: ArtBook},
                  prefixes=(MONTH_PREFIX, AGG_PREFIX, DISCOVER_PREFIX,
                            ARTISTINFO_PREFIX, MADE_PREFIX, FILEINFO_PREFIX,
                            SILENCE_PREFIX),
                  art_dir=ART_DIR, device_file=DEVICE_ID_FILE)
        self._device_id = device_id
        # Lectura-modificacion-escritura de playlists: dos requests a la vez no
        # pueden perder el cambio de la otra.
        self._playlists_lock = threading.Lock()
        # Lectura-modificacion-escritura de canciones guardadas, igual que de
        # playlists: dos requests a la vez no pueden perder el cambio de la otra.
        self._saved_lock = threading.Lock()
        # (huella del archivo, libro parseado): parsear miles de guardadas en
        # cada lectura y en cada «me gusta» cuesta cientos de ms. Bajo el lock.
        self._saved_cache: tuple[bytes, SavedBook] | None = None
        # Lectura-modificacion-escritura del registro de imagenes, igual que
        # saved: dos requests a la vez no pueden perder el cambio de la otra.
        self._art_lock = threading.Lock()
        # Cache de metadatos: se carga del disco la primera vez que se lista.
        self._media_lock = threading.Lock()
        self._media_cache: dict[str, dict] | None = None
        # Solo lo que cambio desde la ultima escritura: la base recibe un
        # upsert por clave, no un volcado de toda la cache.
        self._media_pending: dict[str, dict] = {}
        self._media_gone: set[str] = set()
        self._media_store = MediaCache(scan_cache_dir(self.root))
        # Generacion de la firma de la biblioteca: sube con cada escritura de
        # la propia app que cambiaria la firma (altas, bajas y fichas de
        # fileinfo/silencio). `/api/library` la lee sin recorrer la carpeta
        # para saber si la firma que reutiliza sigue vigente aunque la
        # ventana de reutilizacion no haya vencido (T84).
        self._signature_generation = 0
        self._signature_generation_lock = threading.Lock()

    # ------------------------------------------------------------- internos
    @property
    def signature_generation(self) -> int:
        """Cuantas escrituras propias cambiaron la firma desde el arranque.

        Leerlo no recorre nada: es el testigo barato con el que
        `/api/library` invalida al instante la firma reutilizada cuando la
        propia app descarga, borra o guarda una ficha (T84).
        """
        with self._signature_generation_lock:
            return self._signature_generation

    def _bump_signature_generation(self) -> None:
        with self._signature_generation_lock:
            self._signature_generation += 1

    def _is_cover(self, key: str) -> bool:
        """True si `key` es una miniatura que se guarda fuera de la biblioteca."""
        return (self._covers is not None
                and not key.startswith(f"{ART_DIR}/")
                and os.path.splitext(key)[1].lower() in IMAGE_EXTS)

    def _path(self, key: str, *, writing: bool = False) -> Path:
        """Valida la clave y devuelve la ruta local.

        Ademas de `validate_key` (que ya prohibe `..` y rutas absolutas) se
        resuelve la ruta y se exige que siga adentro de la raiz: un symlink
        dentro de la biblioteca podria apuntar afuera.
        """
        validate_key(key)
        # Las portadas elegidas (`.art/`) son estado, no musica.
        base = self._art_root if key.startswith(f"{ART_DIR}/") else self.root
        # Una miniatura se escribe siempre en privado; al leer, la que ya
        # estuviera en la biblioteca (copiada desde el PC) sigue sirviendo.
        if self._is_cover(key) and (writing or (self._covers / key).is_file()
                                    or not (self.root / key).is_file()):
            base = self._covers
        p = base / key
        if not _resolved(p).is_relative_to(_resolved(base)):
            raise InvalidKey(f"la clave sale de la biblioteca: {key}")
        return p

    def _stored(self, p: Path, key: str, *, duration: bool = False) -> StoredFile:
        # La duracion y las etiquetas obligan a parsear el archivo con mutagen:
        # solo las pide `list()`, que es lo que muestra la UI. `stat()` corre
        # en cada request de `/api/audio` (cada seek) y tiene que ser un stat.
        st = p.stat()
        if not duration:
            return StoredFile(key=key, size=st.st_size, mtime=st.st_mtime)
        dur, title, artist, album, track_no, disc_no, album_id = self._media(
            p, key, st.st_size, st.st_mtime)
        return StoredFile(key=key, size=st.st_size, mtime=st.st_mtime,
                          duration=dur, title=title, artist=artist, album=album,
                          track_no=track_no, disc_no=disc_no, album_id=album_id)

    # -------------------------------------------------------- cache de media
    # Parsear cada archivo con mutagen en cada `/api/library` era lo mas lento
    # de la app (sesion 12: 4.2 s para 300 temas en el Pixel, por FUSE). La
    # duracion y las etiquetas solo cambian si cambia el archivo, asi que se
    # guardan por clave junto con su tamano y su mtime: si los dos coinciden
    # se usa lo guardado y el listado queda en un stat por archivo. Vive en
    # `.spitifo/` (oculta para `list()`) y se reescribe solo si algo cambio.

    def _load_media_cache(self) -> dict[str, dict]:
        """La cache de SQLite (migrando el JSON viejo si hace falta)."""
        return self._media_store.load()

    def _media(self, p: Path, key: str, size: int, mtime: float):
        """`(duracion, titulo, artista, album)`, de la cache si sigue valida."""
        hit = self._media_hit(key, size, mtime)
        if hit is not None:
            return hit
        # Una miniatura no tiene nada que leer: no se abre con mutagen.
        info = ((None,) * 7 if p.suffix.lower() in IMAGE_EXTS
                else _media_info(p))
        self._remember_media(key, size, mtime, info)
        return info

    def _media_hit(self, key: str, size: int, mtime: float):
        with self._media_lock:
            if self._media_cache is None:
                self._media_cache = self._load_media_cache()
            hit = self._media_cache.get(key)
        if hit and hit.get("size") == size and hit.get("mtime") == mtime:
            return (hit.get("duration"), hit.get("title"), hit.get("artist"),
                    hit.get("album"), hit.get("track_no"), hit.get("disc_no"),
                    hit.get("album_id"))
        return None

    def _remember_media(self, key: str, size: int, mtime: float, info) -> None:
        dur, title, artist, album, track_no, disc_no, album_id = info
        ficha = {"size": size, "mtime": mtime, "duration": dur,
                 "title": title, "artist": artist, "album": album,
                 "track_no": track_no, "disc_no": disc_no,
                 "album_id": album_id}
        with self._media_lock:
            self._media_cache[key] = ficha
            self._media_pending[key] = ficha

    def _read_missing_media(self, found: list[tuple[str, int, float]]) -> None:
        """Lee a la vez las etiquetas que la cache no tiene (primer escaneo,
        archivos nuevos). Despues `_media` ya las encuentra en la cache."""
        missing = [(key, size, mtime) for key, size, mtime in found
                   if os.path.splitext(key)[1].lower() not in IMAGE_EXTS
                   and self._media_hit(key, size, mtime) is None]
        if len(missing) < 2:
            return
        from concurrent.futures import ThreadPoolExecutor

        def read(item):
            key, size, mtime = item
            self._remember_media(key, size, mtime, _media_info(self.root / key))

        with ThreadPoolExecutor(min(MEDIA_READERS, len(missing)),
                                thread_name_prefix="media-tags") as pool:
            for _ in pool.map(read, missing):
                pass

    def _save_media_cache(self, seen: set[str]) -> None:
        """Sube solo las fichas cambiadas y olvida las que ya no existen.

        El trabajo de SQLite corre FUERA del lock y en el hilo de storage (el
        que ya llama a `list()`): un listado concurrente que solo consulta una
        ficha no espera a que se escriba la base (P-large-library-scale-7).
        Falla en silencio: sin cache la biblioteca solo es mas lenta.
        """
        with self._media_lock:
            cache = self._media_cache
            if cache is None:
                return
            gone = self._media_gone | {k for k in cache if k not in seen}
            for k in gone:
                cache.pop(k, None)
                self._media_pending.pop(k, None)
            self._media_gone.clear()
            upserts = dict(self._media_pending)
            self._media_pending.clear()
        self._media_store.apply(upserts, gone)

    # --------------------------------------------------------------- puerto
    def _scan_files(self) -> list[tuple[str, int, float]]:
        """Clave, tamano y mtime de cada archivo de media, ordenados.

        Recorre con `os.scandir` y no con `rglob` + `resolve()` por archivo: en
        Windows el `DirEntry` ya trae el stat, y resolver cada ruta (para cazar
        un symlink que sale de la raiz) costaba mas que leer la cache de media.
        Ahora solo se resuelve lo que ES un symlink; un archivo o carpeta normal
        dentro de la raiz no puede salir de ella. No abre ningun archivo con
        mutagen: eso lo hace despues `_media` solo para las fichas que cambiaron.
        """
        exts = {e.lower() for e in (*AUDIO_EXTS, *VIDEO_EXTS, *IMAGE_EXTS)}
        root = self.root.resolve()
        found: list[tuple[str, int, float]] = []
        # Carpetas reales ya recorridas: un symlink a una carpeta de arriba no
        # puede meter el recorrido en un bucle.
        visited: set[str] = set()

        def walk(folder: str, rel: str) -> None:
            real = os.path.realpath(folder)
            if real in visited:
                return
            visited.add(real)
            try:
                entries = list(os.scandir(folder))
            except OSError:
                return
            for entry in entries:
                # nada bajo un dot-dir ni un dot-file (.part, .tmp, .oculto...)
                if entry.name.startswith("."):
                    continue
                key = f"{rel}/{entry.name}" if rel else entry.name
                try:
                    link = entry.is_symlink()
                    if link and not Path(entry.path).resolve().is_relative_to(root):
                        continue
                    if entry.is_dir():
                        walk(entry.path, key)
                        continue
                    if not entry.is_file():
                        continue
                    if os.path.splitext(entry.name)[1].lower() not in exts:
                        continue
                    st = os.stat(entry.path) if link else entry.stat()
                except OSError:
                    continue
                # Un nombre que la clave no admite (en Linux/Android un archivo
                # puede llevar `?` o `:`) no se lista: se veria en la biblioteca
                # y despues daria 404 al reproducirlo.
                try:
                    validate_key(key)
                except InvalidKey:
                    continue
                found.append((key, st.st_size, st.st_mtime))

        walk(str(self.root), "")
        if self._covers is not None:
            library, found = found, []
            walk(str(self._covers), "")
            found = list({item[0]: item for item in library + found}.values())
        found.sort()
        return found

    def _folder_entries(self, folder: str) -> dict[str, os.DirEntry] | None:
        """Lo que hay en UNA carpeta de la biblioteca (`""` = la raiz), por
        nombre exacto. `{}` si no existe o el recorrido no la mira (oculta);
        None si no se pudo leer y por tanto no se sabe que contiene."""
        if any(part.startswith(".") for part in folder.split("/") if part):
            return {}
        try:
            with os.scandir(self.root / folder if folder else self.root) as it:
                return {entry.name: entry for entry in it}
        except (FileNotFoundError, NotADirectoryError):
            return {}
        except OSError:
            return None

    def list_near(self, keys: list[str]) -> tuple[list[str], set[str]]:
        """Claves de los archivos que hay en las carpetas de `keys`, sin
        recorrer el resto ni abrir ninguno, y las carpetas que no se pudieron
        leer. El borrado solo necesita saber que hermanos sobreviven."""
        found: list[str] = []
        blind: set[str] = set()
        root = None
        for folder in {key.rpartition("/")[0] for key in keys}:
            entries = self._folder_entries(folder)
            if entries is None:
                blind.add(folder)
                continue
            for name, entry in entries.items():
                if name.startswith("."):
                    continue
                try:
                    if entry.is_symlink():
                        root = root or self.root.resolve()
                        if not Path(entry.path).resolve().is_relative_to(root):
                            continue
                    if not entry.is_file():
                        continue
                except OSError:
                    blind.add(folder)
                    continue
                found.append(f"{folder}/{name}" if folder else name)
        return found, blind

    def fast_signature(self) -> str:
        """Firma barata del contenido de la biblioteca, sin leer los archivos.

        La usa `/api/library` para saber si la instantanea que sirve sigue
        vigente. `stat()` sale de la propia entrada de `scandir`; no hay
        `mutagen`, que es lo que tarda durante el primer escaneo (P-cold-start-1).
        """
        return self._signature_of(self._scan_files())

    def signed_scan(self) -> tuple[list[tuple[str, int, float]], str]:
        """El recorrido de `_scan_files` y la firma de ESE mismo recorrido.

        Con el primer escaneo de una carpeta nueva, `/api/library` lista las
        canciones por su nombre con esto y la firma sale del mismo paseo, no
        de otro (T85).
        """
        found = self._scan_files()
        return found, self._signature_of(found)

    def _signature_of(self, found: list[tuple[str, int, float]]) -> str:
        h = hashlib.sha256()
        # La raiz entra en la firma: dos bibliotecas con los mismos archivos
        # (y la misma mtime) no pueden compartir instantanea.
        h.update(f"{self.root.resolve()}\n".encode("utf-8"))
        for key, size, mtime in found:
            h.update(f"{key}\0{size}\0{mtime}\n".encode("utf-8"))
        # Las fichas de verificacion (`fileinfo-*.json`) cambian lo que
        # `with_checks` agrega a cada fila (veredicto, `file_src`), y las de
        # silencio (`silence-*.json`) lo que agrega `with_silence`
        # (`lead_s`/`tail_s`): un registro nuevo tiene que invalidar la
        # instantanea aunque ningun archivo de audio haya cambiado.
        state = self.state
        for prefix, tag in ((FILEINFO_PREFIX, "fi"), (SILENCE_PREFIX, "si")):
            for name, _ref in sorted(self._state_files(prefix)):
                try:
                    st = os.stat(state / name)
                except OSError:
                    continue
                h.update(f"{tag}\0{name}\0{st.st_size}\0{st.st_mtime_ns}\n".encode("utf-8"))
        return h.hexdigest()

    def unread_files(self, found: list[tuple[str, int, float]]
                     ) -> tuple[list[StoredFile], list[str], int]:
        """La biblioteca tal como esta ahora, sin abrir ningun archivo (T85).

        `found` es un recorrido de `_scan_files`. Lo que la cache de media ya
        tiene sale completo; lo demas, solo con clave, tamano y fecha: la
        interfaz saca titulo y artista del nombre y de la carpeta, y la
        duracion llega cuando el archivo se lee. Devuelve los archivos, las
        claves aun sin leer y cuantos archivos de audio o video hay: cada
        llamada ve lo que los lectores de `_read_missing_media` ya subieron.
        """
        out: list[StoredFile] = []
        unread: list[str] = []
        total = 0
        with self._media_lock:
            if self._media_cache is None:
                self._media_cache = self._load_media_cache()
            cache = self._media_cache
            for key, size, mtime in found:
                if os.path.splitext(key)[1].lower() in IMAGE_EXTS:
                    out.append(StoredFile(key=key, size=size, mtime=mtime))
                    continue
                total += 1
                hit = cache.get(key)
                if hit and hit.get("size") == size and hit.get("mtime") == mtime:
                    out.append(StoredFile(
                        key=key, size=size, mtime=mtime,
                        duration=hit.get("duration"), title=hit.get("title"),
                        artist=hit.get("artist"), album=hit.get("album"),
                        track_no=hit.get("track_no"), disc_no=hit.get("disc_no"),
                        album_id=hit.get("album_id")))
                else:
                    unread.append(key)
                    out.append(StoredFile(key=key, size=size, mtime=mtime))
        return out, unread, total

    def list(self) -> Iterable[StoredFile]:
        """Media de la biblioteca, saltando ocultos y symlinks que escapan.

        Incluye video y las miniaturas `.jpg`: `library_scan` decide despues
        cuales son temas y cuales sidecars.
        """
        found = self._scan_files()
        self._read_missing_media(found)
        seen: set[str] = set()
        for key, size, mtime in found:
            if os.path.splitext(key)[1].lower() in IMAGE_EXTS:
                # Una portada no tiene nada que leer: sin entrada en la cache
                # (con dos por descarga triplicaba el listado y el JSON).
                yield StoredFile(key=key, size=size, mtime=mtime)
                continue
            seen.add(key)
            dur, title, artist, album, track_no, disc_no, album_id = self._media(
                self.root / key, key, size, mtime)
            yield StoredFile(key=key, size=size, mtime=mtime, duration=dur,
                             title=title, artist=artist, album=album,
                             track_no=track_no, disc_no=disc_no,
                             album_id=album_id)
        # Solo con el listado completo se sabe que claves ya no estan.
        self._save_media_cache(seen)

    def stat(self, key: str, *, allow_force: bool = True) -> StoredFile:
        """`allow_force` no aplica aca (sin nube no hay nada que forzar)."""
        p = self._path(key)
        if not p.is_file():
            raise FileNotFoundError(key)
        return self._stored(p, key)

    def open_range(self, key: str, start: int = 0,
                   end: int | None = None) -> Iterator[bytes]:
        """Bytes de `key` en `[start, end]`. `end=None` = hasta el final.

        `end` es INCLUSIVO (igual que un range HTTP) y se recorta al tamano del
        archivo. Un rango vacio (start fuera del archivo o end < start) no
        devuelve nada. El archivo se cierra al agotar el iterador o al cerrarlo.
        """
        p = self._path(key)
        if not p.is_file():
            raise FileNotFoundError(key)
        size = p.stat().st_size
        start = max(0, start)
        if end is not None and end >= size:
            end = size - 1
        if end is None:
            n = size - start
        else:
            n = end - start + 1
        return self._read(p, start, max(0, n))

    def _read(self, p: Path, start: int, n: int) -> Iterator[bytes]:
        if n <= 0:
            return
        with open(p, "rb") as f:
            f.seek(start)
            restante = n
            while restante > 0:
                chunk = f.read(min(CHUNK, restante))
                if not chunk:
                    break
                restante -= len(chunk)
                yield chunk

    def put_file(self, key: str, src: Path) -> StoredFile:
        """Mueve `src` a `key`, creando carpetas y sobreescribiendo lo que hubiera.

        Mismo filesystem: `os.replace` atomico. Otro filesystem: copia a un
        temporal oculto en la misma carpeta de destino y luego `os.replace` al
        nombre final, para no dejar nunca un archivo a medio copiar en la
        biblioteca. Si falla, borra el temporal y relanza.
        """
        p = self._path(key, writing=True)
        p.parent.mkdir(parents=True, exist_ok=True)
        try:
            same_fs = os.stat(src).st_dev == os.stat(p.parent).st_dev
        except OSError:
            same_fs = False
        if same_fs:
            try:
                os.replace(str(src), str(p))
            except OSError as exc:
                if not _cross_device_error(exc):
                    raise
                self._move_cross_fs(Path(src), p)
        else:
            self._move_cross_fs(Path(src), p)
        self._bump_signature_generation()
        return self._stored(p, key)

    def _move_cross_fs(self, src: Path, dst: Path) -> None:
        # El temporal lleva la extension del destino: bajo Music/, Android no
        # deja crear nombres que no sean de audio (`.tmp` daba EPERM y ninguna
        # descarga entraba). Va oculto: si el proceso muere a mitad, `list()`
        # y el borrado no lo ven. Con `stem` y no `name`, el nombre no crece.
        fd, tmp = tempfile.mkstemp(
            dir=dst.parent, prefix=f".{dst.stem}.part-", suffix=dst.suffix)
        tmp_path = Path(tmp)
        try:
            with os.fdopen(fd, "wb") as out, open(src, "rb") as inp:
                shutil.copyfileobj(inp, out)
            os.replace(str(tmp_path), str(dst))
            try:
                os.unlink(src)
            except OSError:
                pass
        except BaseException:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
            raise

    def put_files(self, items: list[tuple[str, Path]], *,
                  journal: bool = False,
                  fileinfo: tuple[str, dict] | None = None,
                  on_bytes: Callable[[int, int], None] | None = None
                  ) -> list[StoredFile]:
        """Varios archivos de una descarga (audio y portadas): uno por uno.

        En disco local no hay indice remoto que agrupar ni journal: los args
        extra existen para que el puerto sea el mismo en los dos adapters. El
        veredicto se escribe igual, best effort, como en la nube.

        `on_bytes` se llama antes y despues de cada archivo. Si levanta
        `UploadCancelled`, no se mueve ninguno mas, se borra lo que no estaba
        antes y la excepcion sale. Lo que piso un archivo que ya estaba (o no
        se pudo borrar) se queda, igual que en la nube.
        """
        for key, _src in items:
            validate_key(key)
        total = sum(Path(src).stat().st_size for _key, src in items
                    if Path(src).exists())
        done = 0
        out = []
        nuevos: list[str] = []

        def avisar() -> None:
            if on_bytes is None:
                return
            from ..cloud.base import UploadCancelled
            try:
                on_bytes(done, total)
            except UploadCancelled:
                for key, exc in self.delete_files(nuevos).items():
                    log.warning("no se pudo borrar %s al cancelar: %s", key, exc)
                raise
            except Exception as exc:  # el progreso nunca tumba la descarga
                log.debug("on_bytes fallo: %s", exc)

        avisar()
        for key, src in items:
            try:
                estaba = self._path(key).is_file()
                out.append(self.put_file(key, src))
            except Exception:
                avisar()  # la cancelacion gana a cualquier fallo
                raise
            if not estaba:
                nuevos.append(key)
            done += out[-1].size
            avisar()
        if fileinfo is not None:
            try:
                self.save_fileinfo(*fileinfo)
            except Exception:
                pass
        return out

    def delete(self, key: str) -> None:
        validate_key(key)
        # Miniatura con copia en los dos sitios: se van las dos.
        if self._is_cover(key) and (self.root / key).is_file():
            (self._covers / key).unlink(missing_ok=True)
        p = self._path(key)
        existed = p.is_file()
        if existed:
            p.unlink()
        # Android (FUSE, API 30+) no deja borrar por ruta un archivo que creo
        # otra app (una copia desde el PC, una instalacion anterior) y puede no
        # avisarlo con un error. Lo que manda es si el nombre sigue en la
        # carpeta: si sigue, el borrado fallo aunque nadie lo haya dicho.
        try:
            still = p.name in os.listdir(p.parent)
        except FileNotFoundError:
            still = False
        if still:
            raise PermissionError(f"el sistema no dejo borrar '{key}'")
        if not existed:
            raise FileNotFoundError(key)
        self._bump_signature_generation()

    def delete_files(self, keys: list[str],
                     followers: dict[str, list[str]] | None = None, *,
                     journal: bool = False,
                     ) -> dict[str, Exception]:
        """`delete` de cada clave y de sus seguidores; aqui no hay indice."""
        failed: dict[str, Exception] = {}
        for key in keys:
            try:
                self.delete(key)
            except Exception as exc:
                failed[key] = exc
                if not isinstance(exc, FileNotFoundError):
                    continue
            for follower in (followers or {}).get(key, ()):
                try:
                    self.delete(follower)
                except Exception as exc:
                    failed[follower] = exc
        return failed

    def forget_media(self, keys) -> None:
        """Saca claves borradas de la cache de duraciones y etiquetas.

        `list()` ya las descarta al no encontrarlas en disco, pero el borrado
        las quita en el acto para que un listado en vuelo no reponga la ficha
        vieja. Falla en silencio: sin cache la biblioteca solo es mas lenta.
        """
        with self._media_lock:
            if self._media_cache is None:
                return
            for key in keys:
                self._media_cache.pop(key, None)
                self._media_pending.pop(key, None)
                self._media_gone.add(key)
            seen = set(self._media_cache)
        # Fuera del lock: `_save_media_cache` lo toma de nuevo.
        self._save_media_cache(seen)

    def describe(self) -> str:
        return str(self.root)

    # ------------------------------------------------------------- playlists
    def _playlists_path(self) -> Path:
        return self.state / PLAYLISTS_FILE

    def _read_own_playlists(self) -> tuple[PlaylistBook, bool]:
        """`(libro, ilegible)` desde `.spitifo/playlists.json`.

        Un archivo ausente es un libro vacio (normal). Un archivo que no se
        puede leer o parsear tambien se devuelve vacio, pero marcado ilegible:
        guardar encima perderia las playlists del usuario.
        """
        path = self._playlists_path()
        try:
            data = path.read_bytes()
        except FileNotFoundError:
            return PlaylistBook(), False
        except OSError as exc:
            log.warning("playlists ilegibles %s: %s", path, exc)
            return PlaylistBook(), True
        try:
            return PlaylistBook.from_bytes(data), False
        except PlaylistFormatError as exc:
            log.warning("playlists ilegibles %s: %s", path, exc)
            return PlaylistBook(), True

    def load_playlists(self) -> PlaylistBook:
        with self._playlists_lock:
            return self._read_own_playlists()[0]

    def save_playlist(
            self, change: Callable[[PlaylistBook], None]) -> PlaylistBook:
        """Aplica `change` al libro propio y lo persiste de forma atomica.

        Si el archivo existe pero no se pudo leer, NO se pisa: se levanta
        `RuntimeError` (misma regla que el indice propio en la nube).
        """
        with self._playlists_lock:
            book, unreadable = self._read_own_playlists()
            if unreadable:
                raise RuntimeError(
                    f"no se pudieron leer {PLAYLISTS_FILE}: no se sobrescribe")
            change(book)
            self._write_playlists(book)
            return book

    def _write_playlists(self, book: PlaylistBook) -> None:
        """Temporal en la misma carpeta + `os.replace`: nunca queda a medias."""
        path = self._playlists_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".playlists-",
                                   suffix=".tmp")
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(book.to_bytes())
            os.replace(tmp, path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise

    # ---------------------------------------------------------------- guardadas
    def _saved_path(self) -> Path:
        return self.state / SAVED_FILE

    def _read_own_saved(self) -> tuple[SavedBook, bool]:
        """`(libro, ilegible)` desde `.spitifo/library.json`.

        Igual que playlists: un archivo ausente es un libro vacio (normal); uno
        que no se puede leer o parsear se devuelve vacio pero marcado ilegible
        para NO sobreescribirlo con una copia casi vacia.

        El archivo se lee siempre; solo se ahorra el parseo si sus bytes son
        los mismos, asi un cambio hecho por fuera se ve aunque conserve fecha y
        tamano. Quien lo pide recibe su propio `dict` de canciones; los `itunes`
        e `imp` de cada una son los de la cache y se copian antes de cambiarlos.
        """
        path = self._saved_path()
        try:
            data = path.read_bytes()
        except FileNotFoundError:
            return SavedBook(), False
        except OSError as exc:
            log.warning("canciones guardadas ilegibles %s: %s", path, exc)
            return SavedBook(), True
        digest = hashlib.sha1(data).digest()
        if self._saved_cache is None or self._saved_cache[0] != digest:
            try:
                self._saved_cache = (digest, SavedBook.from_bytes(data))
            except SavedFormatError as exc:
                log.warning("canciones guardadas ilegibles %s: %s", path, exc)
                return SavedBook(), True
        return self._saved_cache[1].copy(), False

    def load_saved(self) -> SavedBook:
        with self._saved_lock:
            return self._read_own_saved()[0]

    def load_own_saved(self) -> SavedBook:
        """El libro propio (aqui es el unico)."""
        return self.load_saved()

    def save_saved(self, change: Callable[[SavedBook], None]) -> SavedBook:
        """Aplica `change` al libro propio y lo persiste de forma atomica.

        Si el archivo existe pero no se pudo leer, NO se pisa: se levanta
        `RuntimeError`, la misma regla que playlists y que el indice propio.
        """
        with self._saved_lock:
            book, unreadable = self._read_own_saved()
            if unreadable:
                raise RuntimeError(
                    f"no se pudieron leer {SAVED_FILE}: no se sobrescribe")
            known = self._saved_cache[1].songs if self._saved_cache else {}
            change(book)
            data = book.to_bytes()
            self._write_saved(data)
            # Solo tras escribir: si algo falla antes, la cache sigue siendo lo
            # que hay en disco.
            stored = book.as_reloaded(known)
            self._saved_cache = (hashlib.sha1(data).digest(), stored)
            return stored.copy()

    def _write_saved(self, data: bytes) -> None:
        """Temporal en la misma carpeta + `os.replace`: nunca queda a medias."""
        path = self._saved_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".saved-",
                                   suffix=".tmp")
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(data)
            os.replace(tmp, path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise

    # ------------------------------------------------------------------- imagenes
    def _art_path(self) -> Path:
        return self.state / ART_FILE

    def _read_own_art(self) -> tuple[ArtBook, bool]:
        """`(libro, ilegible)` desde `.spitifo/art.json`.

        Igual que playlists y saved: ausente es un libro vacio (normal); un
        archivo que no se puede leer se devuelve vacio pero marcado ilegible
        para NO sobreescribirlo con una copia casi vacia.
        """
        path = self._art_path()
        try:
            data = path.read_bytes()
        except FileNotFoundError:
            return ArtBook(), False
        except OSError as exc:
            log.warning("imagenes ilegibles %s: %s", path, exc)
            return ArtBook(), True
        try:
            return ArtBook.from_bytes(data), False
        except ArtFormatError as exc:
            log.warning("imagenes ilegibles %s: %s", path, exc)
            return ArtBook(), True

    def load_art(self) -> ArtBook:
        with self._art_lock:
            return self._read_own_art()[0]

    def save_art(self, change: Callable[[ArtBook], None]) -> ArtBook:
        """Aplica `change` al libro propio y lo persiste de forma atomica.

        Si el archivo existe pero no se pudo leer, NO se pisa: se levanta
        `RuntimeError`, la misma regla que playlists, saved y el indice propio.
        """
        with self._art_lock:
            book, unreadable = self._read_own_art()
            if unreadable:
                raise RuntimeError(
                    f"no se pudieron leer {ART_FILE}: no se sobrescribe")
            change(book)
            self._write_art(book)
            return book

    def _write_art(self, book: ArtBook) -> None:
        """Temporal en la misma carpeta + `os.replace`: nunca queda a medias."""
        path = self._art_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".art-",
                                   suffix=".tmp")
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(book.to_bytes())
            os.replace(tmp, path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise

    # --------------------------------------------------------------- listens
    @property
    def device_id(self) -> str:
        """Id estable de este dispositivo (se crea la primera vez que hace falta)."""
        if not self._device_id:
            self._device_id = _device_id(self.state)
        return self._device_id

    def _listens_device(self) -> str:
        return self.device_id

    def _listens_list(self) -> list[tuple[str, str]]:
        """`(nombre, nombre)` de los archivos de escucha de `.spitifo/`."""
        state = self.state
        try:
            entries = list(os.scandir(state))
        except OSError:
            return []
        out: list[tuple[str, str]] = []
        for entry in entries:
            name = entry.name
            if not name.endswith(".json"):
                continue
            if not (name.startswith("listens-")
                    or name.startswith("listenagg-")):
                continue
            if entry.is_file():
                out.append((name, name))
        return out

    def _listens_read(self, ref: str) -> bytes:
        return (self.state / ref).read_bytes()

    def _listens_write(self, name: str, data: bytes,
                       ref: str | None = None) -> str:
        path = self.state / name
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".listens-",
                                   suffix=".tmp")
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(data)
            os.replace(tmp, path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
        return name

    def _listens_delete(self, ref: str) -> None:
        try:
            (self.state / ref).unlink()
        except FileNotFoundError:
            pass

    # -------------------------------------------------------- estado por dispositivo
    def _state_files(self, *prefixes: str) -> list[tuple[str, str]]:
        """`(nombre, nombre)` de los JSON de `.spitifo/` con esos prefijos."""
        state = self.state
        try:
            entries = list(os.scandir(state))
        except OSError:
            return []
        return [(entry.name, entry.name) for entry in entries
                if entry.is_file() and entry.name.endswith(".json")
                and entry.name.startswith(prefixes)]

    def _write_state(self, name: str, data: bytes, tag: str) -> str:
        """Temporal en la misma carpeta + `os.replace`: nunca queda a medias."""
        path = self.state / name
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{tag}-",
                                   suffix=".tmp")
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(data)
            os.replace(tmp, path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
        if name.startswith((FILEINFO_PREFIX, SILENCE_PREFIX)):
            self._bump_signature_generation()
        return name

    # ----------------------------------------------------------- artistinfo
    def _artistinfo_device(self) -> str:
        return self.device_id

    def _artistinfo_list(self) -> list[tuple[str, str]]:
        return self._state_files(ARTISTINFO_PREFIX)

    def _artistinfo_read(self, ref: str) -> bytes:
        return (self.state / ref).read_bytes()

    def _artistinfo_write(self, name: str, data: bytes,
                          ref: str | None = None) -> str:
        return self._write_state(name, data, "artistinfo")

    # ------------------------------------------------------------- discover
    def _discover_device(self) -> str:
        return self.device_id

    def _discover_list(self) -> list[tuple[str, str]]:
        return self._state_files(DISCOVER_PREFIX)

    def _discover_read(self, ref: str) -> bytes:
        return (self.state / ref).read_bytes()

    def _discover_write(self, name: str, data: bytes,
                        ref: str | None = None) -> str:
        return self._write_state(name, data, "discover")

    # ----------------------------------------------------------------- made
    def _made_device(self) -> str:
        return self.device_id

    def _made_list(self) -> list[tuple[str, str]]:
        return self._state_files(MADE_PREFIX)

    def _made_read(self, ref: str) -> bytes:
        return (self.state / ref).read_bytes()

    def _made_write(self, name: str, data: bytes,
                    ref: str | None = None) -> str:
        return self._write_state(name, data, "made")

    # ------------------------------------------------------------- fileinfo
    def _fileinfo_device(self) -> str:
        return self.device_id

    def _fileinfo_list(self) -> list[tuple[str, str]]:
        return self._state_files(FILEINFO_PREFIX)

    def _fileinfo_read(self, ref: str) -> bytes:
        return (self.state / ref).read_bytes()

    def _fileinfo_write(self, name: str, data: bytes,
                        ref: str | None = None) -> str:
        return self._write_state(name, data, "fileinfo")

    # --------------------------------------------------------------- silence
    def _silence_device(self) -> str:
        return self.device_id

    def _silence_list(self) -> list[tuple[str, str]]:
        return self._state_files(SILENCE_PREFIX)

    def _silence_read(self, ref: str) -> bytes:
        return (self.state / ref).read_bytes()

    def _silence_write(self, name: str, data: bytes,
                       ref: str | None = None) -> str:
        return self._write_state(name, data, "silence")
