"""Cabezas de pistas en streaming guardadas en disco.

Los primeros `stream.HEAD_BYTES` de lo que ya sono, para que repetirlo tras
reiniciar la app arranque sin esperar a YouTube. Un archivo por clave (video y
calidad): una linea JSON y los bytes. No guarda URL ni token, solo lo que
identifica el archivo (tamano, extension, itag y lmt).

Es cache pura: cualquier fallo de disco (lleno, de solo lectura, archivo
cortado o corrupto) se calla y la pista se pide a la red como siempre. Sin
indice: el nombre es la clave y el `mtime`, el orden LRU.

Modulo neutral: no importa starlette ni uvicorn.
"""
from __future__ import annotations

import hashlib
import json
import os
import sys
import tempfile
import time
import zlib
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from .cloud.cache import default_cache_dir

#: Tope en disco: unas 250 cabezas de 256 KiB, de sobra para lo que alguien
#: repite, y en el telefono poco frente a la musica descargada.
BUDGET = 64 * 1024 ** 2
_SUFFIX = ".head"
_VERSION = 1
_MAX_HEADER = 4096
#: El `mtime` se renueva como mucho una vez por dia: leer no escribe siempre.
_TOUCH_AFTER_S = 86400.0
#: Un temporal mas viejo que esto es de una escritura que nunca termino.
_STALE_PART_S = 3600.0

#: Un solo hilo: las escrituras no se pisan y no tocan el loop.
_writer = ThreadPoolExecutor(max_workers=1, thread_name_prefix="stream-heads")
#: Bytes en disco; None hasta mirar la carpeta. Solo lo toca `_writer`.
_total: int | None = None
_total_of: Path | None = None


def directory() -> Path:
    """La carpeta de cache; en Android la del sistema (`cacheDir`, que "Borrar
    cache" vacia y la copia de seguridad no sube), no la de `HOME`."""
    if (not os.getenv("SPITIFO_CACHE_DIR")
            and os.getenv("SPITIFO_PLATFORM") == "android" and os.getenv("TMPDIR")):
        return Path(os.environ["TMPDIR"]) / "stream-heads"
    return default_cache_dir() / "heads"


def _file(root: Path, key: str) -> Path:
    return root / (hashlib.sha256(key.encode("utf-8")).hexdigest() + _SUFFIX)


def load(key: str) -> tuple[dict, bytes] | None:
    """`(meta, bytes)` de la clave, o None si no hay nada que sirva."""
    path = _file(directory(), key)
    try:
        with open(path, "rb") as f:
            meta = json.loads(f.readline(_MAX_HEADER))
            data = f.read()
            age = time.time() - os.fstat(f.fileno()).st_mtime
        sano = (meta["v"] == _VERSION and meta["key"] == key
                and len(data) == meta["size"] and zlib.crc32(data) == meta["crc"]
                and 0 < len(data) <= meta["total"] and isinstance(meta["ext"], str)
                and isinstance(meta["mime"], str))
    except OSError:
        return None
    except (ValueError, KeyError, TypeError):
        sano = False
    try:
        if not sano:
            path.unlink()
            return None
        if age > _TOUCH_AFTER_S:
            os.utime(path)
    except OSError:
        pass
    return (meta, data) if sano else None


def save(key: str, meta: dict, data: bytes) -> None:
    """Guarda en segundo plano; nunca lanza ni hace esperar."""
    _submit(_write, directory(), key, meta, data)


def delete(key: str) -> None:
    _submit(_unlink, _file(directory(), key))


def flush() -> None:
    """Espera a las escrituras pendientes (tests y medidas)."""
    _writer.submit(lambda: None).result()


def wipe() -> None:
    """Borra todas las cabezas (tests)."""
    flush()
    try:
        for path in directory().iterdir():
            _unlink(path)
    except OSError:
        pass


def _submit(fn, *args) -> None:
    try:
        _writer.submit(fn, *args)
    except RuntimeError:
        pass        # el proceso se esta cerrando


def _unlink(path: Path) -> None:
    try:
        os.unlink(path)
    except OSError:
        pass


def _write(root: Path, key: str, meta: dict, data: bytes) -> None:
    """Temporal y `os.replace`: nunca queda a la vista a medio escribir."""
    global _total, _total_of
    header = json.dumps({**meta, "v": _VERSION, "key": key, "size": len(data),
                         "crc": zlib.crc32(data)}).encode("utf-8") + b"\n"
    tmp = None
    try:
        root.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=root, suffix=".part")
        with os.fdopen(fd, "wb") as f:
            f.write(header)
            f.write(data)
        os.replace(tmp, _file(root, key))
    except OSError:
        if tmp is not None:
            _unlink(Path(tmp))
        return
    if _total_of != root:
        _total, _total_of = None, root
    if _total is not None:
        _total += len(header) + len(data)
    if _total is None or _total > BUDGET:
        _total = _trim(root)


def _trim(root: Path) -> int:
    """Mira la carpeta y, si se pasa, borra lo mas viejo hasta el 90 %."""
    files = []
    total = 0
    now = time.time()
    try:
        with os.scandir(root) as entries:
            for entry in entries:
                try:
                    stat = entry.stat()
                    if entry.name.endswith(_SUFFIX):
                        files.append((stat.st_mtime, stat.st_size, entry.path))
                        total += stat.st_size
                    elif (entry.name.endswith(".part")
                          and now - stat.st_mtime > _STALE_PART_S):
                        os.unlink(entry.path)
                except OSError:
                    continue
    except OSError:
        return total
    if total > BUDGET:
        # Con margen: la proxima escritura no vuelve a recorrer la carpeta.
        for _mtime, size, path in sorted(files):
            if total <= BUDGET * 0.9:
                break
            try:
                os.unlink(path)
                total -= size
            except OSError:
                continue
    return total
