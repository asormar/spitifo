"""Silencio de borde de cada archivo: cuanto hay que saltar al reproducir.

Se corta solo el principio y el final de cada cancion, y solo al reproducir:
los archivos nunca se tocan. Silencio = por debajo de **-45 dBFS**, solo en
los bordes (un silencio en el medio, o un fundido que no baja de -45 dB, se
respeta entero). Lo mide decodificando SOLO los bordes con el ffmpeg que
hay en el dispositivo (en Android es un build recortado sin el filtro
historico de deteccion): la cabeza (primeros 6 s) y la cola (ultimos 16 s, con
`-sseof`) salen como WAV mono de 44,1 kHz por la salida estandar y las
muestras se barren aca en ventanas de 10 ms:

    ffmpeg -hide_banner -nostats -v error -i <archivo> -vn -t 6 \
      -ac 1 -ar 44100 -af aformat=sample_fmts=s16 -f wav pipe:1

La duracion total solo decide si el archivo es corto (un solo decode) y
sale de ffprobe, que tambien viaja en el build recortado; si no esta o no
la sabe decir, la cabeza que termina antes de su ventana llego al EOF y
es el archivo entero. El tail se mide contra el fin del chunk de cola,
asi que ni siquiera hace falta para archivos largos.

El resultado se guarda por dispositivo y por mes, espejo exacto de
`fileinfo` (`backend/app/fileinfo.py`):

    silence-<device>-YYYY-MM.json    {"version": 1, "files": {<clave>: {...}}}

con `<clave>` la clave relativa de la biblioteca y cada registro
`{"lead_s", "tail_s", "bytes", "at"}`. Un registro `0/0` significa "ya
analizado, sin nada que saltar" (sin el, el relleno reanalizaria para siempre
las canciones limpias). Si el `bytes` del registro no es el del archivo
actual, el registro describe OTRO contenido y se ignora.

Cuando se analiza (nunca se baja un archivo de la nube solo para esto):

1. Al descargar, sobre el archivo temporal ya terminado y con tags: los
   bytes ya estan en disco y en Drive son gratis en ese momento. El
   registro se guarda DESPUES de publicar el archivo (best effort, como el
   veredicto de `record_download`): si la subida falla no hay registro
   huerfano, y el relleno lo cubre.
2. Al terminar un `prefetch` que dejo el archivo en la cache de audio, y al
   completarse en cache un stream que bajo el archivo entero.
3. Relleno local en segundo plano: de a uno, solo archivos locales, y solo
   los que todavia no tienen un registro valido para su tamano actual.

Sin ffmpeg, con timeout o con un error de parseo no hay registro y esta
funcion devuelve None: jamas levanta hacia quien la llama, y una descarga
nunca falla por esto. Solo audio: los videos no se analizan en esta version.

Este modulo es la parte pura (barrido de muestras, validacion, armado del
registro, el join con la lista) mas el mixin que usan los dos adapters con
sus hooks de archivo, el analisis oportunista sobre lo que ya esta en el
dispositivo y el relleno local.
"""
from __future__ import annotations

import io
import json
import logging
import math
import queue
import re
import shutil
import subprocess
import sys
import threading
import time
import wave
from array import array
from dataclasses import dataclass, field
from pathlib import Path

from .config import AUDIO_EXTS
from .listens import month_of
from .storage import validate_key

log = logging.getLogger(__name__)

#: Version del formato. Un major distinto se rechaza en vez de adivinar.
VERSION = 1

SILENCE_PREFIX = "silence-"

#: Un unico candado de leer-modificar-escribir para todo el proceso (no por
#: adapter), igual que `fileinfo`: asi un adapter retirado con la subida en
#: vuelo no puede crear un segundo `silence-<device>-<mes>.json` mientras el
#: nuevo escribe el suyo.
_LOCK = threading.RLock()
_SILENCE_FILE_RE = re.compile(
    r"^" + re.escape(SILENCE_PREFIX)
    + r"(?P<dev>.+)-(?P<month>\d{4}-\d{2})\.json$")

#: Cuanto vale la vista en memoria antes de releer los archivos.
TTL = 30.0

#: Umbral (el contrato acordado) y silencio minimo para reportar un borde:
#: menos de 0.1 s de borde se lee como 0, igual que el `d=0.1` historico.
NOISE_DB = -45
MIN_SILENCE_S = 0.1

#: Pico por debajo del cual una ventana de 10 ms cuenta como silencio:
#: -45 dBFS sobre el rango de un s16 (+-32768) es ~184.
SILENCE_PEAK = 10 ** (NOISE_DB / 20) * 32768

