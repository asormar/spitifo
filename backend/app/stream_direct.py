"""La peticion `player` de YouTube hecha sin pasar por yt-dlp.

El camino rapido de `stream.py` es UNA peticion a YouTube: yt-dlp la arma, la
manda y traduce la respuesta, y eso ultimo es CPU (~100 ms de los ~270 ms en
el PC, varias veces mas en un telefono). Aca se manda la misma peticion con el
cliente httpx del proxy y se lee solo lo que hace falta para el audio.

Los datos del cliente de YouTube que se usa NO se escriben aca: salen de la
tabla de yt-dlp (`learn`), que se actualiza sola, y se guardan en disco junto
con el ultimo visitor_data. Asi la primera cancion tras abrir la app no espera
ni a que se importe yt-dlp ni a pedir un visitor nuevo.

Solo se aceptan respuestas sin nada raro. Ante cualquier otra (edad, directo,
DRM, varias pistas de audio, formato cifrado) se levanta `Unsupported` y
`stream.py` sigue con yt-dlp, que sabe que hacer y que error dar.
"""
from __future__ import annotations

import json
import logging
import os
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

import httpx

log = logging.getLogger("spitifo.stream")

CLIENT = "visionos"
PLAYER_URL = "https://www.youtube.com/youtubei/v1/player"
#: Solo esto de la respuesta: de ~63 KB a ~32 KB que leer por cancion.
FIELDS = (
    "playabilityStatus(status),videoDetails(lengthSeconds,isLive),"
    "streamingData(adaptiveFormats(itag,url,mimeType,bitrate,averageBitrate,"
    "contentLength,approxDurationMs,audioQuality,audioTrack(id),isDrc,drmFamilies))"
)
TIMEOUT_S = 4.0
STATE_FILE = "stream-client.json"
STATE_VERSION = 1
#: Fallos seguidos de la peticion (no del video) tras los que se deja de
#: intentar un rato: si YouTube la cambia, cada play la pagaria para nada.
MAX_FAILURES = 3
PAUSE_S = 10 * 60.0

_QUALITY = {"AUDIO_QUALITY_ULTRALOW": 1, "AUDIO_QUALITY_LOW": 2,
            "AUDIO_QUALITY_MEDIUM": 3, "AUDIO_QUALITY_HIGH": 4}


class Unsupported(RuntimeError):
    """Este video necesita a yt-dlp; la peticion directa funciona."""


_lock = threading.Lock()
_state: dict[str, Any] | None = None
_failures = 0
_paused_until = 0.0


def _path() -> Path:
    from .cloud.tokens import default_data_dir
    return Path(default_data_dir()) / STATE_FILE


def _load() -> dict[str, Any]:
    """Lo guardado, leido una vez por proceso. Con `_lock` tomado."""
    global _state
    if _state is None:
        try:
            data = json.loads(_path().read_text("utf-8"))
        except (OSError, ValueError):
            data = None
        _state = data if isinstance(data, dict) and data.get("v") == STATE_VERSION else {}
    return _state


def _save(**changes: Any) -> None:
    """Cambia el estado y lo escribe entero; un fallo de disco no importa."""
    with _lock:
        state = _load()
        if all(state.get(k) == v for k, v in changes.items()):
            return
        state.update(changes, v=STATE_VERSION)
        tmp = None
        try:
            path = _path()
            path.parent.mkdir(parents=True, exist_ok=True)
            fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".stream-", suffix=".tmp")
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(state, f)
            os.replace(tmp, path)
        except OSError as e:
            log.info("stream: no se pudo guardar %s: %s", STATE_FILE, e)
            if tmp:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass


def forget() -> None:
    """Solo para tests: sin estado y sin mirar el disco."""
    global _state, _failures, _paused_until
    with _lock:
        _state = {}
        _failures = 0
        _paused_until = 0.0


def learn() -> bool:
    """Toma de yt-dlp (ya importado) los datos del cliente y los guarda.

    False, y sin peticion directa, si el cliente ya no existe o pasa a
    necesitar el JS del reproductor: ahi la URL sale cifrada.
    """
    client = None
    try:
        from yt_dlp.extractor.youtube._base import INNERTUBE_CLIENTS
        data = INNERTUBE_CLIENTS[CLIENT]
        context = data["INNERTUBE_CONTEXT"]["client"]
        if not data.get("REQUIRE_JS_PLAYER", True):
            client = {
                "id": str(data["INNERTUBE_CONTEXT_CLIENT_NAME"]),
                "context": {**context, "hl": "en", "timeZone": "UTC", "utcOffsetMinutes": 0},
            }
            json.dumps(client)
            if not (context.get("clientVersion") and context.get("userAgent")):
                client = None
    except (ImportError, AttributeError, KeyError, TypeError, ValueError) as e:
        log.info("stream: sin datos para la peticion directa: %r", e)
        client = None
    _save(client=client)
    return client is not None


