"""Reproduccion en streaming: resolver la URL del formato y hacer de proxy.

El navegador (o el WebView de Android) pide `/api/stream?url=...` con un elemento
<audio>. Aca no se baja el tema: se resuelve la URL de formato que publica
YouTube y se sirven los bytes a trozos de 1 MiB, que es el limite que googlevideo
acepta sin cortar ni devolver 403.

Tres caminos de extraccion, cada uno respaldo del anterior:

- directo (`stream_direct.py`): la peticion del rapido sin yt-dlp, ~0,1 s.
- rapido (`visionos`, sin webpage, con visitor_data): ~0,2-0,3 s; es el
  que se usa siempre que funciona.
- completo: el `probe_info` de ytdlp_source, con JS runtime, clientes de respaldo
  y reintento con cookies. Tarda ~2-3 s pero es el resiliente.

Cualquier fallo del camino rapido invalida el visitor_data (puede estar viejo) y
cae al completo. `YoutubeDL` NO es thread-safe: se usa un pool pequeno que se
descarta cuando cambia el visitor_data.
"""
from __future__ import annotations

import asyncio
import logging
import queue
import re
import socket
import threading
import time
from contextlib import contextmanager
from dataclasses import dataclass, replace
from typing import Any, Iterator
from urllib.parse import parse_qs, urlparse

import httpx

from . import stream_direct, stream_heads, tls
from .config import USER_AGENT
from .executors import run_ytdlp

log = logging.getLogger("spitifo.stream")

#: El visitor_data dura ~6 h. Sale de `sw.js_data` (un JSON de ~3 KB que la
#: web de YouTube pide para su service worker, ~85 ms en el PC) y, si eso
#: falla o cambia de forma, de la home (~1 MB, 230-400 ms en el PC y segundos
#: en 4G).
VISITOR_TTL_S = 6 * 60 * 60
VISITOR_URL = "https://www.youtube.com/"
VISITOR_SW_URL = "https://www.youtube.com/sw.js_data"
VISITOR_RE = re.compile(r'"VISITOR_DATA":"([^"]+)"')
_VISITOR_OK = re.compile(r"^[A-Za-z0-9_%=-]{16,}$")

#: Si la home de YouTube no contesta, no se reintenta en CADA play, pero cinco
#: minutos condenaban toda la sesion al camino completo tras un solo fallo.
#: Media vida de backoff y, sobre todo, el ultimo visitor bueno como fallback.
VISITOR_BACKOFF_S = 30

#: Topes de cada camino. Ninguna resolucion puede dejar el boton girando para
#: siempre: el rapido cede al completo y el completo termina en un error que la
#: UI convierte en aviso. Un hilo vencido sigue hasta que yt-dlp corte (el
#: socket_timeout del rapido es de 10 s), pero ya nadie lo espera.
FAST_TIMEOUT_S = 8.0
FULL_TIMEOUT_S = 45.0
#: Una resolucion mas lenta que esto se registra como aviso para diagnosticar.
SLOW_LOG_S = 5.0

#: googlevideo corta o niega rangos abiertos: siempre pedimos trozos acotados.
MAX_CHUNK = 1024 * 1024

#: Los resultados se guardan hasta 60 s antes de que venza la URL de formato.
CACHE_MARGIN_S = 60.0
#: Cuanto antes de ese margen se renueva la URL en background. Asi un 403 antes
#: del primer byte no obliga a re-resolver DENTRO de la peticion de audio.
REFRESH_LEAD_S = 5 * 60
CACHE_MAX = 64

#: Calidad de transmision elegida en Ajustes. `auto` (o ausente) mantiene la
#: eleccion de siempre (la mejor pista original); `saver` pide la mas ligera y
#: `high` la de mas bitrate. El nombre viaja en la query del proxy, no se
#: traduce: es el mismo valor que guarda el frontend.
QUALITY_AUTO = "auto"
QUALITY_SAVER = "saver"
QUALITY_HIGH = "high"
QUALITIES = (QUALITY_AUTO, QUALITY_SAVER, QUALITY_HIGH)
_FORMAT_POR_CALIDAD = {QUALITY_SAVER: "worstaudio", QUALITY_HIGH: "bestaudio"}

_VIDEO_RE = re.compile(r"(?:v=|/)([A-Za-z0-9_-]{11})(?:[?&#/]|$)")
_RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")


@dataclass(frozen=True)
class StreamInfo:
    """Lo que necesita el proxy para servir una pista, sin el resto del info."""

    url: str
    headers: dict[str, str]
    ext: str
    mime: str
    filesize: int | None
    duration: float | None
    expires_at: float
    path: str
    #: El visitor_data con que se resolvio (None por el camino completo).
    visitor: str | None = None
    #: Para la pestana Datos: codec del formato y kb/s medios, si se saben.
    codec: str | None = None
    bitrate: float | None = None


# ---------------------------------------------------------------- visitor data
_visitor: str | None = None
_visitor_at = 0.0
_visitor_failed_at = 0.0
#: Ultimo visitor que funciono, aunque su TTL haya vencido: vale mas intentar
#: el camino rapido con el que un fallo de red obligue a todos al completo.
_visitor_stale: str | None = None
_visitor_lock = threading.Lock()

#: YoutubeDL listos: el play y las dos preparaciones que lo siguen llegan juntos.
POOL_SIZE = 3
_pool: queue.Queue = queue.Queue(maxsize=POOL_SIZE)
_pool_visitor: str | None = None
_pool_lock = threading.Lock()


def _visitor_from_sw(text: str) -> str | None:
    """El visitor_data de `sw.js_data`: `)]}'` y un JSON con el valor en
    [0][2][0][0][13]. None si la forma no es la esperada."""
    import json

    if text.startswith(")]}'"):
        text = text[4:]
    try:
        valor = json.loads(text)[0][2][0][0][13]
    except (ValueError, LookupError, TypeError):
        return None
    return valor if isinstance(valor, str) and _VISITOR_OK.match(valor) else None