#: Los bordes que se decodifican. La cabeza cubre cualquier intro callada
#: que el motor vaya a recortar (tope 5 s) y la cola cualquier outro
#: recortable (tope 15 s): fuera de esas ventanas solo se guarda el valor
#: medido, que el motor descarta por su tope.
LEAD_WINDOW_S = 6.0
TAIL_WINDOW_S = 16.0

#: Ancho del barrido y formato de los chunks: mono, s16, a 44,1 kHz. Con
#: menos rate el remuestreo filtra los agudos: el final de un tema que se
#: apaga en platillos y reverb (-32 dBFS a banda completa) quedaba bajo
#: -45 a 8 kHz y se recortaba ~1,4 s antes de tiempo (Tu Falta de Querer,
#: medido en el Pixel). Son 88 KB/s de WAV por el pipe: ~2 MB por tema.
WINDOW_S = 0.01
SAMPLE_RATE = 44100

#: Cuanto antes de su ventana tiene que terminar el chunk de cabeza para
#: dar por probado que llego al EOF (es el archivo entero) aun sin
#: duracion conocida. La granularidad de un fotograma de audio es de
#: centesimas, asi que 0.25 s de margen no confunde un archivo largo.
HEAD_EOF_MARGIN_S = 0.25

#: Tope de un analisis. Decodificar como mucho 22 s de audio va mucho mas
#: rapido que el tiempo real incluso en un telefono; pasado esto algo
#: anda mal y es mejor no tener registro (el relleno reintenta en el
#: proximo arranque) que colgar el hilo que analiza.
TIMEOUT_S = 120.0


class SilenceFormatError(ValueError):
    """El `silence-*` guardado no tiene el formato que se entiende."""


# ---------------------------------------------------------------- validacion
def _int(value: object) -> int | None:
    """Entero no negativo de verdad (`bool` no cuenta)."""
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if value >= 0 else None
    if isinstance(value, float) and value >= 0 and value == int(value):
        return int(value)
    return None


