"""La respuesta de `/api/library` de la sesion anterior, para abrir sin la red.

La primera biblioteca tras abrir la app esperaba a listar y bajar los indices de
la nube, y sin red fallaba. Aqui queda en disco el ultimo cuerpo que se
contesto: se sirve marcado como pendiente mientras el indice se carga por detras.

Nunca alimenta el indice en memoria: lo que escribe (borrar, descargar, editar)
espera a la carga real, como siempre, y no puede partir de datos viejos.

Cada copia va atada al inicio de sesion (`account_mark`) y a la carpeta de la
biblioteca: si alguno no coincide no se sirve. Cualquier escritura del indice la
borra (`drop`), asi nunca devuelve algo que esta app ya quito. Una copia a
medias, danada o de otro formato se ignora.
"""
from __future__ import annotations

import hashlib
import json
import logging
import threading
from pathlib import Path

from .snapshot import _atomic_write
from .tokens import account_mark

log = logging.getLogger(__name__)

VERSION = 1

_lock = threading.Lock()
#: Sube con cada escritura del indice: un cuerpo armado antes ya no se guarda.
_generation = 0


def _path(directory: Path, compact: bool) -> Path:
    return directory / f"library-{'compact' if compact else 'files'}.bin"


def drop(directory: Path) -> None:
    """La biblioteca cambio: fuera las copias (de las dos formas)."""
    global _generation
    with _lock:
        _generation += 1
        for compact in (False, True):
            try:
                _path(directory, compact).unlink(missing_ok=True)
            except OSError as exc:
                log.warning("no se pudo borrar la copia de la biblioteca: %s",
                            exc)


class LaunchCopyMixin:
    """Lo que usa `CloudStorage`: `_snap` (donde se guarda), `_index`,
    `_index_incomplete`, `_library_id` y `_retired` son suyos."""

    #: El indice ya se cargo una vez (o su carga fallo y hay que contarlo): desde
    #: ahi contesta siempre el camino de siempre.
    _launch_over = False

    def launch_library(self, compact: bool) -> tuple[bytes, str] | None:
        """`(cuerpo, etag)` de la sesion anterior, solo mientras este adapter no
        haya cargado nada y la copia sea de esta cuenta y esta carpeta."""
        if self._launch_over or self._snap is None:
            return None
        if self._retired or self._index is not None:
            self._launch_over = True
            return None
        library = self._library_id()
        if not library:
            return None
        try:
            head, _, body = _path(self._snap.directory,
                                  compact).read_bytes().partition(b"\n")
            meta = json.loads(head)
            if (meta["v"] != VERSION or meta["mark"] != account_mark()
                    or meta["library"] != library
                    or meta["sha256"] != hashlib.sha256(body).hexdigest()):
                return None
            return body, str(meta["etag"])
        except (OSError, ValueError, KeyError, TypeError):
            return None

    def load_behind_launch_library(self) -> None:
        """Carga el indice mientras se sirve la copia. Solo eso: la lista la
        arma despues el pedido que la contesta."""
        self._load_index()

    def end_launch_library(self) -> None:
        self._launch_over = True

    def launch_stamp(self) -> tuple[str, int]:
        """Se toma ANTES de armar el cuerpo que despues se guarda."""
        return account_mark(), _generation

    def keep_launch_library(self, stamp: tuple[str, int], compact: bool,
                            body: bytes, etag: str, empty: bool) -> None:
        """Guarda el cuerpo recien contestado. Un fallo de disco solo se loguea."""
        if self._snap is None:
            return
        mark, generation = stamp
        path = _path(self._snap.directory, compact)
        with _lock:
            library = self._library_id()
            if (generation != _generation or self._retired or not library
                    or self._index is None or mark != account_mark()):
                return
            if self._index_incomplete:
                # Un corte dejo fuera algun indice: vale mas la copia anterior.
                return
            head = json.dumps({
                "v": VERSION, "mark": mark, "library": library, "etag": etag,
                "sha256": hashlib.sha256(body).hexdigest()}).encode("utf-8")
            try:
                if empty:
                    path.unlink(missing_ok=True)
                    return
                try:
                    with open(path, "rb") as f:
                        if f.readline() == head + b"\n":
                            return
                except OSError:
                    pass
                _atomic_write(path, head + b"\n" + body)
            except OSError as exc:
                log.warning("no se pudo guardar la copia de la biblioteca: %s",
                            exc)