def _fetch_visitor_sync() -> str | None:
    """Pide el visitor_data; solo se loguea si falla (nunca va al critical path)."""
    try:
        with httpx.Client(timeout=httpx.Timeout(8.0), follow_redirects=True,
                          headers={"User-Agent": "Mozilla/5.0"}) as c:
            try:
                r = c.get(VISITOR_SW_URL)
                if r.status_code == 200:
                    valor = _visitor_from_sw(r.text)
                    if valor:
                        return valor
            except httpx.HTTPError as e:
                log.info("stream: sw.js_data no contesto: %s", e)
            r = c.get(VISITOR_URL)
            r.raise_for_status()
        m = VISITOR_RE.search(r.text)
        return m.group(1) if m else None
    except Exception as e:
        log.info("stream: no se pudo leer visitor_data: %s", e)
        return None


#: Espera antes de preparar yt-dlp: importarlo es CPU pura (~1 s en el PC,
#: varias veces mas en un telefono) y no debe competir con la primera pantalla.
PREWARM_DELAY_S = 4.0
#: Video publico y estable para la extraccion de calentamiento ("Me at the zoo").
WARM_VIDEO = "https://www.youtube.com/watch?v=jNQXAC9IVRw"


def _prewarm_sync(visitor: str | None) -> StreamInfo | None:
    """Llena el pool de YoutubeDL y paga de antemano lo que solo se paga una vez.

    La primera extraccion del proceso cuesta ~450 ms de CPU que no son red:
    cargar los certificados (~230 ms, ver `ytdlp_tls`), importar los modulos del
    extractor de YouTube y compilar sus expresiones regulares. Antes eso lo
    pagaba el primer play, y como el play y las dos preparaciones llegan juntos
    y cada una construia su YoutubeDL, las tres tardaban ~1,5 s. Aca se hace
    UNA extraccion real (sin procesar) con el primero y se dejan los demas
    construidos, sin red: comparten el contexto TLS ya cargado.
    """
    global _pool_visitor
    t0 = time.monotonic()
    listos = []
    muestra = None
    for i in range(POOL_SIZE):
        ydl = _new_youtube(visitor)
        if i == 0:
            try:
                info = ydl.extract_info(WARM_VIDEO, download=False, process=False)
                muestra = _from_info(pick_audio(info), "fast")
            except Exception as e:
                log.info("stream: la extraccion de calentamiento fallo: %s", e)
        listos.append(ydl)
    with _pool_lock:
        if _pool_visitor not in (None, visitor):
            return muestra
        _pool_visitor = visitor
        for ydl in listos:
            try:
                _pool.put_nowait(ydl)
            except queue.Full:
                break
    log.info("stream: pool listo (%d YoutubeDL) en %d ms", len(listos),
             int((time.monotonic() - t0) * 1000))
    return muestra


async def warm_direct() -> bool:
    """Deja lista la peticion directa: certificados, visitor_data y las
    conexiones con YouTube y googlevideo. Es casi todo red, asi que no espera
    como el resto. False si todavia no hay con que hacerla."""
    try:
        if not stream_direct.ready():
            return False
        cliente = await asyncio.to_thread(client)
        visitor = await ensure_visitor()
        if not visitor:
            return False
        info = await stream_direct.extract(cliente, video_id(WARM_VIDEO), visitor)
        await _open_connection(cliente, _from_info(pick_audio(info), "direct"))
        return True
    except Exception as e:
        log.info("stream: la preparacion directa fallo: %r", e)
        return False


async def warm_visitor() -> None:
    """Arranca en background al levantar la app; un fallo solo se registra."""
    try:
        visitor = await ensure_visitor()
        muestra = None
        if visitor:
            await asyncio.sleep(PREWARM_DELAY_S)
            muestra = await run_ytdlp(_prewarm_sync, visitor)
        # yt-dlp ya esta importado: sus datos del cliente valen para la
        # peticion directa de ahora y la del proximo arranque.
        await asyncio.to_thread(stream_direct.learn)
        # El cliente del proxy carga sus certificados al crearse: mejor ahora
        # que en el primer play.
        cliente = await asyncio.to_thread(client)
        if muestra is not None:
            await _open_connection(cliente, muestra)
    except Exception as e:
        log.info("stream: preparacion en background fallo: %s", e)


async def _open_connection(cliente: httpx.AsyncClient, info: StreamInfo) -> None:
    """Un byte del video de calentamiento: deja abierta (y en el pool, ver
    `KEEPALIVE_S`) la conexion TLS con el googlevideo de la zona, que suele
    ser el mismo de las canciones que se pidan despues."""
    try:
        headers = {**info.headers, "Range": "bytes=0-0"}
        async with cliente.stream("GET", info.url, headers=headers) as r:
            await r.aread()
    except Exception as e:
        log.info("stream: no se pudo abrir googlevideo de antemano: %s", e)


async def ensure_visitor() -> str | None:
    """Devuelve el visitor_data en cache o lo busca; TTL de 6 h.

    Un fallo al refrescar NO borra el ultimo bueno: durante el backoff se
    devuelve igual, para que esa sola peticion a la home no fuerce el camino
    completo durante minutos. El backoff solo espacia los INTENTOS.
    """
    global _visitor_task
    global _visitor, _visitor_at, _visitor_stale
    now = time.time()
    with _visitor_lock:
        if _visitor is None and _visitor_stale is None:
            # El de la sesion anterior, si no vencio: un visitor_data bueno lo
            # sigue siendo, y pedir otro es volver a jugarsela.
            guardado = stream_direct.saved_visitor()
            if guardado and guardado[0] not in _rejected \
                    and 0 <= now - guardado[1] < VISITOR_TTL_S:
                _visitor, _visitor_at = guardado
                _visitor_stale = _visitor
        if _visitor and now - _visitor_at < VISITOR_TTL_S:
            return _visitor
        if now - _visitor_failed_at < VISITOR_BACKOFF_S:
            return _visitor_stale
    # Una sola visita a la home aunque lleguen varios plays a la vez (el play
    # y las dos preparaciones): antes cada uno bajaba la home por su cuenta.
    task = _visitor_task
    if task is None or task.done() or task.get_loop() is not asyncio.get_running_loop():
        task = _visitor_task = asyncio.ensure_future(_refresh_visitor())
    return await asyncio.shield(task)


_visitor_task: asyncio.Future | None = None


async def _refresh_visitor() -> str | None:
    global _visitor, _visitor_at, _visitor_failed_at, _visitor_stale
    data = await asyncio.to_thread(_fetch_visitor_sync)
    with _visitor_lock:
        if data:
            _visitor = data
            _visitor_at = time.time()
            _visitor_stale = data
            _visitor_failed_at = 0.0
        else:
            _visitor_failed_at = time.time()
    if data:
        _reset_pool()
        await asyncio.to_thread(stream_direct.save_visitor, data, time.time())
    return data if data else _visitor_stale


