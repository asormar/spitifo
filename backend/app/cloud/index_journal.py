"""Journal append-only del indice de la biblioteca en la nube.

Una descarga nueva no tendria por que re-subir el indice ENTIERO (2,8 MB a 3000
pistas, ~19 MB a 20000: P-large-library-scale-3). Aca cada cambio del indice
propio se escribe como UNA linea corta en un archivo LOCAL del dispositivo; el
indice de la nube se reescribe solo al compactar.

Formato (NDJSON, una linea por cambio)::

    {"v":1,"n":7,"k":"A/Tema.m4a","e":{...IndexEntry...}}
    {"v":1,"n":8,"k":"A/Viejo.m4a","d":true,"t":1761234567.0}

- `v` version del formato, `n` numero de secuencia (creciente), `k` la clave.
- `e` la entrada completa en un upsert; `d` + `t` un tombstone (borrado).
- Cada linea se escribe con UN `os.write` y un `fsync`, bajo un lock: o entra
  entera o no entra. Una linea a medias (corte de energia) se descarta al leer,
  y se cierra con un salto antes de escribir la siguiente.
- Manda el orden de las lineas, no el reloj: la ultima de cada clave es el
  estado vigente. Como la nube no guarda la secuencia, cada cambio lleva un
  `updated_at` posterior al que reemplaza (`newer_than`).

Hay un journal por biblioteca (`journal_path(..., library)`): lo pendiente de
una cuenta de la nube nunca se aplica al indice de otra; espera a que vuelva.

Una version antigua de la app solo lee `index-<device>.json`, asi que el journal
se compacta (se mergea en el indice y se borra) cada `COMPACT_ENTRIES` cambios,
o despues de `COMPACT_AGE_S` segundos con cambios pendientes, o al cerrar la
app. Eso acota lo atrasada que puede estar una version antigua: como maximo
ese numero de cambios / ese tiempo.

 Modulo neutral: no importa starlette ni el adaptador de Drive.
"""
from __future__ import annotations

import json
import logging
import math
import os
import re
import threading
import time
import weakref
from dataclasses import asdict, replace
from pathlib import Path
from typing import Callable, Iterator

from .library_index import IndexEntry, LibraryIndex, _entry_from_dict

log = logging.getLogger("spitifo.index_journal")

VERSION = 1

#: Compactar despierto de tantos cambios, o de tanto tiempo con pendientes.
COMPACT_ENTRIES = 50
COMPACT_AGE_S = 300.0

PREFIX = "index-journal-"


def journal_path(data_dir: Path, device_id: str, library: str = "") -> Path:
    """Ruta del journal de un dispositivo, dentro del dir de datos de la app.

    `library` identifica la biblioteca a la que van sus cambios. Sin el, es la
    ruta de las versiones anteriores, que tenian un solo journal.
    """
    suffix = f"-{_library_suffix(library)}" if library else ""
    return Path(data_dir) / f"{PREFIX}{device_id}{suffix}.jsonl"


def has_journal_lines(data_dir: Path, device_id: str,
                      library: str | None = None) -> bool:
    """True si el journal antiguo o el de `library` tienen algo escrito. Sin
    `library`, cualquier journal del dispositivo, de cualquier biblioteca."""
    base = f"{PREFIX}{device_id}"
    other = (journal_path(Path(data_dir), device_id, library).name if library
             else f"{base}-*.jsonl")
    for pattern in (f"{base}.jsonl", other):
        for path in Path(data_dir).glob(pattern):
            try:
                if path.stat().st_size:
                    return True
            except OSError:
                continue
    return False


def encode(entry: IndexEntry, seq: int) -> bytes:
    """Una linea del journal para un upsert. Termina en salto de linea."""
    payload = {"v": VERSION, "n": seq, "k": entry.key, "e": asdict(entry)}
    return json.dumps(payload, sort_keys=True, ensure_ascii=False).encode("utf-8") + b"\n"


def encode_delete(key: str, updated_at: float, seq: int) -> bytes:
    """Una linea del journal para un tombstone."""
    payload = {"v": VERSION, "n": seq, "k": key, "d": True, "t": updated_at}
    return json.dumps(payload, sort_keys=True, ensure_ascii=False).encode("utf-8") + b"\n"