def ready() -> bool:
    with _lock:
        return bool(_load().get("client")) and time.time() >= _paused_until


# --------------------------------------------------------------- visitor_data
def saved_visitor() -> tuple[str, float] | None:
    """El ultimo visitor_data y cuando se pidio."""
    with _lock:
        state = _load()
        visitor, at = state.get("visitor"), state.get("visitor_at")
    if isinstance(visitor, str) and visitor and isinstance(at, (int, float)):
        return visitor, float(at)
    return None


def save_visitor(visitor: str | None, at: float = 0.0) -> None:
    _save(visitor=visitor, visitor_at=at)


# ------------------------------------------------------------------- peticion
def _result(ok: bool) -> None:
    global _failures, _paused_until
    with _lock:
        _failures = 0 if ok else _failures + 1
        if _failures >= MAX_FAILURES:
            _failures = 0
            _paused_until = time.time() + PAUSE_S
            log.info("stream: la peticion directa falla, se usa yt-dlp un rato")


async def extract(client: httpx.AsyncClient, video_id: str, visitor: str) -> dict:
    """Un info como el de yt-dlp sin procesar, solo con los formatos de audio."""
    with _lock:
        data = _load().get("client")
    if not data:
        raise Unsupported("sin datos del cliente")
    context = data["context"]
    # Las cookies que deja YouTube son de OTRO visitor: no se mezclan.
    client.cookies.clear()
    try:
        r = await client.post(
            PLAYER_URL, params={"prettyPrint": "false", "fields": FIELDS},
            headers={
                "User-Agent": context["userAgent"],
                "Origin": "https://www.youtube.com",
                "X-Youtube-Client-Name": data["id"],
                "X-Youtube-Client-Version": context["clientVersion"],
                "X-Goog-Visitor-Id": visitor,
            },
            json={
                "context": {"client": context}, "videoId": video_id,
                "playbackContext": {"contentPlaybackContext": {
                    "html5Preference": "HTML5_PREF_WANTS"}},
                "contentCheckOk": True, "racyCheckOk": True,
            }, timeout=TIMEOUT_S)
        r.raise_for_status()
        body = r.json()
        status = body["playabilityStatus"]["status"]
    except httpx.TransportError:
        # Sin red: no dice nada de la peticion.
        raise
    except (httpx.HTTPError, ValueError, LookupError, TypeError):
        _result(False)
        raise
    _result(True)
    if status != "OK":
        raise Unsupported(f"estado {status}")
    return to_info(body)


def to_info(body: dict) -> dict:
    """Los formatos de audio con los nombres y el orden de yt-dlp."""
    details = body.get("videoDetails") or {}
    if details.get("isLive"):
        raise Unsupported("directo")
    try:
        duration = float(details["lengthSeconds"])
    except (KeyError, TypeError, ValueError):
        raise Unsupported("sin duracion") from None
    formats = []
    for f in (body.get("streamingData") or {}).get("adaptiveFormats") or []:
        mime, _, codecs = str(f.get("mimeType") or "").partition(";")
        if not mime.startswith("audio/"):
            continue
        quality = _QUALITY.get(f.get("audioQuality"))
        rate = f.get("averageBitrate") or f.get("bitrate")
        # Doblajes, DRM, URL cifrada o algo nuevo: que lo decida yt-dlp.
        if f.get("audioTrack") or f.get("drmFamilies") or not f.get("url") \
                or quality is None or not rate or not f.get("contentLength"):
            raise Unsupported("formato de audio fuera de lo comun")
        # Algunos formatos quedan cortados al codificarse; yt-dlp los aparta.
        if float(f.get("approxDurationMs") or 0) / 1000 < duration // 2:
            raise Unsupported("formato danado")
        formats.append({
            "format_id": f"{f['itag']}{'-drc' if f.get('isDrc') else ''}",
            "url": f["url"],
            "ext": "m4a" if mime == "audio/mp4" else mime[6:],
            "vcodec": "none",
            "acodec": codecs.partition('"')[2].rstrip('"') or "unknown",
            "quality": quality - (0.5 if f.get("isDrc") else 0),
            "tbr": rate / 1000,
            "filesize": int(f["contentLength"]),
        })
    if not formats:
        raise Unsupported("sin formatos de audio")
    return {"duration": duration, "formats": formats}
