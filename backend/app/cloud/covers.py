"""Portadas en disco: un archivo por `(remote_id, revision)`, aparte del audio.

Sin ellas cada portada que el navegador no tiene vuelve a bajarse de la nube.
No usa `AudioCache`: esa reescribe `index.json` y mira en disco cada entrada en
cada `put`, que con miles de portadas cuesta mas que bajarlas, y compartir su
presupuesto dejaria que las portadas saquen canciones (o al reves). Aqui no hay
indice: el nombre del archivo es la clave y su `mtime`, el orden LRU.

Todo fallo de disco (lleno, de solo lectura, archivo cortado) se calla: la
portada se baja de la nube como siempre.

Modulo neutral: no importa starlette ni uvicorn.
"""
from __future__ import annotations

import hashlib
import os
import tempfile
import threading
import time
from pathlib import Path

#: Tope en disco (unas 10 000 canciones con sus dos portadas).
COVER_BUDGET = 256 * 1024 ** 2
#: Una imagen mayor no se guarda ni se junta en memoria: viaja en streaming.
MAX_COVER_BYTES = 4 * 1024 ** 2
#: El `mtime` se renueva como mucho una vez por dia: leer no escribe siempre.
_TOUCH_AFTER_S = 86400.0
#: Un temporal mas viejo que esto es de una escritura que nunca termino.
_STALE_PART_S = 3600.0


class CoverCache:
    def __init__(self, root: Path, budget_bytes: int = COVER_BUDGET) -> None:
        self.root = Path(root)
        self.budget_bytes = budget_bytes
        self._lock = threading.Lock()
        # Bytes en disco; None hasta mirar la carpeta, en la primera escritura.
        self._total: int | None = None

    def _file(self, remote_id: str, revision: str) -> Path:
        return self.root / hashlib.sha256(
            f"{remote_id}\0{revision}".encode("utf-8")).hexdigest()

    def get(self, remote_id: str, revision: str, size: int) -> bytes | None:
        """Los bytes guardados, o None si no estan o no miden `size`."""
        path = self._file(remote_id, revision)
        try:
            with open(path, "rb") as f:
                data = f.read(size + 1)
                age = time.time() - os.fstat(f.fileno()).st_mtime
        except OSError:
            return None
        try:
            if len(data) != size:
                path.unlink()
                return None
            if age > _TOUCH_AFTER_S:
                os.utime(path)
        except OSError:
            pass
        return data if len(data) == size else None

    def put(self, remote_id: str, revision: str, data: bytes) -> None:
        """Temporal y `os.replace`: nunca queda a la vista a medio escribir."""
        tmp = None
        try:
            self.root.mkdir(parents=True, exist_ok=True)
            fd, tmp = tempfile.mkstemp(dir=self.root, suffix=".part")
            with os.fdopen(fd, "wb") as f:
                f.write(data)
            os.replace(tmp, self._file(remote_id, revision))
        except OSError:
            if tmp is not None:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
            return
        # Sin esperar: con la cache llena, recorrerla tarda segundos en un
        # telefono y pararia los hilos de almacenamiento (tambien el audio).
        # Lo que no se sume aqui lo corrige el proximo recorrido.
        if not self._lock.acquire(blocking=False):
            return
        try:
            if self._total is not None:
                self._total += len(data)
            if self._total is None or self._total > self.budget_bytes:
                self._trim_locked()
        finally:
            self._lock.release()

    def _trim_locked(self) -> None:
        """Mira la carpeta y, si se pasa, borra lo mas viejo hasta el 90 %."""
        files = []
        total = 0
        now = time.time()
        try:
            with os.scandir(self.root) as entries:
                for entry in entries:
                    try:
                        stat = entry.stat()
                        if not entry.name.endswith(".part"):
                            files.append((stat.st_mtime, stat.st_size,
                                          entry.path))
                            total += stat.st_size
                        elif now - stat.st_mtime > _STALE_PART_S:
                            os.unlink(entry.path)
                    except OSError:
                        continue
        except OSError:
            return
        if total > self.budget_bytes:
            # Con margen: la proxima escritura no vuelve a recorrer la carpeta.
            for _mtime, size, path in sorted(files):
                if total <= self.budget_bytes * 0.9:
                    break
                try:
                    os.unlink(path)
                    total -= size
                except OSError:
                    continue
        self._total = total
