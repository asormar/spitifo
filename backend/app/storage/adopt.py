"""Trae a la carpeta privada el estado que quedo dentro de la biblioteca.

Solo corre en Android (`SPITIFO_STATE_DIR`), para los aparatos donde
`Music/Spitifo/.spitifo` si se pudo escribir. Es una COPIA: el original no se
toca. Cada archivo entra entero (temporal + `os.replace`) y queda marcado en
`.migrated/`, asi que no se vuelve a traer. Lo que no se pueda leer o escribir
queda sin marcar y se reintenta en el siguiente arranque.
"""
from __future__ import annotations

import logging
import os
import tempfile
import threading
from pathlib import Path

log = logging.getLogger(__name__)

MARKS_DIR = ".migrated"

#: Dos adapters de la misma biblioteca no copian a la vez.
_LOCK = threading.Lock()


def _names(folder: Path) -> list[str] | None:
    """Archivos visibles de `folder`; None si esta pero no se puede recorrer."""
    try:
        with os.scandir(folder) as entries:
            return sorted(e.name for e in entries
                          if not e.name.startswith(".") and e.is_file())
    except FileNotFoundError:
        return []
    except OSError as exc:
        log.warning("no se pudo recorrer %s: %s", folder, exc)
        return None


def _write(dst: Path, data: bytes) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=dst.parent, prefix=".copy-", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, dst)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _bring(src: Path, dst: Path, mark: Path, book: type | None = None) -> bool:
    """Trae un archivo. False si quedo pendiente.

    Si ya hay uno privado, ese manda. La excepcion son los libros (`book`): se
    mezclan registro a registro, gana el `updated_at` mas nuevo y en empate el
    privado, para que lo guardado mientras el viejo no se podia leer no tape a
    ninguno de los dos.
    """
    try:
        if mark.exists():
            return True
        data = src.read_bytes()
        # Un libro que no se entiende no se copia: dejaria al privado sin poder
        # escribirse nunca.
        old = book.from_bytes(data) if book else None
        if not dst.exists():
            _write(dst, data)
        elif book:
            mine = book.from_bytes(dst.read_bytes())
            _write(dst, mine.merge(old).to_bytes())
        mark.parent.mkdir(parents=True, exist_ok=True)
        mark.touch()
        return True
    except Exception as exc:
        log.warning("no se pudo traer %s: %s", src, exc)
        return False


def adopt(old_state: Path, old_art: Path, new_state: Path, *,
          books: dict[str, type], prefixes: tuple[str, ...],
          art_dir: str, device_file: str) -> None:
    """Copia de la biblioteca a `new_state` lo que falte.

    El id del dispositivo va al final y solo si todo lo demas entro: con algo
    pendiente la app usa un id nuevo, asi que nunca escribe un archivo por
    dispositivo con el mismo nombre que uno viejo sin traer (los lectores ya
    juntan los de todos los ids).
    """
    with _LOCK:
        marks = new_state / MARKS_DIR
        art = _names(old_art)
        names = _names(old_state)
        complete = art is not None and names is not None
        # Las imagenes antes que `art.json`, que las nombra.
        for name in art or ():
            complete &= _bring(old_art / name, new_state / art_dir / name,
                               marks / art_dir / name)
        for name in names or ():
            if name in books or (name.startswith(prefixes)
                                 and name.endswith(".json")):
                complete &= _bring(old_state / name, new_state / name,
                                   marks / name, books.get(name))
        if complete and device_file in names:
            _bring(old_state / device_file, new_state / device_file,
                   marks / device_file)