def cached_visitor() -> str | None:
    """El visitor_data si ya esta y no vencio; nunca sale a buscarlo."""
    with _visitor_lock:
        if _visitor and time.time() - _visitor_at < VISITOR_TTL_S:
            return _visitor
    return None


async def fast_raw(url: str) -> dict | None:
    """Extraccion SIN procesar por el camino rapido, para una descarga de audio.

    Con ella la descarga se salta la extraccion completa (~2 s de ~3,3 s en el
    PC) y solo elige formato y baja. Usa el visitor_data que ya haya (lo pide
    el arranque): una descarga nunca espera a la home de YouTube. None si no
    hay o si algo falla: la descarga sigue por su camino de siempre.
    """
    visitor = cached_visitor()
    if not visitor:
        return None
    try:
        raw = await asyncio.wait_for(
            run_ytdlp(_fast_extract_sync, visitor, url), FAST_TIMEOUT_S)
    except Exception as e:
        log.info("stream: extraccion rapida para descargar fallo (%s)", type(e).__name__)
        return None
    return raw if isinstance(raw, dict) and raw.get("formats") else None


def invalidate(failed: str | None = None) -> None:
    """Descarta el visitor_data y los YoutubeDL construidos con el.

    El ultimo bueno (`_visitor_stale`) se queda: aqui se llega por el fallo de
    UN video, y si ademas la home no contesta es lo unico que evita que todos
    los siguientes vayan por el camino completo. Salvo si lo que fallo era ese
    mismo respaldo (la home ya no daba uno nuevo): seguir probandolo costaria
    el intento rapido en cada resolve.
    """
    global _visitor, _visitor_at, _visitor_failed_at, _visitor_stale
    with _visitor_lock:
        if failed is not None and failed == _visitor_stale and failed != _visitor:
            _visitor_stale = None
            stream_direct.save_visitor(None)
        _visitor = None
        _visitor_at = 0.0
        _visitor_failed_at = 0.0
    _reset_pool()


#: Los ultimos visitor_data descartados por un 403 (ver `discard_visitor`).
_rejected: list[str] = []
REJECTED_MAX = 16


def discard_visitor(info: StreamInfo) -> bool:
    """Descarta el visitor_data de una URL que googlevideo nego sin vencer.

    YouTube reparte visitor_data que valen para resolver pero no para bajar:
    sus URL dan 403 en cuanto se piden, o al pasar del primer MiB, y siguen
    asi siempre (medido el 2026-12-13: 4 de 24). Renovar la URL con el mismo
    visitor da otra igual de mala, asi que una sesion que empezaba con uno de
    esos no sonaba hasta vencer el TTL. Las demas URL resueltas con el se
    borran tambien. Devuelve False si la URL simplemente vencio.
    """
    global _visitor, _visitor_at, _visitor_failed_at, _visitor_stale
    malo = info.visitor
    if not malo or info.expires_at <= time.time():
        return False
    with _visitor_lock:
        if malo not in _rejected:
            _rejected.append(malo)
            del _rejected[:-REJECTED_MAX]
        if _visitor_stale == malo:
            _visitor_stale = None
        actual = _visitor == malo
        if actual:
            _visitor = None
            _visitor_at = 0.0
            _visitor_failed_at = 0.0
    with _lock:
        for clave in [k for k, v in _cache.items() if v.visitor == malo]:
            del _cache[clave]
    if actual:
        log.info("stream: visitor_data descartado, googlevideo niega sus URL")
        stream_direct.save_visitor(None)
        _reset_pool()
    return True


def _reset_pool() -> None:
    global _pool_visitor
    with _pool_lock:
        _pool_visitor = None
        while True:
            try:
                ydl = _pool.get_nowait()
            except queue.Empty:
                break
            close = getattr(ydl, "close", None)
            if callable(close):
                try:
                    close()
                except Exception:
                    pass


def _new_youtube(visitor: str | None):
    import yt_dlp

    from .ytdlp_player_cache import cache_prepared_player
    from .ytdlp_tls import share_ssl_contexts

    share_ssl_contexts()
    cache_prepared_player()

    args: dict[str, Any] = {
        "youtube": {
            "player_client": ["visionos"],
            # Sin saltar "configs": yt-dlp 2026.12.6 se rompe con ese salto
            # (UnboundLocalError de `new_player_ytcfg`) y todo play caia al
            # camino completo, 4-6 s en el Pixel. Con visionos no cuesta nada.
            "player_skip": ["webpage", "initial_data"],
            "skip": ["hls"],
        }
    }
    if visitor:
        args["youtube"]["visitor_data"] = [visitor]
    return yt_dlp.YoutubeDL({
        "quiet": True,
        "no_warnings": True,
        "skip_download": True,
        "socket_timeout": 10,
        "extractor_args": args,
    })


@contextmanager
def _pooled(visitor: str | None):
    """Presta un YoutubeDL del pool; se descarta si falla o cambia el visitor."""
    global _pool_visitor
    with _pool_lock:
        if _pool_visitor != visitor:
            while True:
                try:
                    viejo = _pool.get_nowait()
                except queue.Empty:
                    break
                close = getattr(viejo, "close", None)
                if callable(close):
                    try:
                        close()
                    except Exception:
                        pass
            _pool_visitor = visitor
        try:
            ydl = _pool.get_nowait()
        except queue.Empty:
            ydl = None
    if ydl is None:
        ydl = _new_youtube(visitor)
    try:
        yield ydl
    except Exception as e:
        if video_specific(e):
            # El video no se puede ver (edad, privado, region): la instancia
            # esta sana y vuelve al pool como si nada.
            try:
                _pool.put_nowait(ydl)
                raise
            except queue.Full:
                pass
        close = getattr(ydl, "close", None)
        if callable(close):
            try:
                close()
            except Exception:
                pass
        raise
    else:
        try:
            _pool.put_nowait(ydl)
        except queue.Full:
            close = getattr(ydl, "close", None)
            if callable(close):
                try:
                    close()
                except Exception:
                    pass