def decode(line: bytes) -> tuple[str, IndexEntry | float] | None:
    """Decodifica una linea. None si esta cortada, es de otra version o es basura.

    El segundo elemento es la `IndexEntry` de un upsert o el `updated_at` de un
    borrado (tombstone). Los cambios se aplican siempre en orden de secuencia.
    """
    try:
        raw = json.loads(line.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return None
    if not isinstance(raw, dict) or raw.get("v") != VERSION:
        return None
    key = raw.get("k")
    if not isinstance(key, str) or not key:
        return None
    if raw.get("d") is True:
        try:
            return key, float(raw.get("t", 0.0))
        except (TypeError, ValueError):
            return None
    entry = _entry_from_dict(raw.get("e"))
    if entry is None or entry.key != key:
        return None
    return key, entry


def _lines(path: Path) -> Iterator[tuple[int, tuple[str, IndexEntry | float]]]:
    """Lineas validas con su numero de secuencia, en orden de aparicion."""
    if not path.is_file():
        return
    data = path.read_bytes()
    for line in data.splitlines():
        parsed = decode(line)
        if parsed is None:
            continue
        key, value = parsed
        try:
            seq = int(json.loads(line.decode("utf-8")).get("n", 0))
        except (ValueError, TypeError):
            seq = 0
        yield seq, (key, value)


def _time(value: IndexEntry | float) -> float:
    return value.updated_at if isinstance(value, IndexEntry) else value


def newer_than(entry: IndexEntry, floor: float) -> IndexEntry:
    """`entry`, que reemplaza a algo con hora `floor`, con una hora posterior:
    con el reloj atrasado perderia contra lo que reemplaza."""
    if entry.updated_at > floor:
        return entry
    return replace(entry, updated_at=math.nextafter(floor, math.inf))


def _latest(path: Path) -> tuple[dict[str, IndexEntry | float], int, int]:
    """`(cambios, ultimo_seq, lineas)`: la ultima linea de cada clave.

    Si una linea anterior de la clave tiene una hora mayor (reloj atrasado), la
    ultima la supera: la nube puede tener esa linea anterior ya subida.
    """
    changes: dict[str, IndexEntry | float] = {}
    max_seq = count = 0
    for seq, (key, value) in _lines(path):
        previous = changes.get(key)
        if previous is not None and _time(value) < _time(previous):
            floor = _time(previous)
            value = (newer_than(value, floor) if isinstance(value, IndexEntry)
                     else math.nextafter(floor, math.inf))
        changes[key] = value
        max_seq = max(max_seq, seq)
        count += 1
    return changes, max_seq, count


def _records(path: Path) -> list[tuple[float, dict]]:
    """Las lineas validas de `path` con la hora hasta la que llega la clave de
    cada una (la mayor vista de esa clave: asi, al ordenar por ella, las lineas
    de una clave conservan el orden del archivo)."""
    out: list[tuple[float, dict]] = []
    if not path.is_file():
        return out
    reached: dict[str, float] = {}
    for line in path.read_bytes().splitlines():
        parsed = decode(line)
        if parsed is None:
            continue
        key, value = parsed
        reached[key] = max(reached.get(key, -math.inf), _time(value))
        out.append((reached[key], json.loads(line.decode("utf-8"))))
    return out


def _seq_of(raw: dict) -> int:
    try:
        return int(raw.get("n", 0))
    except (TypeError, ValueError):
        return 0


def _same_change(raw: dict) -> str:
    """Una linea sin su numero de secuencia, para reconocerla repetida."""
    return json.dumps({k: v for k, v in raw.items() if k != "n"},
                      sort_keys=True)


def apply_changes(index: LibraryIndex,
                  changes: dict[str, IndexEntry | float]) -> LibraryIndex:
    """`index` con los cambios de `IndexJournal.snapshot` encima.

    Gana el journal salvo que `index` tenga algo mas nuevo para la clave que
    toda su historia en el journal: una linea ya compactada (o anterior a un
    borrado) no revive datos viejos. No muta `index`; si no cambia nada devuelve
    el mismo objeto, para que `flush_index` siga reconociendo la version que
    esta subiendo.
    """
    out = LibraryIndex(entries=dict(index.entries))
    for key, value in changes.items():
        current = out.entries.get(key)
        if current is not None and current.updated_at > _time(value):
            continue
        if isinstance(value, IndexEntry):
            out.upsert(value)
        else:
            out.remove(key, value)
    return index if out.entries == index.entries else out


class IndexJournal:
    """Journal local de un dispositivo. Todo es sincronico y con lock: lo llama
    el pool de storage, nunca el event loop."""

    def __init__(self, path: Path, *, clock: Callable[[], float] = time.time,
                 compact_entries: int = COMPACT_ENTRIES,
                 compact_age_s: float = COMPACT_AGE_S) -> None:
        self.path = Path(path)
        self._clock = clock
        self._compact_entries = compact_entries
        self._compact_age_s = compact_age_s
        self._lock = threading.Lock()
        self._seq = 0
        self._pending = 0
        #: Desde cuando hay cambios sin subir: de ahi cuenta `compact_age_s`.
        self._pending_since = clock()
        #: Una sola subida del indice a la vez entre los adapters que comparten
        #: el archivo. Se toma sin `_index_lock` tomado.
        self.upload_lock = threading.Lock()

    def load(self) -> dict[str, IndexEntry]:
        """Estado vigente del journal: la ultima entrada por clave.

        Las lineas rotas al final (corte a mitad de escritura) se ignoran. Un
        journal ilegible no tumba la biblioteca: se registra y se sigue con el
        indice de la nube.
        """
        try:
            with self._lock:
                changes, max_seq, count = _latest(self.path)
                self._seq = max(self._seq, max_seq)
                if not self._pending:
                    self._pending_since = self._clock()
                self._pending = count
            return {k: v for k, v in changes.items() if isinstance(v, IndexEntry)}
        except OSError as exc:
            log.warning("no se pudo leer el journal %s: %s", self.path, exc)
            return {}

    def append(self, entries: list[IndexEntry]) -> None:
        """Agrega upserts, UNA linea por entrada, atomicamente.

        Se abre con O_APPEND y cada linea se manda en un solo `os.write` seguido
        de un `fsync`: dos grupos que terminan juntos no se pueden pisar, y un
        corte entre dos lineas no deja una entrada a medias.
        """
        if not entries:
            return
        with self._lock:
            self._write([encode(e, self._seq + i + 1)
                         for i, e in enumerate(entries)])

    def append_delete(self, key: str, updated_at: float) -> None:
        """Agrega un tombstone (la contraparte de `LibraryIndex.remove`)."""
        with self._lock:
            self._write([encode_delete(key, updated_at, self._seq + 1)])

    def _write(self, lines: list[bytes]) -> None:
        """Escribe `lines` al final, con `_lock` tomado.

        Si un corte dejo la ultima linea sin salto, se cierra antes: si no, la
        primera linea nueva se pegaria a ella y se perderia.
        """
        self.path.parent.mkdir(parents=True, exist_ok=True)
        # O_BINARY (solo Windows): sin el, leer el ultimo byte va en modo texto.
        fd = os.open(self.path, os.O_RDWR | os.O_CREAT | os.O_APPEND
                     | getattr(os, "O_BINARY", 0), 0o600)
        try:
            if os.fstat(fd).st_size:
                os.lseek(fd, -1, os.SEEK_END)
                if os.read(fd, 1) != b"\n":
                    os.write(fd, b"\n")
            for line in lines:
                # Un solo write por registro: el kernel no entrecorta una
                # llamada pequena en un archivo local en dos escrituras.
                os.write(fd, line)
            os.fsync(fd)
        finally:
            os.close(fd)
        self._seq += len(lines)
        if not self._pending:
            self._pending_since = self._clock()
        self._pending += len(lines)

    def snapshot(self) -> tuple[dict[str, IndexEntry | float] | None, int]:
        """`(cambios, ultimo_seq)` del journal, sin borrar nada.

        `cambios` es None si no se pudo leer (no es lo mismo que vacio).

        El ultimo seq permite descartar SOLO lo que ya se subio: un cambio que
        llegue mientras se sube el indice queda para la siguiente compactacion.
        """
        try:
            # Con el lock: en Windows, leer mientras `drop_applied` reemplaza
            # el archivo hace fallar a uno de los dos.
            with self._lock:
                changes, max_seq, _count = _latest(self.path)
                # Un `_write` que fallo a medias deja lineas sin contar: lo que
                # se anote desde ahora va despues de lo que se va a descartar.
                self._seq = max(self._seq, max_seq)
        except OSError as exc:
            log.warning("no se pudo leer el journal %s: %s", self.path, exc)
            return None, 0
        return changes, max_seq

    def last_seq(self) -> int:
        """La secuencia mas alta en disco. Levanta OSError."""
        with self._lock:
            _changes, max_seq, _count = _latest(self.path)
            self._seq = max(self._seq, max_seq)
            return max_seq

    def pending_upto(self, seq: int) -> int:
        """Cuantas lineas con secuencia <= `seq` siguen en el diario. Levanta
        OSError."""
        with self._lock:
            return sum(1 for n, _change in _lines(self.path) if n <= seq)

    def drop_applied(self, upto_seq: int) -> None:
        """Saca del journal las lineas con seq <= `upto_seq` (ya subidas).

        Reescribe con replace atomico. Las lineas nuevas que hayan llegado
        mientras subia el indice se conservan: no se pierde ningun cambio.
        """
        with self._lock:
            keep: list[bytes] = []
            if self.path.is_file():
                try:
                    for line in self.path.read_bytes().splitlines(keepends=True):
                        try:
                            seq = int(json.loads(line.decode("utf-8")).get("n", 0))
                        except (ValueError, TypeError, UnicodeDecodeError):
                            # Una linea cortada no se puede haber subido: se
                            # descarta (el lector ya la ignoraba).
                            continue
                        if seq > upto_seq:
                            keep.append(line)
                except OSError as exc:
                    log.warning("no se pudo compactar el journal %s: %s",
                                self.path, exc)
                    return
            try:
                self._replace(b"".join(keep))
            except OSError as exc:
                log.warning("no se pudo reescribir el journal %s: %s",
                            self.path, exc)
                return
            self._seq = max(self._seq, upto_seq)
            self._pending = len(keep)
            # Lo que queda llego mientras subia: su plazo empieza ahora.
            self._pending_since = self._clock()

    def absorb(self, legacy: "IndexJournal", after_seq: int = 0,
               only: set[str] | None = None) -> None:
        """Suma las lineas de `legacy` a este journal y borra aquel.

        Se intercalan por hora sin alterar el orden de las lineas de cada clave
        en cada archivo: para una clave que esta en los dos gana el cambio mas
        nuevo. Las que entran
        llevan una secuencia posterior a las de aqui, asi que una subida en
        curso no las descarta. Una linea que ya esta (un corte antes de borrar
        `legacy`) no se repite. Levanta OSError sin perder nada.

        Con `after_seq`, solo pasan las lineas de `legacy` con secuencia mayor;
        las demas se quedan en el. Con `only`, solo las de esas claves (todas
        las de cada una, para no alterar su orden).
        """
        with legacy._lock, self._lock:
            records = _records(legacy.path)

            def moves(raw: dict) -> bool:
                return (_seq_of(raw) > after_seq
                        and (only is None or raw["k"] in only))

            incoming = [r for r in records if moves(r[1])]
            stay = [raw for _at, raw in records if not moves(raw)]
            if incoming:
                mine = _records(self.path)
                seen = {_same_change(raw) for _at, raw in mine}
                _changes, max_seq, _count = _latest(self.path)
                seq = max(self._seq, max_seq)
                added: list[tuple[float, dict]] = []
                for at, raw in incoming:
                    if _same_change(raw) not in seen:
                        seq += 1
                        added.append((at, {**raw, "n": seq}))
                lines = [json.dumps(raw, sort_keys=True,
                                    ensure_ascii=False).encode("utf-8") + b"\n"
                         for _at, raw in sorted(mine + added,
                                                key=lambda item: item[0])]
                self._replace(b"".join(lines))
                self._seq = seq
                if not self._pending:
                    self._pending_since = self._clock()
                self._pending = len(lines)
            if stay:
                legacy._replace(b"".join(
                    json.dumps(raw, sort_keys=True, ensure_ascii=False)
                    .encode("utf-8") + b"\n" for raw in stay))
            else:
                legacy.path.unlink(missing_ok=True)
            legacy._pending = len(stay)

    def _replace(self, data: bytes) -> None:
        """Reescribe el archivo con replace atomico. Con `_lock` tomado."""
        tmp = self.path.with_name(f".{self.path.name}.{os.getpid()}.tmp")
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with open(tmp, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, self.path)

    def should_compact(self) -> bool:
        """True si ya toca fundir el journal en el indice de la nube."""
        with self._lock:
            if not self._pending:
                return False
            return (self._pending >= self._compact_entries
                    or self._clock() - self._pending_since
                    >= self._compact_age_s)

    def clear(self) -> None:
        """Vacia el journal con replace atomico (nunca queda un archivo a medias).

        Se llama DESPUES de subir el indice con todos los cambios aplicados. Si
        el proceso se corta entre las dos cosas, el journal se vuelve a aplicar:
        los upserts son idempotentes (`updated_at` no cambia), asi que no se
        pierde ni se duplica nada.
        """
        with self._lock:
            try:
                self._replace(b"")
            except OSError as exc:
                log.warning("no se pudo vaciar el journal %s: %s", self.path, exc)
                return
            self._seq = 0
            self._pending = 0

    def stats(self) -> dict:
        """Para `/api/storage`: cuantos cambios tiene y que tan atrasada puede
        estar una version antigua que solo lee el indice."""
        with self._lock:
            return {
                "pending": self._pending,
                "compact_after_entries": self._compact_entries,
                "compact_after_seconds": self._compact_age_s,
                "old_client_max_pending": max(self._pending, self._compact_entries),
            }


#: Un solo `IndexJournal` por archivo mientras alguien lo use: dos adapters de la
#: misma biblioteca comparten lock y secuencia.
_SHARED: "weakref.WeakValueDictionary[str, IndexJournal]" = (
    weakref.WeakValueDictionary())
_SHARED_LOCK = threading.Lock()


def shared_journal(path: Path, *,
                   clock: Callable[[], float] = time.time) -> IndexJournal:
    """El `IndexJournal` de `path`; el reloj es el de quien lo crea."""
    key = os.path.normcase(os.path.abspath(path))
    with _SHARED_LOCK:
        journal = _SHARED.get(key)
        if journal is None:
            journal = _SHARED[key] = IndexJournal(path, clock=clock)
        return journal


def _library_suffix(library: str) -> str:
    return re.sub(r"[^A-Za-z0-9_-]", "_", library)


def _owner_file(legacy: Path) -> Path:
    return legacy.with_suffix(".owner")


def claim_legacy(legacy: Path, library: str | None) -> None:
    """Anota de que biblioteca es el journal sin biblioteca de la version
    anterior: la ultima que esta app tenia en disco al verlo por primera vez.
    Sin esa marca, lo adoptaria la primera cuenta que se lea, que puede ser
    otra. No cambia una marca ya puesta ni anota nada sin `library`."""
    try:
        owner = _owner_file(legacy)
        if (not library or owner.exists() or not legacy.is_file()
                or not legacy.stat().st_size):
            return
        tmp = owner.with_name(f".{owner.name}.{os.getpid()}.tmp")
        tmp.write_text(library, encoding="utf-8")
        os.replace(tmp, owner)
    except OSError as exc:
        log.warning("no se pudo anotar de quien es el journal %s: %s",
                    legacy, exc)


def _is_owner(legacy: Path, path: Path) -> bool:
    """False si `legacy` es de otra biblioteca que la del journal `path`."""
    try:
        library = _owner_file(legacy).read_text(encoding="utf-8").strip()
    except OSError:
        return True
    return not library or path.name == (
        f"{legacy.stem}-{_library_suffix(library)}{legacy.suffix}")


def adopt(legacy: Path, path: Path) -> None:
    """Pasa lo del journal sin biblioteca (version anterior) a `path`. Si falla,
    queda donde estaba para la proxima vez. Si se sabe que es de otra
    biblioteca, espera a que se lea esa."""
    try:
        if not legacy.is_file() or not legacy.stat().st_size:
            return
        if not _is_owner(legacy, path):
            log.warning("el journal anterior %s es de otra biblioteca: "
                        "espera a que vuelva", legacy)
            return
        shared_journal(path).absorb(shared_journal(legacy))
    except OSError as exc:
        log.warning("no se pudo retomar el journal %s: %s", legacy, exc)
