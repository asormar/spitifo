"""El libro del descubrimiento semanal: `made-<device>.json` (T118).

Aparte de `made.py` porque el storage lo importa al arrancar y tiene que ser
ligero: aqui no hay red ni importadores.
"""
from __future__ import annotations

import json
import logging
import threading
from dataclasses import dataclass, field
from datetime import date

log = logging.getLogger("spitifo.made")

MADE_PREFIX = "made-"
VERSION = 1
#: Semanas que se recuerdan para no repetir; enteras, solo las dos ultimas.
WEEKS_KEPT = 8
WEEKS_FULL = 2
#: Uno para todo el proceso: un adapter retirado con la subida en vuelo no
#: puede crear un segundo archivo mientras el nuevo escribe el suyo.
_LOCK = threading.RLock()


# ------------------------------------------------------- libro de las semanas
def _week_ok(key: object, raw: object) -> bool:
    if not isinstance(key, str) or not isinstance(raw, dict):
        return False
    try:
        date.fromisoformat(key)
    except ValueError:
        return False
    at = raw.get("at")
    return (isinstance(at, (int, float)) and not isinstance(at, bool)
            and isinstance(raw.get("ids"), list)
            and isinstance(raw.get("groups", []), list))


@dataclass
class MadeBook:
    """Semanas hechas: `{lunes: {at, ids, artists, groups}}`."""

    weeks: dict[str, dict] = field(default_factory=dict)

    def to_bytes(self) -> bytes:
        return json.dumps({"version": VERSION, "weeks": self.weeks},
                          sort_keys=True, ensure_ascii=False).encode("utf-8")

    @classmethod
    def from_bytes(cls, data: bytes) -> "MadeBook":
        payload = json.loads(data.decode("utf-8"))
        if not isinstance(payload, dict) or payload.get("version") != VERSION:
            raise ValueError("made: formato desconocido")
        weeks = payload.get("weeks")
        if not isinstance(weeks, dict):
            raise ValueError("made: sin weeks")
        return cls({k: w for k, w in weeks.items() if _week_ok(k, w)})

    def merged(self, other: "MadeBook") -> "MadeBook":
        """Por semana gana la que se hizo antes: es la que ya se vio."""
        out = dict(self.weeks)
        for key, week in other.weeks.items():
            old = out.get(key)
            if old is None or week["at"] < old["at"]:
                out[key] = week
        return MadeBook(out)

    def trimmed(self) -> "MadeBook":
        keys = sorted(self.weeks, reverse=True)[:WEEKS_KEPT]
        out = {}
        for i, key in enumerate(keys):
            week = dict(self.weeks[key])
            if i >= WEEKS_FULL:
                week["groups"] = []
            out[key] = week
        return MadeBook(out)


class MadeStorageMixin:
    """`made-<device>.json`: cada dispositivo escribe solo el suyo."""

    def _made_device(self) -> str:
        raise NotImplementedError

    def _made_list(self) -> list[tuple[str, str]]:
        raise NotImplementedError

    def _made_read(self, ref: str) -> bytes:
        raise NotImplementedError

    def _made_write(self, name: str, data: bytes,
                    ref: str | None = None) -> str:
        raise NotImplementedError

    def load_made(self) -> MadeBook:
        with _LOCK:
            book = MadeBook()
            listing = self._made_list()
            warm = getattr(self, "_warm_small", None)
            if warm is not None:
                warm([ref for ref, _ in listing])
            for ref, name in listing:
                try:
                    book = book.merged(MadeBook.from_bytes(self._made_read(ref)))
                except Exception as exc:
                    log.warning("listas hechas ilegibles %s: %s", name, exc)
            return book

    def save_made_week(self, key: str, week: dict) -> MadeBook:
        """Anade una semana al archivo propio y devuelve el merge de todos."""
        with _LOCK:
            name = f"{MADE_PREFIX}{self._made_device()}.json"
            ref = {file: r for r, file in self._made_list()}.get(name)
            own = MadeBook()
            if ref is not None:
                data = self._made_read(ref)  # sin red no se pisa a ciegas
                try:
                    own = MadeBook.from_bytes(data)
                except ValueError as exc:
                    # Solo guarda listas que se pueden volver a hacer.
                    log.warning("se rehace %s: %s", name, exc)
            own = own.merged(MadeBook({key: week})).trimmed()
            self._made_write(name, own.to_bytes(), ref)
            return self.load_made()