#: Errores de UN video, no del visitor_data ni de la instancia: un video con
#: limite de edad no puede tirar el pool y el visitor de todos los demas (cada
#: play siguiente volvia a pagar la home de YouTube y un YoutubeDL nuevo).
_VIDEO_SPECIFIC = (
    "confirm your age", "age-restricted", "inappropriate for some users",
    "video unavailable", "private video", "this video is private",
    "has been removed", "no longer available", "not available in your country",
    "members-only", "join this channel", "premieres in", "live event will begin",
    "copyright",
)


def video_specific(e: BaseException) -> bool:
    """True si el fallo es del video pedido y no del camino rapido."""
    texto = str(e).lower()
    return any(m in texto for m in _VIDEO_SPECIFIC)


def _fast_extract_sync(visitor: str | None, url: str) -> dict:
    """La extraccion rapida entera en el hilo de yt-dlp: pedir la instancia,
    construirla si hace falta (antes eso pasaba en el loop) y devolverla."""
    with _pooled(visitor) as ydl:
        return ydl.extract_info(url, download=False, process=False)


# ------------------------------------------------------------------- resolucion
def video_id(url: str) -> str | None:
    m = _VIDEO_RE.search(url or "")
    return m.group(1) if m else None


def mime_of(ext: str) -> str:
    e = (ext or "").lower()
    if e in ("webm", "opus"):
        return "audio/webm"
    if e in ("m4a", "mp4", "aac"):
        return "audio/mp4"
    if e in ("mp3", "mpeg"):
        return "audio/mpeg"
    if e in ("ogg", "oga"):
        return "audio/ogg"
    return f"audio/{e}" if e else "application/octet-stream"


def expires_of(url: str) -> float:
    """`expire` del URL de formato (epoch); si no viene, una hora."""
    raw = parse_qs(urlparse(url or "").query).get("expire", [None])[0]
    if raw:
        try:
            return float(raw)
        except (TypeError, ValueError):
            pass
    return time.time() + 3600.0


def pick_audio(info: dict, quality: str | None = None) -> dict:
    """El formato de solo audio de un info SIN procesar (`process=False`).

    Procesar con yt-dlp es lo que mas CPU gasta: reconstruye la URL de los ~30
    formatos del video para elegir uno. En el telefono eso pesa mas que la red,
    asi que la eleccion es esta: solo audio, con URL, la pista original antes
    que un doblaje y, segun la calidad pedida, la de mas bitrate (`high`), la
    mas ligera (`saver`) o la de mas calidad que trae el info (`auto`, la de
    siempre: 251 opus o 140 m4a). Un info ya procesado (camino completo) trae
    la URL arriba y se devuelve tal cual: ahi el formato lo eligio yt-dlp.
    """
    if info.get("url") or not info.get("formats"):
        return info
    audios = [f for f in info["formats"]
              if f.get("url") and f.get("vcodec") == "none"
              and f.get("acodec") not in (None, "none")]
    if not audios:
        raise RuntimeError("el video no tiene formato de solo audio")

    def idioma(f):
        lp = f.get("language_preference")
        return -1 if lp is None else lp

    if quality == QUALITY_SAVER:
        # El doblaje puede ser mas ligero aun, pero no es la grabacion que se
        # pidio: solo se considera si no hay ninguna pista original.
        originales = [f for f in audios if idioma(f) >= 0] or audios
        best = min(originales, key=lambda f: (f.get("tbr") or 0, f.get("quality") or 0))
    elif quality == QUALITY_HIGH:
        best = max(audios, key=lambda f: (idioma(f), f.get("tbr") or 0))
    else:
        def orden(f):
            return (idioma(f), f.get("quality") or 0, f.get("tbr") or 0)

        best = max(audios, key=orden)
    return {**best, "duration": info.get("duration"),
            "http_headers": best.get("http_headers") or info.get("http_headers")}


def _from_info(info: dict, path: str) -> StreamInfo:
    url = info.get("url") or ""
    if not url:
        raise RuntimeError("yt-dlp no devolvio URL de formato")
    ext = str(info.get("ext") or "webm")
    size = info.get("filesize")
    if not isinstance(size, (int, float)) or isinstance(size, bool):
        size = info.get("filesize_approx")
    filesize = int(size) if isinstance(size, (int, float)) and size > 0 else None
    dur = info.get("duration")
    duration = float(dur) if isinstance(dur, (int, float)) and not isinstance(dur, bool) else None
    rate = info.get("tbr") or info.get("abr")
    codec = info.get("acodec")
    return StreamInfo(
        url=url,
        headers={str(k): str(v) for k, v in (info.get("http_headers") or {}).items()},
        ext=ext,
        mime=mime_of(ext),
        filesize=filesize,
        duration=duration,
        expires_at=expires_of(url),
        path=path,
        codec=codec if isinstance(codec, str) and codec not in ("none", "unknown") else None,
        bitrate=float(rate) if isinstance(rate, (int, float)) and rate > 0 else None,
    )


_cache: dict[str, StreamInfo] = {}
_pending: dict[str, asyncio.Task] = {}
_refreshing: set[str] = set()
_refresh_tasks: set[asyncio.Task] = set()
_lock = threading.Lock()


def cache_key(video_key: str, quality: str | None = None) -> str:
    """Dos calidades del mismo video son dos resoluciones: no se pisa una a
    otra. `auto` comparte la clave sin calidad, que es la que siempre hubo."""
    return video_key if quality in (None, QUALITY_AUTO) else f"{video_key}:{quality}"


def known(url: str, quality: str | None = None) -> StreamInfo | None:
    """Lo ya resuelto de un video, aunque su URL haya vencido. Nunca resuelve."""
    with _lock:
        return _cache.get(cache_key(video_id(url) or url, quality))


def fresh_for(video_key: str, older_than: float,
              quality: str | None = None) -> StreamInfo | None:
    """Entrada cacheada mas reciente que la que acaba de fallar."""
    with _lock:
        hit = _cache.get(cache_key(video_key, quality))
    return hit if hit and hit.expires_at > older_than else None


def maybe_refresh(url: str, quality: str | None = None) -> bool:
    """Renueva en background una URL que vence pronto, sin bloquear el play.

    La entrada anterior NO se borra: sigue sirviendo hasta que la nueva este
    lista. Si el reintento falla, el cache pierde la entrada (como antes) y el
    proxy puede volver a intentarlo en la peticion siguiente.
    """
    clave = cache_key(video_id(url) or url, quality)
    with _lock:
        info = _cache.get(clave)
        if not info or info.expires_at - CACHE_MARGIN_S - REFRESH_LEAD_S > time.time():
            return False
        if clave in _refreshing:
            return False
        _refreshing.add(clave)

    async def _bg() -> None:
        try:
            await resolve(url, force=True, quality=quality)
        except Exception as e:
            log.info("stream: renovacion en background fallo: %s", e)
        finally:
            with _lock:
                _refreshing.discard(clave)

    task = asyncio.create_task(_bg())
    _refresh_tasks.add(task)
    task.add_done_callback(_refresh_tasks.discard)
    return True