def _seconds(value: object) -> float | None:
    """Segundos no negativos y finitos, redondeados a milisegundos."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    number = float(value)
    if not math.isfinite(number) or number < 0:
        return None
    return round(number, 3)


def clean_record(raw: object) -> dict | None:
    """Registro valido o None. Un campo malo tira el registro entero."""
    if not isinstance(raw, dict):
        return None
    lead = _seconds(raw.get("lead_s"))
    tail = _seconds(raw.get("tail_s"))
    at = _int(raw.get("at"))
    size = _int(raw.get("bytes"))
    if lead is None or tail is None or at is None or size is None:
        return None
    return {"lead_s": lead, "tail_s": tail, "bytes": size, "at": at}


def make_record(detected: dict | None, size: int, now: float) -> dict | None:
    """El registro a guardar desde lo que midio `detect_silence`."""
    if not detected:
        return None
    return clean_record({
        "lead_s": detected.get("lead_s"), "tail_s": detected.get("tail_s"),
        "bytes": size, "at": int(now)})


def valid_record(records: dict, key: str, size: int) -> dict | None:
    """El registro de `key` si describe ESTE contenido (mismo `bytes`)."""
    record = records.get(key) if records else None
    if record and record.get("bytes") == size:
        return record
    return None


def save_record(storage, key: str, record: dict | None) -> bool:
    """Guarda `record` por el puerto, best effort: nunca levanta."""
    if not record or storage is None:
        return False
    try:
        save = getattr(storage, "save_silence", None)
        if save is None:
            return False
        save(key, record)
        return True
    except Exception as exc:
        log.warning("no se pudo guardar el silencio de %s: %s", key, exc)
        return False


def save_records_many(storage, records: dict[str, dict]) -> dict[str, dict]:
    """Guarda muchos registros en una escritura por archivo mensual.

    Best effort como `save_record`: nunca levanta y devuelve el subconjunto
    que quedo guardado. Cada escritura a un `silence-*.json` cambia la firma
    de la biblioteca local, asi que el relleno junta los analisis de a tandas
    en vez de invalidar la instantanea un archivo tras otro. Un adapter sin
    `save_silence_many` (solo el mixin lo da, y los dos adapters lo heredan)
    cae a guardar de a uno.
    """
    if not records or storage is None:
        return {}
    try:
        save_many = getattr(storage, "save_silence_many", None)
        if save_many is not None:
            save_many(records)
            return dict(records)
        saved = {}
        for key, record in records.items():
            if save_record(storage, key, record):
                saved[key] = record
        return saved
    except Exception as exc:
        log.warning("no se pudo guardar el lote de silencios: %s: %s",
                    type(exc).__name__, exc)
        return {}


# ------------------------------------------------------------ nombres de archivo
def silence_file(device: str, month: str) -> str:
    return f"{SILENCE_PREFIX}{device}-{month}.json"


def parse_silence_file(name: str) -> tuple[str, str] | None:
    """`(device, month)` desde `silence-<dev>-YYYY-MM.json`, o None."""
    found = _SILENCE_FILE_RE.match(name)
    if not found:
        return None
    return found.group("dev"), found.group("month")


# ------------------------------------------------------------------- serializacion
@dataclass
class SilenceBook:
    """Registros de UN mes de UN dispositivo. El merge gana por `at`."""

    files: dict[str, dict] = field(default_factory=dict)
    version: int = VERSION

    def to_bytes(self) -> bytes:
        payload = {"version": self.version,
                   "files": {key: self.files[key] for key in sorted(self.files)}}
        return json.dumps(payload, sort_keys=True, ensure_ascii=False,
                          separators=(",", ":")).encode("utf-8")

    @classmethod
    def from_bytes(cls, data: bytes) -> "SilenceBook":
        try:
            payload = json.loads(data.decode("utf-8"))
        except (UnicodeDecodeError, ValueError) as exc:
            raise SilenceFormatError("silence no es JSON valido") from exc
        if not isinstance(payload, dict):
            raise SilenceFormatError("silence no es un objeto JSON")
        if payload.get("version") != VERSION:
            raise SilenceFormatError(
                f"version de silence desconocida: {payload.get('version')!r}")
        files = payload.get("files")
        if not isinstance(files, dict):
            raise SilenceFormatError("silence no trae files")
        clean = {}
        for key, raw in files.items():
            record = clean_record(raw)
            if isinstance(key, str) and key and record:
                clean[key] = record
        return cls(files=clean)

    def merged(self, other: "SilenceBook") -> "SilenceBook":
        """Merge de dos libros: el `at` mas nuevo gana."""
        out = dict(self.files)
        for key, record in other.files.items():
            old = out.get(key)
            if old is None or record["at"] > old["at"]:
                out[key] = record
        return SilenceBook(files=out)


# --------------------------------------------------------------------- el join
def silence_fields(record: dict | None, file: dict) -> dict:
    """Campos nuevos de una fila de `/api/library`. Vacio si no hay registro.

    Un registro cuyos `bytes` no son los del archivo describe OTRO contenido
    (se reemplazo bajo la misma clave): se ignora, igual que el veredicto.
    """
    if not record or record.get("bytes") != file.get("bytes"):
        return {}
    return {"lead_s": record["lead_s"], "tail_s": record["tail_s"]}


def with_silence(files: list[dict], records: dict[str, dict]) -> list[dict]:
    """Copia de la lista con los campos del join. No toca los dicts de entrada."""
    if not records:
        return files
    out = []
    for item in files:
        extra = silence_fields(records.get(item["key"]), item)
        out.append({**item, **extra} if extra else item)
    return out


# ---------------------------------------------------------------- flujo de archivos
class SilenceStorageMixin:
    """Lectura-modificacion-escritura de `silence-<device>-YYYY-MM.json`.

    Los adapters solo implementan los cuatro hooks de archivo. La lectura
    mergea TODOS los dispositivos y meses (gana el `at` mas nuevo) y la
    escritura toca unicamente el mes de ESTE dispositivo.
    """

    # ------------------------------------------------------------- hooks
    def _silence_device(self) -> str:
        raise NotImplementedError

    def _silence_list(self) -> list[tuple[str, str]]:
        """`(ref, name)` de los archivos `silence-*`."""
        raise NotImplementedError

    def _silence_read(self, ref: str) -> bytes:
        raise NotImplementedError

    def _silence_write(self, name: str, data: bytes,
                       ref: str | None = None) -> str:
        """Crea (ref None) o reemplaza y devuelve la ref nueva."""
        raise NotImplementedError

    # ------------------------------------------------------------ internos
    def _silence_lock(self) -> threading.RLock:
        return _LOCK

    def _silence_now(self) -> float:
        return time.monotonic()

    def _silence_cached(self) -> dict[str, dict] | None:
        """La vista ya leida en este proceso, sin releer nada (o None).

        Un registro valido para ESTE `bytes` sigue siendolo aunque la vista
        haya vencido: alcanza para no reanalizar en cada prefetch o stream
        completado de la misma sesion, sin gastar una lectura a la nube.
        """
        cached = getattr(self, "_silence_cache", None)
        return dict(cached[1]) if cached is not None else None

    def _read_own_silence(self, ref: str | None) -> SilenceBook:
        if ref is None:
            return SilenceBook()
        try:
            return SilenceBook.from_bytes(self._silence_read(ref))
        except Exception as exc:  # red o formato: no se pisa a ciegas
            raise RuntimeError(
                "no se pudo leer el silence propio: no se sobrescribe"
            ) from exc

    # -------------------------------------------------------------- publico
    def load_silence(self) -> dict[str, dict]:
        """Registros de todos los dispositivos y meses, por clave."""
        with self._silence_lock():
            cached = getattr(self, "_silence_cache", None)
            if cached is not None and (
                    self._silence_now() - cached[0]) < TTL:
                return dict(cached[1])
            merged = SilenceBook()
            listing = [(ref, name) for ref, name in self._silence_list()
                       if parse_silence_file(name) is not None]
            # Se leen todos: la nube los baja en paralelo antes.
            warm = getattr(self, "_warm_small", None)
            if warm is not None:
                warm([ref for ref, _name in listing])
            for ref, name in listing:
                try:
                    book = SilenceBook.from_bytes(self._silence_read(ref))
                except Exception as exc:
                    log.warning("silence ilegible %s: %s", name, exc)
                    continue
                merged = merged.merged(book)
            self._silence_cache = (self._silence_now(), dict(merged.files))
            return dict(merged.files)

    def save_silence(self, key: str, record: dict) -> None:
        """Escribe el registro en el mes de ESTE dispositivo.

        Si el archivo propio de ese mes no se puede leer se levanta
        `RuntimeError`: escribir encima perderia lo que ya habia.
        """
        self.save_silence_many({key: record})

    def save_silence_many(self, records: dict[str, dict]) -> int:
        """Escribe muchos registros, una escritura por archivo mensual.

        Los registros se agrupan por el mes de su `at` (cada uno va al
        `silence-<device>-YYYY-MM.json` de ese mes, como `save_silence`), se
        leen primero TODOS los libros propios que se van a tocar y despues
        se escribe cada archivo una sola vez: una tanda del relleno invalida
        la firma de la biblioteca una vez, no una por cancion. Un registro
        invalido levanta `ValueError` antes de escribir nada, y un libro
        propio ilegible levanta `RuntimeError`, igual que en `save_silence`.
        Devuelve cuantos registros se entregaron a la escritura; como en
        `save_silence`, un registro mas viejo que el guardado no pisa al
        guardado pero la tanda igual se escribe.
        """
        if not records:
            return 0
        cleaned: dict[str, dict] = {}
        for key, record in records.items():
            clean = clean_record(record)
            if not isinstance(key, str) or not key or clean is None:
                raise ValueError("registro de silence invalido")
            cleaned[key] = clean
        device = self._silence_device()
        by_month: dict[str, dict[str, dict]] = {}
        for key, clean in cleaned.items():
            by_month.setdefault(month_of(clean["at"]), {})[key] = clean
        with self._silence_lock():
            files = {file_name: ref
                     for ref, file_name in self._silence_list()}
            prepared = []
            for month, month_records in by_month.items():
                name = silence_file(device, month)
                ref = files.get(name)
                book = self._read_own_silence(ref)
                for key, clean in month_records.items():
                    old = book.files.get(key)
                    if old is None or clean["at"] >= old["at"]:
                        book.files[key] = clean
                prepared.append((name, ref, book, month_records))
            for name, ref, book, _month_records in prepared:
                self._silence_write(name, book.to_bytes(), ref)
            cached = getattr(self, "_silence_cache", None)
            if cached is not None:
                view = dict(cached[1])
                for key, clean in cleaned.items():
                    prev = view.get(key)
                    if prev is None or clean["at"] >= prev["at"]:
                        view[key] = clean
                self._silence_cache = (cached[0], view)
        return len(cleaned)


# ------------------------------------------------------------------- deteccion


def edges_from_samples(samples, rate: int) -> dict:
    """`{"lead_s", "tail_s"}` de una secuencia de muestras s16 mono.

    Puro (sin subprocesso), para poder probarlo sin ffmpeg. Las muestras
    son UN extracto cuyos extremos son los bordes a medir (el archivo
    entero en un archivo corto, o el chunk de cabeza/de cola en uno
    largo, del que solo se usa el borde que toca): `lead_s` es el
    instante en que suena la primera ventana no silenciosa y `tail_s` el
    silencio que sigue a la ultima, ambos contra los extremos del
    extracto. Un silencio en el medio nunca es el primero ni el ultimo:
    no se toca. Un borde de menos de 0.1 s se lee como 0. Sin sonido en
    todo el extracto, ambos bordes miden el extracto entero: en los
    chunks reales eso da 6.0 de cabeza o 16.0 de cola, valores que el
    motor descarta por sus topes.
    """
    if not rate or rate <= 0 or not samples:
        return {"lead_s": 0.0, "tail_s": 0.0}
    window = max(1, int(round(rate * WINDOW_S)))
    duration = len(samples) / rate
    def loud(index: int) -> bool:
        chunk = samples[index * window:(index + 1) * window]
        # max/min en C: a 44,1 kHz un bucle por muestra en Python pesa.
        return max(max(chunk), -min(chunk)) >= SILENCE_PEAK

    # Solo importan la primera y la ultima ventana que suenan: se barre
    # desde cada extremo hacia adentro y se para ahi, sin mirar el medio.
    count = (len(samples) + window - 1) // window
    first = next(filter(loud, range(count)), None)
    if first is None:
        whole = round(duration, 3)
        return {"lead_s": whole, "tail_s": whole}
    last = next(filter(loud, range(count - 1, first - 1, -1)))
    lead = first * window / rate
    if lead < MIN_SILENCE_S:
        lead = 0.0
    end_last = min((last + 1) * window, len(samples)) / rate
    tail = duration - end_last
    if tail < MIN_SILENCE_S:
        tail = 0.0
    return {"lead_s": round(lead, 3), "tail_s": round(tail, 3)}


def _wav_samples(data: bytes) -> tuple[array, int] | None:
    """Muestras s16 y rate de un WAV mono en memoria, o None si no lo es.

    El WAV llega por un pipe, asi que su cabecera trae el largo del chunk
    de datos en el maximo entero: `readframes` lee hasta el EOF real del
    buffer y el largo verdadero sale de las muestras leidas, no del header.
    """
    if not data:
        return None
    try:
        with wave.open(io.BytesIO(data), "rb") as wav:
            if wav.getnchannels() != 1 or wav.getsampwidth() != 2:
                return None
            rate = wav.getframerate()
            raw = wav.readframes(wav.getnframes())
    except Exception:
        return None
    if len(raw) % 2:
        raw = raw[:-1]
    samples = array("h")
    samples.frombytes(raw)
    if sys.byteorder == "big":
        samples.byteswap()
    return samples, rate


def _seconds_arg(value: float) -> str:
    """`6.0` -> `"6"`: la forma corta, igual en todos los ffmpeg."""
    return "%g" % value


def _decode_chunk(ffmpeg: str, path, *, tail: bool = False,
                  limit_s: float | None = None,
                  timeout_s: float) -> tuple[array, int] | None:
    """Decodifica UN chunk como WAV s16 mono de 44,1 kHz por el pipe.

    Solo usa lo que el build recortado de Android trae (`scripts/ffmpeg/
    build.sh`: demuxers/decoders de audio, `aresample`/`aformat` y el
    muxer `wav` con `pcm_s16le`), sin ningun filtro de deteccion. Con
    `tail` el chunk es el final del archivo (`-sseof` antes de `-i`); con
    `limit_s` se corta a esa duracion desde el inicio. Un ffmpeg que
    sale con error se loguea en WARNING con la primera linea de su
    stderr: en DEBUG costo que nadie viera el build sin el filtro.
    """
    if timeout_s <= 0:
        return None
    command = [ffmpeg, "-hide_banner", "-nostats", "-v", "error"]
    if tail:
        command += ["-sseof", "-" + _seconds_arg(TAIL_WINDOW_S)]
    command += ["-i", str(path), "-vn"]
    if limit_s is not None:
        command += ["-t", _seconds_arg(limit_s)]
    command += ["-ac", "1", "-ar", str(SAMPLE_RATE),
                "-af", "aformat=sample_fmts=s16",
                "-c:a", "pcm_s16le", "-f", "wav", "pipe:1"]
    try:
        proc = subprocess.run(command, capture_output=True,
                              timeout=timeout_s)
    except Exception as exc:
        log.warning("ffmpeg de %s no corrio: %s: %s",
                    path, type(exc).__name__, exc)
        return None
    if proc.returncode != 0:
        text = (proc.stderr or b"").decode("utf-8", errors="replace")
        first_line = next((line for line in text.splitlines()
                           if line.strip()), "")
        log.warning("ffmpeg de %s salio con %s: %s",
                    path, proc.returncode, first_line)
        return None
    decoded = _wav_samples(proc.stdout or b"")
    if decoded is None:
        log.warning("ffmpeg de %s no devolvio un WAV legible", path)
        return None
    return decoded


def _probe_duration_s(path, timeout_s: float) -> float | None:
    """Duracion del contenedor segun ffprobe, o None si no la sabe.

    Solo decide si el archivo es corto (un decode entero alcanza). Es una
    pista, no una verdad: sin ffprobe, con error o con un formato que no
    declara duracion devuelve None y `detect_silence` sigue con la
    cabeza y la cola, que no necesitan la duracion para nada.
    """
    ffprobe = shutil.which("ffprobe")
    if ffprobe is None or timeout_s <= 0:
        return None
    try:
        proc = subprocess.run(
            [ffprobe, "-v", "error", "-show_entries", "format=duration",
             "-of", "default=noprint_wrappers=1:nokey=1", str(path)],
            capture_output=True, timeout=timeout_s)
    except Exception:
        return None
    if proc.returncode != 0:
        return None
    try:
        value = float((proc.stdout or b"").decode(
            "utf-8", errors="replace").strip().splitlines()[0])
    except (IndexError, ValueError):
        return None
    return value if math.isfinite(value) and value > 0 else None


def detect_silence(path, timeout: float = TIMEOUT_S) -> dict | None:
    """Mide el silencio de borde de `path` con ffmpeg. None si no se pudo.

    Un `{"lead_s": 0.0, "tail_s": 0.0}` es un resultado valido ("analizado,
    sin nada que saltar"); None es "no se sabe" (sin ffmpeg, timeout,
    error de decode), y el relleno lo reintenta. Nunca levanta: quien
    llama decide en silencio si una descarga puede seguir sin el registro.

    Archivo corto (<= ventana de cabeza segun ffprobe, o una cabeza
    decodificada que termina antes de su ventana porque llego al EOF):
    un solo decode entero y ambos bordes salen de el. Archivo largo:
    cabeza de 6 s para el `lead_s` y cola de 16 s para el `tail_s`, cada
    una medida contra su propio extremo.
    """
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg is None:
        return None
    try:
        deadline = time.monotonic() + timeout

        def remaining() -> float:
            return deadline - time.monotonic()

        duration = _probe_duration_s(path, remaining())
        if duration is not None and duration <= LEAD_WINDOW_S:
            decoded = _decode_chunk(ffmpeg, path, timeout_s=remaining())
            if decoded is None:
                return None
            samples, rate = decoded
            return edges_from_samples(samples, rate)

        decoded = _decode_chunk(ffmpeg, path, limit_s=LEAD_WINDOW_S,
                                timeout_s=remaining())
        if decoded is None:
            return None
        head, head_rate = decoded
        head_edges = edges_from_samples(head, head_rate)
        # Sin duracion conocida: una cabeza que termina mucho antes de
        # su ventana llego al EOF decodificando desde el inicio, asi que
        # es el archivo entero y el tail sale de la misma pasada.
        if head_rate and len(head) / head_rate < (
                LEAD_WINDOW_S - HEAD_EOF_MARGIN_S):
            return head_edges

        decoded_tail = _decode_chunk(ffmpeg, path, tail=True,
                                     timeout_s=remaining())
        if decoded_tail is None:
            return None
        tail_samples, tail_rate = decoded_tail
        return {"lead_s": head_edges["lead_s"],
                "tail_s": edges_from_samples(
                    tail_samples, tail_rate)["tail_s"]}
    except Exception as exc:
        log.warning("detect_silence de %s no se pudo medir: %s: %s",
                    path, type(exc).__name__, exc)
        return None


def is_audio_key(key: str) -> bool:
    return Path(key).suffix.lower() in AUDIO_EXTS


# ------------------------------------------------------- analisis oportunista
def _local_on_device(storage, key: str) -> tuple[Path, int] | None:
    """`(ruta, tamano)` si `key` es un archivo local de ESTE adapter."""
    root = getattr(storage, "root", None)
    if root is None:
        return None
    try:
        path = Path(root) / validate_key(key)
    except Exception:
        return None
    try:
        if not path.is_file():
            return None
        return path, path.stat().st_size
    except OSError:
        return None


def _cached_on_device(storage, key: str) -> tuple[Path, int] | None:
    """`(ruta, tamano)` si `key` ya esta en la cache de audio. Sin red.

    `allow_force=False`: una clave que no esta en la vista en memoria se
    trata como no cacheada, sin forzar una relectura de los indices a la
    nube. Bajar el archivo solo para analizarlo jamas pasa por aca.
    """
    cache = getattr(storage, "cache", None)
    entry_of = getattr(storage, "_entry", None)
    if cache is None or entry_of is None:
        return None
    try:
        entry = entry_of(key, allow_force=False)
    except Exception:
        return None
    if entry is None or not getattr(entry, "remote_id", None):
        return None
    try:
        path = cache.get(entry.remote_id, entry.revision)
    except Exception:
        return None
    if path is None:
        return None
    path = Path(path)
    try:
        if not path.is_file():
            return None
    except OSError:
        return None
    return path, entry.size


def on_device(storage, key: str) -> tuple[Path, int] | None:
    """Donde esta `key` YA en este dispositivo (disco local o cache), o None."""
    if not is_audio_key(key):
        return None
    return _local_on_device(storage, key) or _cached_on_device(storage, key)


def _records_of(storage) -> dict:
    loader = getattr(storage, "load_silence", None)
    if loader is None:
        return {}
    return loader() or {}


def analyse_key(storage, key: str, path=None, size: int | None = None) -> bool:
    """Analiza `key` si ya esta en el dispositivo y guarda el registro.

    Devuelve True si guardo un registro nuevo. Nunca levanta y nunca baja
    nada de la nube: si el archivo no esta aca (disco local o cache de
    audio), no hay nada que analizar. Un registro valido para el tamano
    actual se respeta sin volver a medir.
    """
    try:
        if path is not None:
            path = Path(path)
            if size is None:
                size = path.stat().st_size
            if path.suffix.lower() not in AUDIO_EXTS:
                return False
        else:
            resolved = on_device(storage, key)
            if resolved is None:
                return False
            path, size = resolved
        # Primero la vista ya leida en este proceso (sin tocar red ni disco):
        # alcanza para no reanalizar en cada prefetch/stream de la sesion.
        cached = getattr(storage, "_silence_cached", None)
        if cached is not None:
            view = cached()
            if view is not None and valid_record(view, key, size):
                return False
        # En local leer el libro es solo disco: se respeta el registro sin
        # medir. En la nube esa lectura puede ser de red, y solo se paga
        # despues de saber que hay algo nuevo que guardar (abajo).
        if getattr(storage, "root", None) is not None:
            if valid_record(_records_of(storage), key, size):
                return False
        detected = detect_silence(path)
        if detected is None:
            return False
        record = make_record(detected, size, time.time())
        if record is None:
            return False
        if valid_record(_records_of(storage), key, size):
            return False
        return save_record(storage, key, record)
    except Exception as exc:
        log.warning("no se pudo analizar el silencio de %s: %s: %s",
                    key, type(exc).__name__, exc)
        return False


# ------------------------------------------------------------ cola de a uno
_ANALYSIS_QUEUE: "queue.Queue[tuple[object, str]]" = queue.Queue()
_ANALYSIS_LOCK = threading.Lock()
_ANALYSIS_PENDING: set[tuple[int, str]] = set()
_ANALYSIS_THREAD: threading.Thread | None = None


def _analysis_worker() -> None:
    while True:
        storage, key = _ANALYSIS_QUEUE.get()
        try:
            analyse_key(storage, key)
        except Exception as exc:  # analyse_key ya no levanta: cinturon
            log.warning("analisis de silencio de %s fallo: %s", key, exc)
        finally:
            with _ANALYSIS_LOCK:
                _ANALYSIS_PENDING.discard((id(storage), key))
            _ANALYSIS_QUEUE.task_done()


def schedule_analysis(storage, key: str) -> bool:
    """Encola el analisis de `key` en el hilo unico de fondo. De a uno.

    Una clave ya encolada o en analisis no se encola dos veces: el prefetch
    y el stream que completo la descarga piden lo mismo, y medir dos veces
    el mismo archivo es trabajo tirado.
    """
    global _ANALYSIS_THREAD
    if storage is None or not isinstance(key, str) or not is_audio_key(key):
        return False
    ident = (id(storage), key)
    with _ANALYSIS_LOCK:
        if ident in _ANALYSIS_PENDING:
            return False
        _ANALYSIS_PENDING.add(ident)
        if _ANALYSIS_THREAD is None or not _ANALYSIS_THREAD.is_alive():
            _ANALYSIS_THREAD = threading.Thread(
                target=_analysis_worker, name="silence-analysis",
                daemon=True)
            _ANALYSIS_THREAD.start()
    _ANALYSIS_QUEUE.put((storage, key))
    return True


def analysis_pending() -> int:
    """Claves encoladas o analizando ahora (para esperas y pruebas)."""
    with _ANALYSIS_LOCK:
        return len(_ANALYSIS_PENDING)


# ------------------------------------------------------------------ relleno
#: Espera antes de que el relleno local toque la biblioteca al arrancar.
#: Listar el storage local ES recorrer la carpeta entera, y el arranque ya
#: lo hace para la instantanea y la firma: el relleno no puede sumar un
#: recorrido mas mientras la primera pantalla se esta decidiendo. Sesenta
#: segundos despues nadie esta esperando eso. Los tests lo bajan a 0; quien
#: ya espero la entrada (el arranque, en `main`) pasa `delay_s=0`.
BACKFILL_DELAY_S = 60.0

#: Registros analizados entre escritura y escritura del relleno. Cada
#: escritura a un `silence-*.json` invalida la firma de la biblioteca y la
#: siguiente `/api/library` vuelve a recorrer la carpeta: guardar de a uno
#: un relleno de 1000 canciones serian hasta 1000 recorridos. Por tandas,
#: como mucho uno cada 50 canciones.
BACKFILL_BATCH_SIZE = 50


def backfill_local(storage, *, detect=detect_silence,
                   batch_size: int = BACKFILL_BATCH_SIZE) -> int:
    """Analiza los archivos LOCALES que aun no tienen registro valido.

    De a uno y en el hilo que llama (quien lo lanza en segundo plano es
    `start_local_backfill`): el analisis si es de a uno, pero el guardado
    va por tandas de `batch_size` (y una ultima al terminar), una escritura
    por archivo mensual por tanda. Un adapter sin disco local (la nube)
    devuelve 0 sin tocar la red: nunca se baja un archivo solo para
    analizarlo. Un archivo que no se puede medir queda sin registro y no
    frena el barrido. Devuelve cuantos registros nuevos guardo.
    """
    root = getattr(storage, "root", None)
    if root is None:
        return 0
    try:
        records = _records_of(storage)
    except Exception as exc:
        log.warning("relleno de silencio: no se pudo leer el libro: %s", exc)
        records = {}
    try:
        entries = list(storage.list())
    except Exception as exc:
        log.warning("relleno de silencio: no se pudo listar: %s", exc)
        return 0
    try:
        batch_size = max(1, int(batch_size))
    except (TypeError, ValueError):
        batch_size = BACKFILL_BATCH_SIZE
    analysed = 0
    pending: dict[str, dict] = {}

    def flush() -> None:
        nonlocal analysed
        if not pending:
            return
        saved = save_records_many(storage, pending)
        if saved:
            records.update(saved)
            analysed += len(saved)
        pending.clear()

    try:
        for entry in entries:
            key = entry.key
            if not is_audio_key(key):
                continue
            if valid_record(records, key, entry.size):
                continue
            path = Path(root) / key
            try:
                if not path.is_file():
                    continue
                detected = detect(path)
            except Exception as exc:
                log.warning("relleno de silencio: %s no se pudo analizar: %s",
                            key, exc)
                continue
            record = make_record(detected, entry.size, time.time())
            if record is None:
                continue
            pending[key] = record
            if len(pending) >= batch_size:
                flush()
    finally:
        flush()
    return analysed


_BACKFILL_LOCK = threading.Lock()
_BACKFILL_STARTED: set[int] = set()


def _backfill_guarded(storage, delay_s: float) -> None:
    try:
        if delay_s > 0:
            time.sleep(delay_s)
        backfill_local(storage)
    except Exception as exc:
        log.warning("relleno de silencio fallo: %s: %s",
                    type(exc).__name__, exc)
    finally:
        with _BACKFILL_LOCK:
            _BACKFILL_STARTED.discard(id(storage))


def start_local_backfill(storage, *, delay_s: float | None = None
                         ) -> threading.Thread | None:
    """Lanza el relleno local en un hilo de fondo (uno por adapter), tras
    esperar `delay_s` segundos (por defecto `BACKFILL_DELAY_S`).

    La espera es antes de tocar el storage: listar la biblioteca local es
    recorrer la carpeta entera, y al arrancar ese recorrido ya lo hacen la
    instantanea y la firma. None si el storage no es local o ya hay un
    relleno corriendo (o esperando) para el. Quien ya espero antes de
    llamar pasa `delay_s=0` (el arranque lo hace en `main`, donde la
    espera se puede cancelar al cerrar la app).
    """
    if storage is None or getattr(storage, "root", None) is None:
        return None
    if delay_s is None:
        delay_s = BACKFILL_DELAY_S
    with _BACKFILL_LOCK:
        if id(storage) in _BACKFILL_STARTED:
            return None
        _BACKFILL_STARTED.add(id(storage))
    thread = threading.Thread(target=_backfill_guarded,
                              args=(storage, delay_s),
                              name="silence-backfill", daemon=True)
    thread.start()
    return thread
