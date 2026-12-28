"""Historial de escucha (ADR 0003, seccion Listening data).

Un evento es una foto de una sesion de escucha:

    {t, k, d, l, p, r, o, dev}

- `t`: segundos unix del cierre de la sesion.
- `k`: clave de la biblioteca.
- `d`: duracion de la pista en ms.
- `l`: tiempo escuchado en ms.
- `p`: posicion en ms al cerrar la sesion (extension del ADR; sirve para
  reanudar).
- `r`: motivo del cierre (`end|next|prev|change|close`).
- `o`: resultado (`play|skip|partial`).
- `dev`: dispositivo que escribe el evento.
- `a`: artista (opcional), solo en eventos de canciones guardadas. `k` puede ser
  una clave de biblioteca o un id de cancion guardada (ADR 0004); con id no hay
  ruta de la que sacar el artista y lo trae este campo.

Igual que las playlists, cada dispositivo escribe SOLO sus archivos y la vista
se arma mergeando todos:

    listens-<device>-YYYY-MM.json   eventos de ese mes
    listenagg-<device>.json         contadores por pista y artista

El mes y el agregado se suben A LA VEZ, asi que uno puede fallar y el otro no.
Cada uno lleva las huellas (`event_id`) de lo que quizas el otro no tiene:

    mes["fresh"]            eventos que el agregado no contaba al escribirlo
    agregado["recent"][m]   eventos contados que el mes quiza no tiene

Esta en `fresh` y no en `recent` = falta contarlo. Esta en `recent`, o en el mes
sin estar en `fresh` = ya contado. Ver `reconcile_month`.

En la nube las escuchas se anotan primero en disco (`PendingListens`) y suben
juntas: ver `CloudStorage.append_listens`.

Este modulo es la parte pura (validacion, serializacion, score y merge) mas un
mixin con el flujo de lectura-modificacion-escritura. Los adapters de `storage`
ponen las cuatro operaciones de archivo.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path

from . import saved
from .storage import validate_key

#: Clave de un mes en `recent` del agregado.
_MONTH_KEY = re.compile(r"\d{4}-\d{2}")

log = logging.getLogger(__name__)

#: Version del formato. Un major distinto se rechaza en vez de adivinar.
VERSION = 1

#: Limites de la API.
MAX_EVENTS = 200
MAX_ARTIST_LEN = 200

#: Artista de una cancion guardada que no trajo el nombre con el evento.
UNKNOWN_ARTIST = "Artista desconocido"

REASONS = frozenset({"end", "next", "prev", "change", "close"})
OUTCOMES = frozenset({"play", "skip", "partial"})

MONTH_PREFIX = "listens-"
AGG_PREFIX = "listenagg-"

#: El candado de la lectura-modificacion-escritura de escuchar es UNO para
#: todo el proceso, no por adapter: un adapter retirado puede tener un
#: `append_listens` en vuelo creando el mes/agregado mientras el nuevo crea
#: los suyos para el mismo dispositivo, y serian dos archivos por nombre.
_LOCK = threading.RLock()

#: Vida media del score, en dias. Es un valor inicial para ajustar en la
#: sesion de recomendaciones (ADR 0003).
HALF_LIFE_DAYS = 60.0

_MONTH_FILE_RE = re.compile(
    r"^" + re.escape(MONTH_PREFIX) + r"(?P<dev>.+)-(?P<month>\d{4}-\d{2})\.json$")
_AGG_FILE_RE = re.compile(
    r"^" + re.escape(AGG_PREFIX) + r"(?P<dev>.+)\.json$")


class ListenFormatError(ValueError):
    """El `listens-*`/`listenagg-*` remoto no tiene el formato que se entiende."""


# ------------------------------------------------------------------- eventos
def _is_int(value: object) -> bool:
    """Entero de verdad: `bool` es subclase de `int` y no es un numero."""
    return isinstance(value, int) and not isinstance(value, bool)


def _key_ok(key: str) -> bool:
    """Clave de archivo o id de cancion guardada."""
    try:
        validate_key(key)
        return True
    except ValueError:
        pass
    try:
        saved.validate_song_id(key)
        return True
    except ValueError:
        return False


def validate_event(raw: object) -> dict:
    """Valida un evento de la API y lo devuelve sin `dev`.

    La API no acepta `dev`: lo pone el backend con el id de ESTE dispositivo.
    `a` es opcional y solo aparece en la respuesta si el cliente lo mando.
    Levanta `ValueError` con un mensaje corto en castellano.
    """
    if not isinstance(raw, dict):
        raise ValueError("cada evento tiene que ser un objeto")
    t = raw.get("t")
    if not _is_int(t) or t < 0:
        raise ValueError("t tiene que ser un entero de segundos")
    key = raw.get("k")
    if not isinstance(key, str):
        raise ValueError("k tiene que ser texto")
    if not _key_ok(key):
        raise ValueError("k invalida: ni clave de biblioteca ni id de cancion")
    artist = raw.get("a")
    if artist is not None:
        if not isinstance(artist, str):
            raise ValueError("a tiene que ser texto")
        artist = artist.strip()
        if len(artist) > MAX_ARTIST_LEN:
            raise ValueError("a es demasiado largo")
    d = raw.get("d")
    if not _is_int(d) or d < 0:
        raise ValueError("d tiene que ser un entero de milisegundos")
    l = raw.get("l")
    if not _is_int(l) or l < 0:
        raise ValueError("l tiene que ser un entero de milisegundos")
    p = raw.get("p")
    if not _is_int(p) or p < 0:
        raise ValueError("p tiene que ser un entero de milisegundos")
    reason = raw.get("r")
    if reason not in REASONS:
        raise ValueError("r tiene que ser end, next, prev, change o close")
    outcome = raw.get("o")
    if outcome not in OUTCOMES:
        raise ValueError("o tiene que ser play, skip o partial")
    event = {"t": t, "k": key, "d": d, "l": l, "p": p,
             "r": reason, "o": outcome}
    if artist:
        event["a"] = artist
    return event


def validate_events(raw: object) -> list[dict]:
    """Valida la lista completa de un POST (maximo `MAX_EVENTS`)."""
    if not isinstance(raw, list):
        raise ValueError("events tiene que ser una lista")
    if len(raw) > MAX_EVENTS:
        raise ValueError(f"no se aceptan mas de {MAX_EVENTS} eventos")
    return [validate_event(item) for item in raw]


def _event_from_storage(raw: object) -> dict | None:
    """Evento leido de un archivo. None si le falta algo o viene mal formado."""
    try:
        event = validate_event(raw)
    except ValueError:
        return None
    dev = raw.get("dev") if isinstance(raw, dict) else None
    if not isinstance(dev, str) or not dev:
        return None
    event["dev"] = dev
    return event


def month_of(seconds: int) -> str:
    """`YYYY-MM` en UTC del instante dado."""
    tm = time.gmtime(int(seconds))
    return f"{tm.tm_year:04d}-{tm.tm_mon:02d}"


def _month_index(month: str) -> int:
    year, mon = month.split("-")
    return int(year) * 12 + int(mon) - 1


def cutoff_month(now: float) -> str:
    """Primer mes que NO se pliega: el que esta a 12 meses de `now`."""
    tm = time.gmtime(int(now))
    index = tm.tm_year * 12 + (tm.tm_mon - 1) - 12
    year, mon = divmod(index, 12)
    return f"{year:04d}-{mon + 1:02d}"


def is_old_month(month: str, cutoff: str) -> bool:
    return _month_index(month) < _month_index(cutoff)


def month_file(device: str, month: str) -> str:
    return f"{MONTH_PREFIX}{device}-{month}.json"


def agg_file(device: str) -> str:
    return f"{AGG_PREFIX}{device}.json"


def parse_month_file(name: str) -> tuple[str, str] | None:
    """`(device, month)` desde `listens-<dev>-YYYY-MM.json`, o None."""
    found = _MONTH_FILE_RE.match(name)
    if not found:
        return None
    return found.group("dev"), found.group("month")


def parse_agg_file(name: str) -> str | None:
    """Device id desde `listenagg-<dev>.json`, o None."""
    found = _AGG_FILE_RE.match(name)
    return found.group("dev") if found else None


def artist_of(key: str, a: str | None = None) -> str:
    """Artista de una clave o de una cancion guardada.

    Un id guardado (`yt:`, `ia:`) no es una ruta: su artista viene en `a` del
    evento, o se dice que no se sabe. Las claves normales son
    `<Artista>/<Artista> - <Titulo>.<ext>`, asi que el artista es el primer
    segmento. Sin carpeta se usa la parte anterior a `" - "` del nombre; si
    tampoco esta, el nombre sin extension.
    """
    try:
        saved.validate_song_id(key)
    except ValueError:
        pass
    else:
        return a or UNKNOWN_ARTIST
    if "/" in key:
        first = key.split("/", 1)[0]
        if first:
            return first
    name = key.rsplit("/", 1)[-1]
    if " - " in name:
        return name.split(" - ", 1)[0]
    dot = name.rfind(".")
    return name[:dot] if dot > 0 else name


def event_id(event: dict) -> str:
    """Huella de un evento: el mismo evento reenviado da la misma."""
    raw = json.dumps(event, sort_keys=True)
    return hashlib.sha256(raw.encode("ascii")).hexdigest()[:16]


def _id_list(raw: object) -> list[str]:
    if not isinstance(raw, list):
        return []
    return [item for item in raw if isinstance(item, str)]


# --------------------------------------------------------- serializacion
@dataclass
class ListenMonth:
    """Eventos de UN mes de UN dispositivo."""

    events: list[dict] = field(default_factory=list)
    version: int = VERSION
    fresh: list[str] = field(default_factory=list)

    def to_bytes(self) -> bytes:
        """JSON UTF-8 estable: los eventos van ordenados por tiempo."""
        events = sorted(self.events,
                        key=lambda e: (e.get("t", 0), e.get("dev", ""),
                                       e.get("k", ""), e.get("r", ""),
                                       e.get("o", ""), e.get("l", 0)))
        payload = {"version": self.version, "events": events}
        if self.fresh:
            payload["fresh"] = sorted(self.fresh)
        return json.dumps(payload, sort_keys=True,
                          ensure_ascii=False).encode("utf-8")

    @classmethod
    def from_bytes(cls, data: bytes) -> "ListenMonth":
        try:
            payload = json.loads(data.decode("utf-8"))
        except (UnicodeDecodeError, ValueError) as exc:
            raise ListenFormatError("los listens no son JSON valido") from exc
        if not isinstance(payload, dict):
            raise ListenFormatError("los listens no son un objeto JSON")
        if payload.get("version") != VERSION:
            raise ListenFormatError(
                f"version de listens desconocida: {payload.get('version')!r}")
        events = payload.get("events")
        if not isinstance(events, list):
            raise ListenFormatError("los listens no traen events")
        return cls(events=[e for e in map(_event_from_storage, events) if e],
                   fresh=_id_list(payload.get("fresh")))


@dataclass
class Metric:
    """Contadores de una pista o un artista."""

    plays: int = 0
    skips: int = 0
    listened_ms: int = 0
    last: int = 0
    score: float = 0.0
    # Extension necesaria para resumir sin releer los eventos: posicion y
    # duracion del ultimo evento, y su resultado.
    pos: int = 0
    dur: int = 0
    o: str = ""

    def to_dict(self) -> dict:
        return {"plays": self.plays, "skips": self.skips,
                "listened_ms": self.listened_ms, "last": self.last,
                "score": self.score, "pos": self.pos, "dur": self.dur,
                "o": self.o}

    @classmethod
    def from_dict(cls, raw: object) -> "Metric | None":
        if not isinstance(raw, dict):
            return None
        values = {}
        for name in ("plays", "skips", "listened_ms", "last", "pos", "dur"):
            value = raw.get(name, 0)
            if not _is_int(value) or value < 0:
                return None
            values[name] = value
        score = raw.get("score", 0.0)
        if isinstance(score, bool) or not isinstance(score, (int, float)):
            return None
        outcome = raw.get("o", "")
        if outcome not in OUTCOMES and outcome != "":
            return None
        return cls(score=float(score), o=outcome, **values)


@dataclass
class ListenAggregate:
    """Agregado de UN dispositivo."""

    tracks: dict[str, Metric] = field(default_factory=dict)
    artists: dict[str, Metric] = field(default_factory=dict)
    folded_through: str | None = None
    version: int = VERSION
    recent: dict[str, list[str]] = field(default_factory=dict)

    def to_bytes(self) -> bytes:
        payload = {
            "version": self.version,
            "tracks": {k: self.tracks[k].to_dict()
                       for k in sorted(self.tracks)},
            "artists": {k: self.artists[k].to_dict()
                        for k in sorted(self.artists)},
            "folded_through": self.folded_through,
        }
        if self.recent:
            payload["recent"] = self.recent
        return json.dumps(payload, sort_keys=True,
                          ensure_ascii=False).encode("utf-8")

    @classmethod
    def from_bytes(cls, data: bytes) -> "ListenAggregate":
        try:
            payload = json.loads(data.decode("utf-8"))
        except (UnicodeDecodeError, ValueError) as exc:
            raise ListenFormatError("el agregado no es JSON valido") from exc
        if not isinstance(payload, dict):
            raise ListenFormatError("el agregado no es un objeto JSON")
        if payload.get("version") != VERSION:
            raise ListenFormatError(
                f"version del agregado desconocida: {payload.get('version')!r}")
        tracks = payload.get("tracks", {})
        artists = payload.get("artists", {})
        if not isinstance(tracks, dict) or not isinstance(artists, dict):
            raise ListenFormatError("el agregado no trae tracks/artists")
        folded = payload.get("folded_through")
        if folded is not None and not isinstance(folded, str):
            raise ListenFormatError("folded_through invalido")
        recent = payload.get("recent")
        if not isinstance(recent, dict):
            recent = {}
        return cls(
            tracks={k: m for k, m in ((k, Metric.from_dict(v))
                                      for k, v in tracks.items()) if m},
            artists={k: m for k, m in ((k, Metric.from_dict(v))
                                       for k, v in artists.items()) if m},
            folded_through=folded,
            # Solo meses AAAA-MM: una clave rara (archivo danado o editado a
            # mano) haria fallar todos los appends al plegar.
            recent={month: _id_list(ids) for month, ids in recent.items()
                    if isinstance(month, str) and _MONTH_KEY.fullmatch(month)},
        )


# ------------------------------------------------------------------ score
def decay(score: float, seconds: float) -> float:
    """Aplica la vida media de 60 dias a un score."""
    if score <= 0 or seconds <= 0:
        return max(0.0, score)
    return max(0.0, score * 2.0 ** (-(seconds / 86400.0) / HALF_LIFE_DAYS))


def _apply_metric(metric: Metric, event: dict) -> None:
    """Suma UN evento a un contador.

    El score se decae hasta el instante del evento y despues se aplica el
    resultado. Un evento viejo (fuera de orden) no hace crecer el score por
    decaer "negativo": solo suma su delta.
    """
    when = event["t"]
    if metric.last and when > metric.last:
        metric.score = decay(metric.score, when - metric.last)
    outcome = event["o"]
    if outcome == "play":
        metric.plays += 1
        metric.score += 1.0
    elif outcome == "skip":
        metric.skips += 1
        metric.score = max(0.0, metric.score - 0.5)
    metric.score = max(0.0, metric.score)
    metric.listened_ms += event["l"]
    if when >= metric.last:
        metric.last = when
        metric.pos = event["p"]
        metric.dur = event["d"]
        metric.o = outcome


def apply_event(aggregate: ListenAggregate, event: dict) -> None:
    """Suma un evento a la pista y al artista."""
    metric = aggregate.tracks.setdefault(event["k"], Metric())
    _apply_metric(metric, event)
    artist = aggregate.artists.setdefault(
        artist_of(event["k"], event.get("a")), Metric())
    _apply_metric(artist, event)


def apply_events(aggregate: ListenAggregate, events: list[dict]) -> None:
    """Aplica un lote en orden temporal (el score depende del orden)."""
    for event in sorted(events, key=lambda e: e["t"]):
        apply_event(aggregate, event)


def reconcile_month(month: ListenMonth, recent: list[str],
                    batch: list[dict]) -> tuple[list[dict], list[str], bool]:
    """Pone de acuerdo UN mes, el agregado y los eventos que llegan.

    `recent` es la lista del agregado para ese mes. Agrega a `month` lo que le
    falte del lote y devuelve `(por contar, recent nuevo, hay que subir el
    mes)`. Con las dos listas, cualquiera de las dos subidas puede fallar,
    varias veces seguidas, sin perder ni repetir un evento.
    """
    stored = {event_id(e): e for e in month.events}
    sent = {event_id(e): e for e in batch}
    fresh, counted = set(month.fresh), set(recent)
    uncounted = [i for i in stored if i in fresh and i not in counted]
    new = [i for i in sent if i not in stored and i not in counted]
    missing = [i for i in sent if i not in stored]
    pending = [stored[i] for i in uncounted] + [sent[i] for i in new]
    # Se conserva lo que el mes que HOY esta subido lista en `fresh` (si su
    # subida falla, sigue ahi) y lo contado que todavia no llego al mensual.
    keep = fresh | set(new) | (counted - stored.keys())
    if missing:
        month.events.extend(sent[i] for i in missing)
        month.fresh = uncounted + new
    return pending, sorted(keep), bool(missing)


def merge_aggregates(aggregates: list[ListenAggregate],
                     now: float) -> ListenAggregate:
    """Merge de los agregados de todos los dispositivos.

    Los contadores se suman y `last` es el maximo. El score se recalcula por
    dispositivo y se suma ya decaido hasta `now`: es una aproximacion correcta
    (cada dispositivo guarda su score al instante de su ultimo evento) y evita
    reconstruir la historia completa desde los eventos, que ya pueden estar
    plegados.
    """
    merged = ListenAggregate()
    for aggregate in aggregates:
        merged.folded_through = max(filter(None, [
            merged.folded_through, aggregate.folded_through]), default=None)
        for source, target in ((aggregate.tracks, merged.tracks),
                               (aggregate.artists, merged.artists)):
            for key, metric in source.items():
                hit = target.get(key)
                if hit is None:
                    hit = Metric()
                    target[key] = hit
                hit.plays += metric.plays
                hit.skips += metric.skips
                hit.listened_ms += metric.listened_ms
                hit.score = max(0.0, hit.score + decay(
                    metric.score, max(0, now - metric.last)))
                if metric.last > hit.last or (
                        metric.last == hit.last and metric.o
                        and not hit.o):
                    hit.last = metric.last
                    hit.pos = metric.pos
                    hit.dur = metric.dur
                    hit.o = metric.o
    for metric in (*merged.tracks.values(), *merged.artists.values()):
        metric.score = max(0.0, metric.score)
    return merged


def summary(aggregates: list[ListenAggregate], now: float) -> dict:
    """Respuesta de GET /api/listens/summary."""
    merged = merge_aggregates(aggregates, now)
    tracks = {
        key: {"plays": m.plays, "skips": m.skips,
              "listened_ms": m.listened_ms, "last": m.last,
              "score": m.score, "pos": m.pos, "dur": m.dur}
        for key, m in merged.tracks.items()
    }
    recent = [
        {"key": key, "last": m.last, "pos": m.pos, "dur": m.dur, "o": m.o}
        for key, m in merged.tracks.items() if m.last
    ]
    recent.sort(key=lambda e: (-e["last"], e["key"]))
    return {"tracks": tracks, "recent": recent[:30]}


# ------------------------------------------------------- pendientes de subir
#: Candado del archivo de pendientes. No es `_LOCK`: ese se tiene tomado
#: durante las subidas, y anotar una escucha no puede esperar a la red.
_PENDING_LOCK = threading.Lock()


@contextmanager
def file_lock(path: Path):
    """Candado entre PROCESOS (dos apps sobre los mismos datos). `OSError` si
    otro no lo suelta (en Windows, a los 10 s). Si el archivo no se puede ni
    abrir (disco lleno) se sigue sin candado, como antes."""
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        f = open(path, "a+b")
    except OSError as exc:
        log.warning("sin candado entre procesos: %s", exc)
        yield
        return
    with f:
        if os.name == "nt":
            import msvcrt
            f.seek(0)
            msvcrt.locking(f.fileno(), msvcrt.LK_LOCK, 1)
            try:
                yield
            finally:
                f.seek(0)
                msvcrt.locking(f.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            import fcntl
            fcntl.flock(f.fileno(), fcntl.LOCK_EX)
            yield           # se suelta al cerrar


class PendingListens:
    """Escuchas anotadas en disco que todavia no subieron (solo la nube).

    Una linea JSON por evento: `{"v": 1, "mark": <sesion>, "e": {...}}`.
    `mark` es la marca del inicio de sesion (`tokens.account_mark`) y, aparte,
    `owners_path` recuerda de que cuenta fue cada marca: asi lo de una cuenta
    nunca sube a otra. Una linea cortada (corte a mitad de escritura) se
    ignora. Repetir un evento no lo cuenta dos veces: de eso se ocupa
    `reconcile_month`.
    """

    def __init__(self, path: Path) -> None:
        self.path = Path(path)
        self.owners_path = self.path.with_suffix(".owners.json")
        self._lock_path = self.path.with_suffix(".lock")
        self.flush_lock_path = self.path.with_suffix(".flush.lock")

    @contextmanager
    def _locked(self):
        with _PENDING_LOCK, file_lock(self._lock_path):
            yield

    def owners(self) -> dict[str, str]:
        """`{marca: id de la cuenta}`. Ilegible = no se sabe nada."""
        try:
            found = json.loads(self.owners_path.read_bytes())
        except (OSError, ValueError):
            return {}
        return found if isinstance(found, dict) else {}

    def remember(self, mark: str, account: str) -> None:
        """Anota de que cuenta es `mark`. Lo primero que se supo no cambia. Si
        no se puede escribir, solo hay menos con que probar de quien es."""
        try:
            with self._locked():
                owners = self.owners()
                if mark not in owners:
                    owners[mark] = account
                    self._replace(self.owners_path,
                                  json.dumps(owners).encode("utf-8"))
        except OSError as exc:
            log.warning("no se pudo anotar la cuenta: %s", exc)

    def _replace(self, path: Path, data: bytes) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
        with open(tmp, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)

    def append(self, mark: str, events: list[dict]) -> None:
        """Agrega con `fsync`. Levanta `OSError` (disco lleno)."""
        data = b"".join(
            json.dumps({"v": VERSION, "mark": mark, "e": event},
                       sort_keys=True, ensure_ascii=False).encode("utf-8")
            + b"\n" for event in events)
        with self._locked():
            fd = os.open(self.path, os.O_RDWR | os.O_CREAT | os.O_APPEND
                         | getattr(os, "O_BINARY", 0), 0o600)
            try:
                if os.fstat(fd).st_size:
                    os.lseek(fd, -1, os.SEEK_END)
                    if os.read(fd, 1) != b"\n":
                        data = b"\n" + data
                while data:
                    data = data[os.write(fd, data):]
                os.fsync(fd)
            finally:
                os.close(fd)

    def _lines(self) -> list[tuple[str | None, dict | None, bytes]]:
        """Las lineas que hay que conservar. `(None, None, linea)`: un objeto
        que esta version no entiende (una mas nueva); la basura se descarta."""
        try:
            raw = self.path.read_bytes()
        except FileNotFoundError:
            return []
        out = []
        for line in raw.splitlines():
            try:
                item = json.loads(line.decode("utf-8"))
            except (UnicodeDecodeError, ValueError):
                continue
            if not isinstance(item, dict):
                continue
            mark, event = item.get("mark"), _event_from_storage(item.get("e"))
            if item.get("v") == VERSION and isinstance(mark, str) and event:
                out.append((mark, event, line))
            else:
                out.append((None, None, line))
        return out

    def read(self) -> list[tuple[str, dict]]:
        """`(marca, evento)`, en el orden en que se anotaron."""
        with _PENDING_LOCK:
            return [(mark, event) for mark, event, _line in self._lines()
                    if mark is not None]

    def remove(self, marks: set[str], ids: set[str]) -> None:
        """Saca lo ya subido; lo anotado mientras subia se queda."""
        with self._locked():
            keep = [line + b"\n" for mark, event, line in self._lines()
                    if mark not in marks or event_id(event) not in ids]
            if keep:
                self._replace(self.path, b"".join(keep))
            else:
                self.path.unlink(missing_ok=True)


# ------------------------------------------------------- flujo de archivos
class ListensStorageMixin:
    """Lectura-modificacion-escritura de los archivos de escucha.

    Los adapters solo implementan las cuatro operaciones de archivo. Cada
    dispositivo escribe su propio `listens-*` y `listenagg-*`, asi que no hay
    escritura condicional: el lock serializa las peticiones del proceso. Los
    meses de mas de 12 meses se pliegan (se borran) cuando el agregado que los
    cuenta ya esta subido.
    """

    # ------------------------------------------------------------- hooks
    def _listens_device(self) -> str:
        raise NotImplementedError

    def _listens_list(self) -> list[tuple[str, str]]:
        """`(ref, name)` de los archivos `listens-*` y `listenagg-*`."""
        raise NotImplementedError

    def _listens_read(self, ref: str) -> bytes:
        raise NotImplementedError

    def _listens_write(self, name: str, data: bytes,
                       ref: str | None = None) -> str:
        """Crea (ref None) o reemplaza y devuelve la ref nueva."""
        raise NotImplementedError

    def _listens_delete(self, ref: str) -> None:
        raise NotImplementedError

    def _listens_pending_events(self) -> list[dict]:
        """Eventos propios aceptados que aun no estan en los archivos."""
        return []

    # ------------------------------------------------------------ internos
    def _listens_lock(self) -> threading.RLock:
        return _LOCK

    def _read_aggregate(self, ref: str | None) -> tuple[ListenAggregate, bool]:
        """`(agregado, ilegible)`. Ausente = vacio y legible."""
        if ref is None:
            return ListenAggregate(), False
        try:
            return ListenAggregate.from_bytes(self._listens_read(ref)), False
        except Exception as exc:  # red o formato: no se pisa a ciegas
            log.warning("agregado de escucha ilegible: %s", exc)
            return ListenAggregate(), True

    def _read_month(self, ref: str | None) -> tuple[ListenMonth, bool]:
        if ref is None:
            return ListenMonth(), False
        try:
            return ListenMonth.from_bytes(self._listens_read(ref)), False
        except Exception as exc:
            log.warning("mes de escucha ilegible: %s", exc)
            return ListenMonth(), True

    def _all_events_for(self, device: str,
                        files: dict[str, str]) -> list[dict]:
        events: list[dict] = []
        for name, ref in files.items():
            parsed = parse_month_file(name)
            if not parsed or parsed[0] != device:
                continue
            month, unreadable = self._read_month(ref)
            if unreadable:
                continue
            events.extend(month.events)
        return events

    def _listens_write_all(
            self, writes: list[tuple[str, bytes, str | None]],
            parallel: bool) -> dict[str, str]:
        """Sube cada `(name, data, ref)` y devuelve `{name: ref nueva}`.

        En paralelo se espera a TODAS antes de levantar el primer error: el
        candado no se puede soltar con una subida todavia en vuelo.
        """
        if not parallel or len(writes) < 2:
            return {write[0]: self._listens_write(*write) for write in writes}
        with ThreadPoolExecutor(max_workers=min(4, len(writes)),
                                thread_name_prefix="listens-write") as pool:
            futures = [pool.submit(self._listens_write, *write)
                       for write in writes]
        return {write[0]: future.result()
                for write, future in zip(writes, futures)}

    def _count_pending(self, aggregate: ListenAggregate, events: list[dict],
                       files: dict[str, str]) -> None:
        """Suma al agregado propio (en memoria) lo que aun no cuenta."""
        device = self._listens_device()
        grouped: dict[str, list[dict]] = {}
        for event in events:
            grouped.setdefault(month_of(event["t"]), []).append(event)
        pending: list[dict] = []
        for month, batch in grouped.items():
            data, _ = self._read_month(files.get(month_file(device, month)))
            pending.extend(reconcile_month(
                data, aggregate.recent.get(month, []), batch)[0])
        apply_events(aggregate, pending)

    def _sync_listens(self, files: dict[str, str], events: list[dict],
                      stamp: int) -> None:
        """Escribe `events` (ya con `dev`) en los archivos propios.

        `files` es el listado `{name: ref}`. Con el candado de escuchas tomado.
        """
        device = self._listens_device()
        agg_name = agg_file(device)

        # Cada evento al archivo de SU mes.
        grouped: dict[str, list[dict]] = {}
        for event in events:
            grouped.setdefault(month_of(event["t"]), []).append(event)

        own = {parsed[1] for parsed in map(parse_month_file, files)
               if parsed and parsed[0] == device}
        cutoff = cutoff_month(stamp)
        # Ademas de los meses del lote: los dos ultimos (ahi esta lo que
        # quedo sin contar si un fallo no se reintento antes de cambiar de
        # mes) y los que se van a plegar. Sin cambios, salen de la copia
        # local. Sin agregado (primer uso o archivo perdido) hacen falta
        # TODOS para reconstruirlo.
        rebuild = agg_name not in files
        wanted = set(grouped) | set(sorted(own)[-2:])
        wanted |= {m for m in own if rebuild or is_old_month(m, cutoff)}
        names = {m: month_file(device, m) for m in sorted(wanted)}

        # Archivos distintos: se leen a la vez. Solo vale la pena con un
        # adapter remoto (`_warm_small` es de `CloudStorage`): en disco
        # local un hilo de mas por cada play no suma nada.
        remote = getattr(self, "_warm_small", None) is not None
        if remote:
            self._warm_small([files[name]
                              for name in (agg_name, *names.values())
                              if name in files])

        def read_agg() -> tuple[ListenAggregate, bool]:
            return self._read_aggregate(files.get(agg_name))

        def read_month(month: str) -> tuple[ListenMonth, bool]:
            return self._read_month(files.get(names[month]))

        if remote:
            with ThreadPoolExecutor(
                    max_workers=min(4, len(names) + 1),
                    thread_name_prefix="listens-read") as pool:
                agg_future = pool.submit(read_agg)
                month_futures = {m: pool.submit(read_month, m)
                                 for m in names}
                aggregate, unreadable = agg_future.result()
                results = {m: f.result() for m, f in month_futures.items()}
        else:
            aggregate, unreadable = read_agg()
            results = {m: read_month(m) for m in names}
        if unreadable:
            raise RuntimeError(
                f"no se pudo leer {agg_name}: no se sobrescribe")

        months: dict[str, ListenMonth] = {}
        for month, (data, broken) in results.items():
            if not broken:
                months[month] = data
            elif month in grouped:
                raise RuntimeError(
                    f"no se pudo leer {names[month]}: no se sobrescribe")

        pending: list[dict] = []
        changed: list[str] = []
        for month, data in months.items():
            count, recent, dirty = reconcile_month(
                data, aggregate.recent.get(month, []),
                grouped.get(month, []))
            pending.extend(count)
            aggregate.recent.pop(month, None)
            if recent:
                aggregate.recent[month] = recent
            if dirty:
                changed.append(month)
        if rebuild:
            pending = [e for data in months.values() for e in data.events]
        apply_events(aggregate, pending)
        aggregate.folded_through = cutoff
        # Un mes plegado en un append anterior ya no tiene archivo.
        for month in list(aggregate.recent):
            if is_old_month(month, cutoff) and month not in wanted:
                del aggregate.recent[month]

        writes = [(names[m], months[m].to_bytes(), files.get(names[m]))
                  for m in changed]
        writes.append((agg_name, aggregate.to_bytes(),
                       files.get(agg_name)))
        files.update(self._listens_write_all(writes, remote))

        # Plegado: solo DESPUES de subir el agregado que cuenta esos meses.
        for month in months:
            if is_old_month(month, cutoff):
                try:
                    self._listens_delete(files[names[month]])
                except Exception as exc:  # se reintenta en el proximo
                    log.warning("no se pudo plegar %s: %s",
                                names[month], exc)

    # -------------------------------------------------------------- publico
    def append_listens(self, events: list[dict],
                       now: float | None = None) -> int:
        """Valida, escribe el mes y actualiza el agregado de este dispositivo.

        Con un proveedor remoto son dos esperas de red en serie: el listado y
        las subidas del mes y del agregado, a la vez (P-drive-io-5). Se suma
        una, tambien en paralelo, si hay que bajar archivos. Reenviar un lote
        (fallo a medias o respuesta perdida) no repite eventos. Ademas pliega
        los meses de mas de 12 meses: su historial queda en el agregado.
        """
        clean = [validate_event(event) for event in events]
        if not clean:
            return 0
        device = self._listens_device()
        stamp = int(now if now is not None else time.time())
        with self._listens_lock():
            files = {name: ref for ref, name in self._listens_list()}
            self._sync_listens(
                files, [{**event, "dev": device} for event in clean], stamp)
        return len(clean)

    def load_listens_summary(self, now: float | None = None) -> dict:
        """Merge de los agregados de todos los dispositivos."""
        stamp = now if now is not None else time.time()
        with self._listens_lock():
            files = {
                name: ref
                for ref, name in self._listens_list()
                if parse_month_file(name) or parse_agg_file(name)
            }
            aggregates: list[ListenAggregate] = []
            with_agg: set[str] = set()
            pending = self._listens_pending_events()
            own = self._listens_device() if pending else None
            # Se leen todos los agregados: si el adapter sabe bajarlos en
            # paralelo (nube), lo hace antes del bucle.
            warm = getattr(self, "_warm_small", None)
            if warm is not None:
                warm([ref for name, ref in files.items()
                      if parse_agg_file(name)])
            for name, ref in files.items():
                device = parse_agg_file(name)
                if device is None:
                    continue
                with_agg.add(device)
                aggregate, unreadable = self._read_aggregate(ref)
                if not unreadable:
                    if device == own:
                        self._count_pending(aggregate, pending, files)
                    aggregates.append(aggregate)
            # Un dispositivo sin agregado (por ejemplo, archivos viejos) se
            # reconstruye desde sus meses para no perder su historial.
            devices = {parse_month_file(name)[0] for name in files
                       if parse_month_file(name)}
            if own:
                devices.add(own)
            for device in devices - with_agg:
                rebuilt = ListenAggregate()
                events = self._all_events_for(device, files)
                if device == own:
                    events = list({event_id(e): e
                                   for e in events + pending}.values())
                apply_events(rebuilt, events)
                aggregates.append(rebuilt)
        return summary(aggregates, stamp)