def drop(video_key: str, quality: str | None = None) -> None:
    """Saca una entrada vencida (o que el upstream ya no sirve)."""
    with _lock:
        _cache.pop(cache_key(video_key, quality), None)


def clear() -> None:
    """Solo para tests: limpia entradas y tareas en vuelo."""
    global _client, _visitor_stale, _gave_up
    _gave_up = float("-inf")
    with _lock:
        _cache.clear()
        _pending.clear()
        _refreshing.clear()
        _bytes.clear()
    _changed.clear()
    stream_heads.wipe()
    _rejected.clear()
    _client = None
    _visitor_stale = None
    invalidate()
    stream_direct.forget()


async def resolve(url: str, *, force: bool = False,
                  quality: str | None = None) -> StreamInfo:
    """Resuelve `url` con cache por id y calidad, y una sola tarea por clave."""
    vid = video_id(url) or url
    clave = cache_key(vid, quality)
    with _lock:
        hit = _cache.get(clave)
        usable = bool(not force and hit and hit.expires_at - CACHE_MARGIN_S > time.time())
        task = _pending.get(clave) if not force else None
        if not usable and task is None:
            task = asyncio.create_task(_resolve_uncached(url, clave, quality))
            _pending[clave] = task
            task.add_done_callback(lambda _t, c=clave: _pending.pop(c, None))
    if usable:
        # Se renueva ANTES de que venza, en background, para que el siguiente
        # play (o un 403) encuentre una URL nueva ya resuelta. Fuera del lock:
        # maybe_refresh toma el mismo cerrojo.
        if hit.expires_at - CACHE_MARGIN_S - REFRESH_LEAD_S <= time.time():
            maybe_refresh(url, quality)
        return hit
    return await asyncio.shield(task)


async def _resolve_direct(url: str, quality: str | None) -> StreamInfo | None:
    """La peticion directa a YouTube, o None para seguir con yt-dlp."""
    vid = video_id(url)
    if not vid or not stream_direct.ready():
        return None
    try:
        visitor = await ensure_visitor()
        if not visitor:
            return None
        info = await stream_direct.extract(client(), vid, visitor)
        return replace(_from_info(pick_audio(info, quality), "direct"), visitor=visitor)
    except Exception as e:
        log.info("stream: la peticion directa no sirvio (%r), sigue yt-dlp", e)
        return None


async def _resolve_uncached(url: str, clave: str,
                            quality: str | None = None) -> StreamInfo:
    t0 = time.monotonic()
    salida = await _resolve_direct(url, quality)
    if salida is None:
        salida = await _resolve_ytdlp(url, clave, quality)
    with _lock:
        # Un visitor descartado mientras se resolvia no vuelve a la cache.
        if salida.visitor is None or salida.visitor not in _rejected:
            _cache[clave] = salida
        if len(_cache) > CACHE_MAX:
            for vieja in sorted(_cache, key=lambda k: _cache[k].expires_at)[:len(_cache) - CACHE_MAX]:
                del _cache[vieja]
    pasado = time.monotonic() - t0
    log.log(logging.WARNING if pasado > SLOW_LOG_S else logging.INFO,
            "stream resolve %s: %s %d ms", clave, salida.path, int(pasado * 1000))
    return salida


async def _resolve_ytdlp(url: str, clave: str, quality: str | None) -> StreamInfo:
    from . import ytdlp_source
    from .ytdlp_source import BotCheckError

    visitor = None
    try:
        # Si el pool esta vacio (play antes de que termine el prewarm),
        # `_pooled` construye un YoutubeDL nuevo EN EL LOOP: sin esto, esa
        # primera construccion pagaria el import de yt_dlp ahi mismo.
        await ytdlp_source.ensure_yt_dlp_imported()
        visitor = await ensure_visitor()
        if not visitor:
            # Sin visitor_data el camino rapido choca con el muro: ni se intenta.
            raise RuntimeError("sin visitor_data")
        info = await asyncio.wait_for(
            run_ytdlp(_fast_extract_sync, visitor, url), FAST_TIMEOUT_S)
        salida = replace(_from_info(pick_audio(info, quality), "fast"), visitor=visitor)
    except Exception as e:
        # Un visitor_data viejo es la causa mas comun: se descarta y se reintenta
        # con el camino completo, que es mas lento pero aguanta el muro. Un
        # fallo del video (edad, privado) no dice nada del visitor: se queda.
        log.info("stream: camino rapido fallo (%s), probando el completo", type(e).__name__)
        if not video_specific(e):
            invalidate(visitor)
        try:
            formato = _FORMAT_POR_CALIDAD.get(quality, "bestaudio")
            info = await asyncio.wait_for(
                ytdlp_source.probe_info(url, format=formato), FULL_TIMEOUT_S)
            salida = _from_info(info, "full")
        except BotCheckError:
            raise
        except Exception as e2:
            log.info("stream: resolve %s fallo: %s", clave, e2)
            raise
    return salida


# ---------------------------------------------------------------------- proxy
class UpstreamGone(RuntimeError):
    """El formato vencio (403/410) antes de mandar el primer byte al cliente."""


def parse_range(value: str | None, size: int | None = None):
    """Devuelve `(start, end, parcial)`, None (ignorar) o "insatisfacible".

    `size=None` mientras no se conocen los bytes totales: el proxy lo saca del
    Content-Range del primer trozo del upstream.
    """
    if not value:
        return (0, None, False)
    m = _RANGE_RE.match(value.strip().lower())
    if not m:
        return (0, None, False)
    ini, fin = m.group(1), m.group(2)
    if not ini and not fin:
        return (0, None, False)
    if not ini:
        n = int(fin)
        if n <= 0:
            return "insatisfacible"
        if size is None:
            return (0, None, True)
        return (max(0, size - n), size - 1, True)
    start = int(ini)
    if size is not None and start >= size:
        return "insatisfacible"
    end = int(fin) if fin else None
    if end is not None:
        if end < start:
            return (0, None, False)
        if size is not None:
            end = min(end, size - 1)
    return (start, end, True)


#: Cuanto se guarda una conexion libre con googlevideo. Las canciones de una
#: zona caen en unos pocos servidores (4 en una prueba de 9 canciones): con
#: los 5 s de httpx cada play abria otra conexion TLS; asi el primer byte de
#: una canción nueva baja de 25-95 ms a 16-33 ms en el PC.
KEEPALIVE_S = 120.0


def make_client() -> httpx.AsyncClient:
    """Cliente async del proxy. Los tests lo cambian por httpx.MockTransport."""
    return httpx.AsyncClient(timeout=httpx.Timeout(30.0, read=60.0),
                             limits=httpx.Limits(max_keepalive_connections=16,
                                                 keepalive_expiry=KEEPALIVE_S),
                             follow_redirects=True, headers={"User-Agent": USER_AGENT},
                             **tls.options())


_client: httpx.AsyncClient | None = None


def client() -> httpx.AsyncClient:
    """Un cliente para todo el proceso: cada arranque y cada salto dentro de la
    cancion reusan la conexion abierta con googlevideo en vez de pagar otro
    handshake TLS (~0,1 s, mas en el telefono)."""
    global _client
    if _client is None or _client.is_closed:
        _client = make_client()
    return _client


async def aclose() -> None:
    """Cierra el cliente compartido al apagar la app."""
    global _client
    if _client is not None:
        await _client.aclose()
        _client = None


# ---------------------------------------------------------------- cortes de red
#: Espera entre reintentos de una peticion del reproductor cuando googlevideo no
#: contesta o corta: sin esto la respuesta llegaba truncada, el <audio> pedia el
#: resto, recibia un 502 y tiraba todo lo que ya tenia en el buffer.
RETRY_BACKOFF_S = (0.5, 1.0, 2.0, 3.0)
#: Hasta cuando se insiste. Sin nada mandado desde el byte 0 el usuario esta
#: esperando el primer sonido: el error tiene que salir pronto. A mitad de
#: cancion hay buffer y vale la pena aguantar.
RETRY_FIRST_S = 4.0
RETRY_MID_S = 180.0
#: Tras rendirse, la peticion que el navegador hace por el resto no vuelve a
#: esperar otros tres minutos.
GIVE_UP_MEMO_S = 30.0
#: Una lectura callada este rato se da por cortada (60 s el resto del proxy).
READ_TIMEOUT_S = 15.0
RETRY_CONNECT_S = 10.0
#: Como suenan en yt-dlp los fallos de red (envuelve el error en el suyo).
_NETWORK_MARKERS = ("transporterror", "getaddrinfo", "timed out", "timeout", "connection",
                    "network is unreachable", "name resolution", "unable to download")
_gave_up = float("-inf")


def network_error(e: BaseException) -> bool:
    """True si vale la pena reintentar: la red, no el video ni el servidor."""
    if isinstance(e, (httpx.TransportError, OSError, asyncio.TimeoutError)):
        return True
    texto = str(e).lower()
    return (not video_specific(e) and "http error" not in texto
            and any(m in texto for m in _NETWORK_MARKERS))


class _Retry:
    """El reloj de un corte: cuanto esperar y cuando rendirse."""

    def __init__(self) -> None:
        self.deadline: float | None = None
        self.tries = 0

    def ok(self) -> None:
        global _gave_up
        self.deadline = None
        self.tries = 0
        _gave_up = float("-inf")

    def pause(self, e: BaseException, limit: float) -> float:
        """Segundos hasta el proximo intento; relanza `e` si ya no toca."""
        global _gave_up
        now = time.monotonic()
        if self.deadline is None:
            if now - _gave_up < GIVE_UP_MEMO_S:
                limit = min(limit, RETRY_FIRST_S)
            self.deadline = now + limit
        left = self.deadline - now
        if left <= 0:
            if limit > RETRY_FIRST_S:
                _gave_up = now
            raise e
        delay = RETRY_BACKOFF_S[min(self.tries, len(RETRY_BACKOFF_S) - 1)]
        self.tries += 1
        return min(delay, left)


async def resolve_patiently(url: str, **opciones) -> StreamInfo:
    """`resolve` a mitad de una respuesta: sin red se insiste en vez de cortar."""
    retry = _Retry()
    while True:
        try:
            return await resolve(url, **opciones)
        except Exception as e:
            if not network_error(e):
                raise
            await asyncio.sleep(retry.pause(e, RETRY_MID_S))


# ------------------------------------------------------------- cache de bytes
#: Lo ya bajado de cada pista, desde el byte 0 y sin huecos, en memoria. Con
#: esto volver a la anterior, repetir o saltar a una que ya sono no sale a la
#: red: se sirve de aca sin resolver la URL ni esperar a googlevideo. Las
#: preparaciones dejan aca la cabeza de las que siguen (`HEAD_BYTES`), asi que
#: tocarlas arranca con bytes locales y el resto se pide mientras ya suena.
#: Los bytes de una pista no caducan (la URL si): la clave es video y calidad.
BYTES_BUDGET = 48 * 1024 * 1024
#: ~13 s de un opus de 160 kbit/s: de sobra para empezar a sonar mientras el
#: proxy abre el resto en googlevideo.
HEAD_BYTES = 256 * 1024
#: Trozos con que se sirve lo que ya esta en memoria.
SERVE_PIECE = 64 * 1024
#: Tope por pista en memoria (~14 min de opus): una mezcla de una hora se
#: quedaba con todo el presupuesto, porque la que suena nunca se desaloja, y
#: echaba a las demas. Pasado el tope, el resto se pide otra vez a la red.
ENTRY_MAX = 16 * 1024 * 1024


class Bytes:
    """El prefijo bajado de una pista. `total` es su tamano entero."""

    __slots__ = ("data", "total", "ext", "mime", "key", "itag", "lmt",
                 "from_disk", "verified", "confirmed", "played", "saved")

    def __init__(self, total: int | None, ext: str, mime: str, *,
                 key: str | None = None, itag: str | None = None,
                 lmt: str | None = None) -> None:
        self.data = bytearray()
        self.total = total
        self.ext = ext
        self.mime = mime
        self.key = key
        self.itag = itag
        self.lmt = lmt
        #: Cargada de disco en otra sesion, y si ya se comparo con lo que
        #: resuelve esta.
        self.from_disk = False
        self.verified = True
        #: googlevideo confirmo `total`; la toco el reproductor; ya en disco.
        self.confirmed = False
        self.played = False
        self.saved = False

    @property
    def have(self) -> int:
        return len(self.data)

    @property
    def complete(self) -> bool:
        return self.total is not None and len(self.data) >= self.total

    def add(self, pos: int, piece: bytes) -> None:
        """Solo crece por el final: un trozo de otra posicion se ignora."""
        if pos != len(self.data):
            return
        if self.total is not None:
            piece = piece[:max(0, self.total - pos)]
        self.data += piece[:max(0, ENTRY_MAX - pos)]
        self.keep()

    def keep(self) -> None:
        """Deja la cabeza en disco, una vez y solo de lo que se reprodujo."""
        if (self.saved or not (self.played and self.confirmed and self.key)
                or not (self.have >= HEAD_BYTES or self.complete)):
            return
        self.saved = True
        stream_heads.save(self.key, {
            "total": self.total, "ext": self.ext, "mime": self.mime,
            "itag": self.itag, "lmt": self.lmt}, bytes(self.data[:HEAD_BYTES]))

    def matches(self, info: StreamInfo) -> bool:
        """El mismo archivo: otro formato (otra calidad, el camino completo
        eligiendo distinto) no puede continuar estos bytes."""
        itag, lmt = file_id(info.url)
        return (info.ext == self.ext
                and (self.total is None or info.filesize is None
                     or info.filesize == self.total)
                and not (self.itag and itag and itag != self.itag)
                and not (self.lmt and lmt and lmt != self.lmt))


def file_id(url: str) -> tuple[str | None, str | None]:
    """`itag` y `lmt` del URL de formato: que archivo es, sin nada firmado."""
    query = parse_qs(urlparse(url or "").query)
    return query.get("itag", [None])[0], query.get("lmt", [None])[0]


def has_route() -> bool:
    """False sin red (modo avion): conectar un UDP no manda nada, solo pregunta
    al sistema si hay por donde salir."""
    for family, address in ((socket.AF_INET, "8.8.8.8"),
                            (socket.AF_INET6, "2001:4860:4860::8888")):
        try:
            with socket.socket(family, socket.SOCK_DGRAM) as s:
                s.connect((address, 53))
            return True
        except OSError:
            continue
    return False


_bytes: dict[str, Bytes] = {}
#: Claves cuyo archivo cambio con una respuesta a medias: el navegador tiene
#: bytes del viejo y solo se le vuelve a servir desde el byte 0.
_changed: set[str] = set()


def changed(key: str) -> bool:
    return key in _changed


def mark_changed(key: str) -> None:
    log.warning("stream: el archivo de %s cambio, se empieza de nuevo", key)
    drop_bytes(key)
    _changed.add(key)


def forget_change(key: str) -> None:
    _changed.discard(key)


def _from_disk(key: str) -> Bytes | None:
    found = stream_heads.load(key)
    if found is None:
        return None
    meta, data = found
    entry = Bytes(meta["total"], meta["ext"], meta["mime"], key=key,
                  itag=meta.get("itag"), lmt=meta.get("lmt"))
    entry.data += data
    entry.from_disk = entry.confirmed = entry.saved = True
    entry.verified = False
    return entry


def _recall(key: str) -> Bytes | None:
    """La entrada de memoria o, si no hay, la de disco."""
    with _lock:
        entry = _bytes.pop(key, None)
        if entry is not None:
            _bytes[key] = entry
            return entry
    entry = _from_disk(key)
    if entry is not None:
        with _lock:
            entry = _bytes.setdefault(key, entry)
        trim_bytes(entry)
    return entry


def cached_bytes(key: str) -> Bytes | None:
    """La entrada de la clave, si hay algo bajado; la marca como reciente."""
    entry = _recall(key)
    if entry is None or not entry.have:
        return None
    # Sin red, una cabeza de otra sesion sonaria unos segundos y se quedaria
    # esperando: mejor el error inmediato de siempre.
    if not (entry.verified or entry.complete or has_route()):
        return None
    return entry


def bytes_entry(key: str, info: StreamInfo) -> Bytes:
    """La entrada donde guardar lo que se baje de `info` (nueva si no casa)."""
    _recall(key)
    with _lock:
        entry = _bytes.pop(key, None)
        if entry is not None and not entry.matches(info):
            stream_heads.delete(key)
            entry = None
        if entry is None:
            itag, lmt = file_id(info.url)
            entry = Bytes(info.filesize, info.ext, info.mime,
                          key=key, itag=itag, lmt=lmt)
        else:
            entry.verified = True
            if entry.total is None:
                entry.total = info.filesize
        _bytes[key] = entry
    return entry


def drop_bytes(key: str) -> None:
    with _lock:
        _bytes.pop(key, None)
    stream_heads.delete(key)


def trim_bytes(keep: Bytes | None = None) -> None:
    """Suelta las pistas menos recientes hasta entrar en `BYTES_BUDGET`."""
    with _lock:
        total = sum(e.have for e in _bytes.values())
        for key in list(_bytes):
            if total <= BYTES_BUDGET:
                break
            if _bytes[key] is keep:
                continue
            total -= _bytes.pop(key).have


async def prefetch_head(key: str, info: StreamInfo, size: int = HEAD_BYTES) -> None:
    """Baja los primeros `size` bytes de una pista que todavia no los tiene."""
    entry = bytes_entry(key, info)
    if entry.have >= size or entry.complete:
        return
    up = Upstream(info, client(), entry.have, size - 1, cache=entry)
    await up.open()
    async for _ in up.body():
        pass


class Upstream:
    """Encadena rangos de 1 MiB hacia el cliente, cerrando al desconectarse.

    `cache` guarda de paso lo bajado (solo si continua el prefijo que ya tiene).
    `renew(info)` da una URL nueva del MISMO archivo si googlevideo niega un
    trozo despues de haber mandado bytes: sin esto el navegador recibia una
    respuesta cortada en el primer MiB y tenia que volver a pedirla.
    `resilient` (solo el reproductor) reabre desde el byte siguiente si la red
    se corta; las preparaciones fallan a la primera. `gone()` dice si el cliente
    ya se fue, para no insistir antes de que haya respuesta.
    """

    #: Renovaciones de la URL dentro de una misma respuesta.
    MAX_RENEW = 3

    def __init__(self, info: StreamInfo, client: httpx.AsyncClient,
                 start: int = 0, end: int | None = None, *,
                 cache: Bytes | None = None, renew=None,
                 resilient: bool = False, gone=None) -> None:
        self.info = info
        self.client = client
        self.start = start
        self.end = end
        self.total = info.filesize
        self.pos = start
        self.cache = cache
        self.renew = renew
        self.resilient = resilient
        self.gone = gone
        self._retry = _Retry()
        #: El total que dijo googlevideo: si cambia, ya es otro archivo. Lo de
        #: disco ya trae el suyo.
        self._upstream_total: int | None = (
            cache.total if cache is not None and cache.from_disk else None)
        if cache is not None and resilient:
            cache.played = True
            cache.keep()
        self._renewed = 0
        self._cm = None
        self._resp = None

    def _open_chunk(self):
        last = self.pos + MAX_CHUNK - 1
        if self.end is not None:
            last = min(last, self.end)
        headers = dict(self.info.headers)
        headers["Range"] = f"bytes={self.pos}-{last}"
        opciones = {}
        if self.resilient:
            opciones["timeout"] = httpx.Timeout(
                30.0, read=READ_TIMEOUT_S,
                connect=30.0 if self._retry.deadline is None else RETRY_CONNECT_S)
        return self.client.stream("GET", self.info.url, headers=headers, **opciones)

    async def _enter(self, cm):
        resp = await cm.__aenter__()
        if resp.status_code in (403, 410):
            await cm.__aexit__(None, None, None)
            raise UpstreamGone(f"upstream {resp.status_code}")
        if resp.status_code not in (200, 206):
            await cm.__aexit__(None, None, None)
            raise RuntimeError(f"upstream {resp.status_code}")
        cr = resp.headers.get("content-range", "")
        total = None
        if "/" in cr:
            try:
                total = int(cr.rsplit("/", 1)[1])
            except (TypeError, ValueError):
                pass
        if (resp.status_code == 200 and self.pos > 0) or (
                total is not None and self._upstream_total not in (None, total)):
            await cm.__aexit__(None, None, None)
            if (self.cache is not None and self.cache.from_disk
                    and total not in (None, self.cache.total)):
                mark_changed(self.cache.key)
            raise RuntimeError("upstream: el rango o el archivo cambiaron")
        if total is not None:
            self._upstream_total = total
            if self.total is None:
                self.total = total
            if self.cache is not None and total == self.cache.total:
                self.cache.confirmed = True
        self._cm, self._resp = cm, resp
        return resp

    async def open(self) -> int | None:
        """Abre el primer trozo para conocer el total antes de enviar headers."""
        if self.gone is None:
            return await self._open_first()
        # Starlette no cancela el endpoint si el cliente se va antes de que
        # haya respuesta: se mira aca para no seguir insistiendo solo.
        tarea = asyncio.ensure_future(self._open_first())
        try:
            while not (await asyncio.wait({tarea}, timeout=0.25))[0]:
                if await self.gone():
                    raise RuntimeError("el cliente se fue")
            return tarea.result()
        finally:
            tarea.cancel()

    async def _open_first(self) -> int | None:
        # Un rango que no empieza en 0 es un salto dentro de algo que ya suena.
        limite = RETRY_MID_S if self.start > 0 else RETRY_FIRST_S
        while True:
            try:
                await self._enter(self._open_chunk())
                self._retry.ok()
                return self.total
            except httpx.TransportError as e:
                if not self.resilient:
                    raise
                await asyncio.sleep(self._retry.pause(e, limite))

    async def _open_more(self) -> None:
        """Abre el trozo siguiente; con un 403 renueva la URL y reintenta.

        Hasta `MAX_RENEW` veces: la URL nueva puede salir de otro visitor_data
        igual de malo."""
        while True:
            try:
                await self._enter(self._open_chunk())
                return
            except UpstreamGone:
                if self.renew is None or self._renewed >= self.MAX_RENEW:
                    raise
                try:
                    nueva = await self.renew(self.info)
                except Exception as e:
                    if not (self.resilient and network_error(e)):
                        raise
                    # La URL vencio y no hay red para pedir otra: se reintenta
                    # como cualquier corte, sin gastar renovaciones.
                    raise httpx.ConnectError(f"renovar la URL: {e}") from e
                self._renewed += 1
                if nueva is None or nueva.ext != self.info.ext or (
                        self.total is not None
                        and nueva.filesize not in (None, self.total)):
                    raise
                log.info("stream: URL renovada a mitad de la respuesta (byte %d)", self.pos)
                self.info = nueva

    async def _close(self) -> None:
        cm, self._cm, self._resp = self._cm, None, None
        if cm is not None:
            await cm.__aexit__(None, None, None)

    def _done(self) -> bool:
        return ((self.total is not None and self.pos >= self.total)
                or (self.end is not None and self.pos > self.end))

    async def body(self):
        """Los bytes de `start` a `end`. `pos` avanza con cada trozo entregado,
        asi que tras un corte se sigue justo ahi: ni repite ni salta."""
        try:
            while True:
                try:
                    if self._resp is None:
                        if self._done():
                            break
                        await self._open_more()
                    got = 0
                    async for piece in self._resp.aiter_bytes(65536):
                        if self.cache is not None:
                            self.cache.add(self.pos, piece)
                        got += len(piece)
                        self.pos += len(piece)
                        self._retry.ok()
                        yield piece
                    await self._close()
                    if self.cache is not None:
                        trim_bytes(self.cache)
                    if got == 0:
                        if self.resilient and self.total is not None and not self._done():
                            raise httpx.RemoteProtocolError("cuerpo vacio antes del final")
                        break
                    if self._done():
                        break
                except httpx.TransportError as e:
                    if not self.resilient:
                        raise
                    try:
                        await self._close()
                    except httpx.TransportError:
                        pass
                    if self._done():
                        break
                    espera = self._retry.pause(e, RETRY_MID_S)
                    log.info("stream: corte en %d de %s (%r), reintento en %.1f s",
                             self.pos, self.total, e, espera)
                    await asyncio.sleep(espera)
        except Exception as e:
            log.warning("stream: upstream cortado en %d de %s: %r", self.pos, self.total, e)
            raise
        finally:
            await self._close()
