"""Cola global de descargas yt-dlp: concurrencia, persistencia y cancelacion.

Antes cada POST /api/download arrancaba un `asyncio.create_task` suelto: no
habia limite global, no se podia cancelar, los reintentos no sobrevivian a un
corte y un reinicio perdia la cola. Aca vive una cola FIFO con:

- un `asyncio.Semaphore` global de 2 descargas en curso;
- un item por descarga con el MISMO id del job (la ruta de progreso sigue
  funcionando sin cambios);
- persistencia atomica en `downloads-queue.json` dentro del dir de datos;
- cancelacion real (un Event que el progress hook de yt-dlp mira);
- reanudacion de trabajos parciales via `continuedl` (ver ytdlp_source).

Modulo neutral de starlette: lo llama main.py desde las rutas y desde el
lifespan. Todo el estado es de proceso y se guarda en disco en cada cambio que
importa.
"""
from __future__ import annotations

import asyncio
import dataclasses
import json
import logging
import os
import threading
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any

from . import activity
from .executors import run_storage

log = logging.getLogger("spitifo.downloads")

# Fase de RED: bajar bytes no quema CPU, asi que pueden ir varias a la vez.
# (P-downloads-pipeline-1: antes un unico semaforo de 2 confundia esperar red
# con transcodificar y un album en m4a tardaba el doble sin motivo.)
MAX_NETWORK = 4
# Fase de CPU: la conversion real a mp3 se limita aparte, porque ahi si hay
# un nucleo ocupado por pista. m4a/original NO cuentan (contenedor/AAC directo).
MAX_TRANSCODE = 2
#: Compatibilidad con el nombre que usan otros modulos y tests: el limite de
#: descargas "en curso" es ahora el de la fase de red.
MAX_RUNNING = MAX_NETWORK

#: Cada cuanto se reintenta la comprobacion de red mientras un item espera Wi-Fi.
NETWORK_CHECK_S = 1.0

# Los items terminados viven 24 h en la cola (para que la UI pueda reenganchar
# tras recargar) y se tiran del JSON al cargar y al guardar.
FINISHED_TTL_S = 24 * 3600.0

# El avance se copia al item como maximo 1 vez/s, pero el JSON solo se reescribe
# si cambio el estado o pasaron estos segundos: en el telefono cada write cuesta
# bateria (ver _progress_cb).
PROGRESS_SAVE_S = 5.0

# Estados por los que pasa un item. `queued` es "esperando el semaforo", el
# resto son los estados del job que ya publicaba ytdlp_source.
QUEUED = "queued"
ACTIVE = ("pending", "downloading", "processing", "saving")
FINISHED = ("done", "error", "cancelled")
BUSY_STATES = (QUEUED,) + ACTIVE

#: Con cambios en el diario del indice sin subir, cada cuanto se mira si ya toca.
COMPACT_CHECK_S = 30.0
#: Tope de la espera cuando la compactacion falla una y otra vez.
COMPACT_BACKOFF_MAX_S = 600.0
#: Con una tanda abierta (album o lista) el diario espera a su cierre, salvo que
#: acumule tantas veces su umbral de cambios.
BATCH_BACKLOG_FACTOR = 10

# Campos del job que se copian al item (y al JSON) para la vista de cola y para
# responder progreso aunque el proceso se haya reiniciado.
_RESULT_FIELDS = (
    "key", "filename", "size_mb", "format", "kind", "thumb_key", "height",
    "match", "match_label", "real_title", "downloaded_bytes", "speed", "eta",
    "total_bytes",
)

#: Fuentes que bajan por la ruta directa (resolve + archivo), sin yt-dlp.
#: Van por la cola igual que las de yt-dlp: mismo progreso y cancelacion.
DIRECT_SOURCES = ("archive", "jamendo", "wikimedia")

_LOCK = threading.Lock()
_QUEUE: dict[str, dict] = {}
_CANCELS: dict[str, threading.Event] = {}
_DONE: dict[str, asyncio.Event] = {}
_BG_TASKS: set = set()
#: El unico vigilante del diario (`compact_when_due`) y su aviso.
_COMPACTOR: asyncio.Task | None = None
_COMPACT_WAKE: asyncio.Event | None = None
#: La proxima revision tambien mira lo que haya en disco sin contar.
_COMPACT_LEFTOVER = False
#: La ultima revision fallo: el fin de una descarga no acorta la espera.
_COMPACT_FAILING = False
#: Cambio la red o la cuenta: la proxima revision empieza sin racha de fallos.
_COMPACT_RESET = False

#: Veces que un item se reencola solo si un cambio de cuenta lo corta.
ACCOUNT_REQUEUES = 2
_REQUEUED: dict[str, int] = {}
#: Lo mas que una descarga espera a que termine un cambio de cuenta. Un cambio
#: dura la subida previa (`main.FLUSH_CAP_S`) y poco mas.
ACCOUNT_SWITCH_WAIT_S = 60.0

# El semaforo se ata al loop en su primer uso: los tests corren varios
# asyncio.run distintos en el mismo proceso y un semaforo con waiters de otro
# loop daria "attached to a different loop".
_SEMAPHORES: "weakref.WeakKeyDictionary" = None  # type: ignore[assignment]


def _init_semaphores():
    global _SEMAPHORES
    if _SEMAPHORES is None:
        import weakref
        _SEMAPHORES = weakref.WeakKeyDictionary()
    return _SEMAPHORES


def _semaphore(kind: str = "network") -> asyncio.Semaphore:
    """Semaforo por loop Y por fase (`network` / `cpu`).

    Con un solo semaforo compartido, dos conversiones mp3 ocupaban los mismos
    huecos que dos descargas que solo esperan bytes: separarlas deja 4 streams
    en vuelo y como mucho 2 transcodificaciones reales.
    """
    loop = asyncio.get_running_loop()
    store = _init_semaphores()
    por_fase = store.get(loop)
    if por_fase is None:
        por_fase = {}
        store[loop] = por_fase
    sem = por_fase.get(kind)
    if sem is None:
        limite = MAX_TRANSCODE if kind == "cpu" else MAX_NETWORK
        sem = asyncio.Semaphore(limite)
        por_fase[kind] = sem
    return sem


# ------------------------------------------------------------- red / Wi-Fi
#: Lo que informa la UI (Bridge de Android o `navigator.connection`). `unknown`
#: NO bloquea: en escritorio no hay forma de saber si es Wi-Fi y no se puede
#: castigar al usuario por eso.
_NETWORK = {
    "type": "unknown",
    "online": True,
    "wifi_only": False,
    "roaming_allowed": True,
}

#: True desde que la UI informo el tipo de conexion en este proceso. Las
#: preferencias viven en la UI: en Android, hasta ese informe no se sabe si
#: hay «solo Wi-Fi» ni si el enlace son datos moviles.
_reported = False


def set_network(*, type: str | None = None, online: bool | None = None,
                wifi_only: bool | None = None,
                roaming_allowed: bool | None = None) -> dict:
    """Actualiza la ultima conexion conocida y las preferencias del usuario."""
    global _reported
    tipos = ("wifi", "cellular", "roaming", "ethernet", "other", "none",
             "unknown")
    with _LOCK:
        if type is not None:
            _reported = True
            _NETWORK["type"] = type if type in tipos else "unknown"
        if online is not None:
            _NETWORK["online"] = bool(online)
        if wifi_only is not None:
            _NETWORK["wifi_only"] = bool(wifi_only)
        if roaming_allowed is not None:
            _NETWORK["roaming_allowed"] = bool(roaming_allowed)
        return dict(_NETWORK)


def report_network(**cambios) -> dict:
    """`set_network` desde la ruta (en el event loop). Si con el informe vuelve
    la red, o pasa a ser otra, el diario se revisa ya y sin la espera crecida.
    El primer tipo informado no cuenta: llega en cada arranque."""
    with _LOCK:
        antes, informado = dict(_NETWORK), _reported
    ahora = set_network(**cambios)
    if ahora["online"] and (
            not antes["online"]
            or (informado and ahora["type"] != antes["type"])):
        compact_when_due(reset=True)
    return ahora


def network_payload() -> dict:
    with _LOCK:
        return dict(_NETWORK)


def _network_wait() -> str | None:
    """Fase en la que debe esperar el item, o None si puede seguir."""
    from .cloud.android import is_android
    with _LOCK:
        estado = dict(_NETWORK)
        informado = _reported
    # Solo Android: en la PC no hay datos moviles y la UI puede no informar
    # nunca. La UI no traduce esta fase: la fila sigue «En cola».
    if not informado and is_android():
        return "waiting_report"
    if not estado["online"]:
        return "waiting_network"
    tipo = estado["type"]
    if estado["wifi_only"] and tipo not in ("wifi", "ethernet", "unknown"):
        return "waiting_wifi"
    if not estado["roaming_allowed"] and tipo == "roaming":
        return "waiting_roaming"
    return None


# ------------------------------------------------------------ cambio de cuenta
def account_switching() -> bool:
    """True mientras el adapter armado es de una cuenta que se esta dejando:
    lo que se le suba ahora se corta."""
    from .storage import built_storage
    dejada = getattr(built_storage(), "account_left", None)
    return dejada is not None and dejada()


async def wait_account_switch() -> None:
    """Espera a que el adapter nuevo reemplace al de la cuenta que se deja,
    como mucho `ACCOUNT_SWITCH_WAIT_S`."""
    limite = time.monotonic() + ACCOUNT_SWITCH_WAIT_S
    while account_switching() and time.monotonic() < limite:
        await asyncio.sleep(NETWORK_CHECK_S)


# activity: un unico begin/end para TODO el periodo ocupado (bordes 0->1 y
# 1->0), balanceado aunque haya muchas descargas simultaneas.
_activity_on = False


def _activity_update() -> None:
    global _activity_on
    from .cloud.android import is_android
    android = is_android()
    with _LOCK:
        # Sin el informe de la UI (proceso de Android sin WebView) lo encolado
        # no puede avanzar: no justifica el servicio ni el wake lock. Cuentan
        # todos, tambien los que aun esperan hueco y no llevan la fase.
        retenida = android and not _reported
        ocupado = any(it.get("status") in BUSY_STATES
                      and not (retenida and it.get("status") == QUEUED)
                      for it in _QUEUE.values())
        accion = None
        if ocupado and not _activity_on:
            _activity_on = True
            accion = True
        elif not ocupado and _activity_on:
            _activity_on = False
            accion = False
    if accion is True:
        activity.begin()
    elif accion is False:
        activity.end()


# ------------------------------------------------------------------ archivo
def queue_path() -> Path:
    from .cloud.tokens import default_data_dir
    return default_data_dir() / "downloads-queue.json"


def _purge_finished_locked(now: float) -> None:
    """Saca del dict los terminados viejos (se llama con _LOCK tomado)."""
    viejos = [i for i, it in _QUEUE.items()
              if it.get("status") in FINISHED
              and now - it.get("updated_at", now) > FINISHED_TTL_S]
    for i in viejos:
        _QUEUE.pop(i, None)
        _REQUEUED.pop(i, None)


#: Serializa el guardado EN SI (el temp+replace de `_save_sync`), no el dict:
#: para eso ya esta `_LOCK`. Sin esto, dos guardados concurrentes (p. ej. un
#: tick de progreso y un cancel llegando juntos) escriben cada uno su PROPIO
#: temporal y hacen su PROPIO `os.replace`; el que gana la carrera del
#: replace puede ser el que tenia la foto mas vieja, y la actualizacion del
#: otro se pierde del archivo (aunque siga viva en memoria). Con el lock,
#: el guardado que efectivamente escribe ultimo es el que tomo la foto mas
#: reciente de `_QUEUE` (la foto se saca RECIEN adentro del lock, no antes de
#: pedirlo), asi que ninguna actualizacion se pierde aunque los guardados se
#: disparen fuera de orden.
_SAVE_LOCK = threading.Lock()


def _save_sync() -> None:
    """El guardado real: atomico (temporal + replace) y purga terminados viejos.

    Sin `fsync`: este JSON es un espejo reconstruible de la cola, no un dato
    cuya durabilidad haya que garantizar. `os.replace` ya deja el archivo
    siempre en un estado completo (o el viejo o el nuevo: nunca a medias ni
    vacio aunque el proceso muera a mitad de escritura), y en un telefono el
    fsync de cada tick de progreso es bateria y E/S regalados.
    """
    path = queue_path()
    with _SAVE_LOCK:
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            with _LOCK:
                _purge_finished_locked(time.time())
                payload = {"items": [dict(it) for it in _QUEUE.values()]}
            tmp = path.with_name(f".{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(payload, f, ensure_ascii=False)
                f.flush()
            os.replace(tmp, path)
        except OSError as e:
            log.warning("no se pudo guardar la cola de descargas: %s", e)


def _save() -> None:
    """Dispara `_save_sync`, sin bloquear el event loop con disco.

    `_update`/`enqueue`/`cancel`/`retry`/`cancel_group` son funciones
    SINCRONAS que se llaman tanto desde rutas async (una request, el worker de
    la cola) como desde el hilo del progress hook de yt-dlp (`_progress_cb`,
    que ya corre FUERA del loop, en el pool de yt-dlp). Con un loop corriendo
    en este hilo, el guardado real se manda al pool de storage; sin loop (ya
    estamos en un hilo de executor) se escribe de una, que no cuesta nada
    extra: ese hilo ya iba a tocar disco de todos modos.
    """
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        _save_sync()
        return
    run_storage(_save_sync)


def _load_sync() -> list[str]:
    """Lee y parsea el JSON de la cola (bloqueante: disco). Devuelve los ids a
    reanudar; NO los agenda (`_schedule` necesita el loop de asyncio, que este
    cuerpo puede correr fuera de el -- ver `load`/`load_async`)."""
    path = queue_path()
    if not path.is_file():
        return []
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        log.warning("no se pudo leer la cola de descargas: %s", e)
        return []

    now = time.time()
    reanudar: list[str] = []
    with _LOCK:
        _QUEUE.clear()
        for raw in data.get("items") or []:
            if not isinstance(raw, dict) or not raw.get("id"):
                continue
            item = dict(raw)
            estado = item.get("status")
            if estado in FINISHED and now - item.get("updated_at", now) > FINISHED_TTL_S:
                continue
            if estado in BUSY_STATES:
                item["status"] = QUEUED
                item["phase"] = None
            item.setdefault("created_at", now)
            item.setdefault("updated_at", now)
            _QUEUE[item["id"]] = item
            if item["status"] == QUEUED:
                reanudar.append(item["id"])
        # Las senales de cancelacion/progreso son de este proceso: se crean
        # frescas para los items recuperados.
        for jid in list(_QUEUE):
            _CANCELS[jid] = threading.Event()
            _DONE[jid] = asyncio.Event()

    if reanudar:
        log.info("cola recuperada: %d descarga(s) vuelven a la cola", len(reanudar))
    _activity_update()
    return reanudar


def load() -> None:
    """Recupera la cola al arrancar. Los que estaban en curso vuelven a `queued`.

    Sincrona de punta a punta (disco + agendado): la usan los tests, que la
    llaman sin un loop de asyncio corriendo (`_schedule` no hace nada sin
    loop, como siempre). Para arrancar el server de verdad sin bloquear el
    event loop con la lectura del JSON, usar `load_async`.
    """
    reanudar = _load_sync()
    for jid in reanudar:
        _ensure_job(jid)
        _schedule(jid)


async def load_async() -> None:
    """Igual que `load`, pero la lectura/parseo del JSON corre en el pool de
    storage: el lifespan la usa para no demorar `SPITIFO_READY` con un
    `read_text`+`json.loads` sincronos en el arranque. El agendado de los
    reanudados (`_schedule`) se hace de vuelta en el loop: necesita un loop
    corriendo en el hilo que lo llama.
    """
    reanudar = await run_storage(_load_sync)
    compact_when_due(leftover=True)
    for jid in reanudar:
        _ensure_job(jid)
        _schedule(jid)


# ------------------------------------------------------------------- helpers
def get_item(item_id: str) -> dict | None:
    with _LOCK:
        it = _QUEUE.get(item_id)
        return dict(it) if it is not None else None


def _reemplazado(item_id: str, intento: threading.Event) -> bool:
    """True si `intento` (su senal de cancelar) ya no es el del item: se
    reintento, y el estado, el job y las senales son del intento nuevo."""
    return _CANCELS.get(item_id) is not intento


def _update(item_id: str, *, save: bool = True, keep_cancelled: bool = False,
            del_job: bool = False, intento: threading.Event | None = None,
            **campos) -> dict | None:
    """Todo se decide bajo el lock, para que una cancelacion o un reintento que
    llegan a la vez no queden pisados.

    `keep_cancelled`: si el usuario ya lo cancelo, no se toca. `del_job`: son
    campos copiados del job; sobre un cancelado solo `done` cambia el estado.
    `intento`: quien escribe; si el item ya es de otro, no se toca."""
    with _LOCK:
        it = _QUEUE.get(item_id)
        if it is None or (intento is not None
                          and _reemplazado(item_id, intento)):
            return None
        if it.get("status") == "cancelled":
            if keep_cancelled:
                return dict(it)
            # Un aviso de progreso que llega justo despues de cancelar no puede
            # devolver el item a "downloading", ni un fallo de la subida a
            # "error": solo un job terminado ("done") lo pisa.
            if del_job and campos.get("status") != "done":
                campos.pop("status", None)
                campos.pop("phase", None)
        it.update(campos)
        it["updated_at"] = time.time()
        copia = dict(it)
    if save:
        _save()
    _activity_update()
    return copia


def _sync_from_job(item_id: str, job: dict, *, save: bool = False,
                   intento: threading.Event | None = None) -> None:
    """Copia el estado/publicacion del job al item (progreso en vivo)."""
    if not job:
        return
    cambios = {k: job[k] for k in ("status", "phase", "progress", *_RESULT_FIELDS,
                                   "error", "error_code")
               if k in job}
    if cambios:
        _update(item_id, save=save, del_job=True, intento=intento, **cambios)


def _progress_cb(item_id: str, intento: threading.Event | None = None):
    """Aviso de progreso: un cambio de status/phase pasa al item en el acto y
    el avance suelto 1 vez/s. El JSON solo se reescribe si cambio status/phase
    o pasaron PROGRESS_SAVE_S."""
    ultimo = [0.0]
    ultimo_save = [0.0]
    ultima_fase: list[tuple | None] = [None]

    def cb() -> None:
        from .ytdlp_source import get_job
        ahora = time.time()
        job = get_job(item_id) or {}
        fase = (job.get("status"), job.get("phase"))
        cambio = fase != ultima_fase[0]
        if not cambio and ahora - ultimo[0] < 1.0:
            return
        ultimo[0] = ahora
        ultima_fase[0] = fase
        guardar = cambio or ahora - ultimo_save[0] >= PROGRESS_SAVE_S
        if guardar:
            ultimo_save[0] = ahora
        _sync_from_job(item_id, job, save=guardar, intento=intento)

    return cb


def _archive_progress_cb(item_id: str, intento: threading.Event):
    """Progreso de una descarga directa, con el MISMO formato que yt-dlp.

    Recibe `(got, total)` de `downloader._download_to` y lo publica en el
    item: `progress` 0..100 si el total se conoce, None si no (desconocido,
    nunca inventado), mas `downloaded_bytes`, `total_bytes`, `speed`
    (bytes/s) y `eta` (segundos). Como el de yt-dlp, a lo sumo un aviso
    por segundo (el trozo final siempre pasa) y el JSON solo se reescribe
    al cambiar de fase o cada `PROGRESS_SAVE_S`.
    """
    ultimo = [0.0]
    ultimo_save = [0.0]
    fase: list[str | None] = [None]
    medida = [0.0, 0]  # (monotonic, bytes) de la muestra anterior aceptada
    velocidad: list[float | None] = [None]

    def cb(got: int, total: int | None) -> None:
        ahora = time.monotonic()
        es_final = total is not None and got >= total
        if not es_final and fase[0] is not None and ahora - ultimo[0] < 1.0:
            return
        ultimo[0] = ahora
        dt = ahora - medida[0]
        if medida[1] and dt >= 0.25:
            velocidad[0] = (got - medida[1]) / dt
        medida[0], medida[1] = ahora, got
        vel = velocidad[0]
        guardar = (fase[0] != "downloading"
                   or ahora - ultimo_save[0] >= PROGRESS_SAVE_S)
        if guardar:
            ultimo_save[0] = ahora
        fase[0] = "downloading"
        _update(item_id, save=guardar, del_job=True, intento=intento,
                status="downloading", phase="downloading",
                progress=min(100.0, round(got / total * 100, 1)) if total else None,
                downloaded_bytes=got, total_bytes=total, speed=vel,
                eta=round((total - got) / vel) if total and vel else None)

    return cb


def _archive_phase_cb(item_id: str, intento: threading.Event):
    """Fases posteriores a la bajada de una directa, con los nombres de yt-dlp.

    `converting` (la conversión a mp3/m4a) y `uploading` (guardar/subir el
    archivo, con su propio porcentaje): sin esto la fila se quedaba en
    «downloading» al 100 % durante la conversión y la subida, que en un
    FLAC grande con Drive es justo la parte larga. Como el progreso de
    bajada, a lo sumo un aviso por segundo y el JSON solo al cambiar de
    fase o cada `PROGRESS_SAVE_S`.
    """
    ultimo = [0.0]
    ultimo_save = [0.0]
    ultima_fase: list[str | None] = [None]

    def cb(phase: str, progress: float | None = None) -> None:
        ahora = time.monotonic()
        cambio = phase != ultima_fase[0]
        if not cambio and ahora - ultimo[0] < 1.0:
            return
        ultimo[0] = ahora
        ultima_fase[0] = phase
        guardar = cambio or ahora - ultimo_save[0] >= PROGRESS_SAVE_S
        if guardar:
            ultimo_save[0] = ahora
        _update(item_id, save=guardar, del_job=True, intento=intento,
                status="processing", phase=phase,
                progress=(100.0 if progress is None
                          else min(100.0, max(0.0, progress))),
                speed=None, eta=None)

    return cb


def _to_track(item: dict):
    from .models import Track
    datos = dict(item.get("track") or {})
    datos.pop("downloadable", None)
    if item.get("source") == "itunes":
        extra = dict(datos.get("extra") or {})
        extra["from_itunes"] = True
        datos["extra"] = extra
    campos = {f.name for f in dataclasses.fields(Track)}
    return Track(**{k: v for k, v in datos.items() if k in campos})


def _ensure_job(item_id: str, item: dict | None = None) -> None:
    from .ytdlp_source import ensure_job
    it = item or get_item(item_id) or {}
    title = (it.get("track") or {}).get("title") or ""
    ensure_job(item_id, title)


def _schedule(item_id: str) -> None:
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return
    with _LOCK:
        cancel = _CANCELS.setdefault(item_id, threading.Event())
        hecho = _DONE.get(item_id)
    task = loop.create_task(_worker(item_id, cancel, hecho))
    _BG_TASKS.add(task)
    task.add_done_callback(_BG_TASKS.discard)


# ------------------------------------------------------------------ la cola
def _misma_directa(fuente: str, track: dict) -> tuple | None:
    """Con que se reconoce una pista directa pedida dos veces, o None.

    La identidad del archivo (item y archivo en Archive) y, sin source_id,
    tambien la URL entera: en varias fuentes la identidad sola sale de su
    ultimo tramo, que puede ser igual en dos pistas distintas.
    """
    from .fileinfo import direct_identity
    source_id = str(track.get("source_id") or "")
    url = str(track.get("audio_url") or "")
    if not source_id and not url:
        return None
    identidad = direct_identity(SimpleNamespace(
        source=fuente, source_id=source_id, audio_url=url,
        extra=track.get("extra")))
    return (identidad, "" if source_id else url)


def enqueue(specs: list[dict], group: dict | None = None) -> list[dict]:
    """Encola items y devuelve `[{id, key}]` en el orden pedido.

    Cada `spec` trae: source, track (dict), fmt, media, height, query y
    key_base. Si ya hay un item con la misma clave esperando o corriendo, no se
    crea otro: se devuelve el id existente (dedupe por archivo de salida).

    Las fuentes directas son la excepción: dos pistas distintas pueden
    compartir título y artista (todas las de un concierto de Archive
    traen el título de la búsqueda), y las guardadas de un mismo disco, el
    source_id: cuentan la clave y la identidad del archivo
    (`_misma_directa`). La misma pista pedida dos veces sigue sin
    duplicarse.
    """
    now = time.time()
    salida: list[dict] = []
    nuevos: list[str] = []
    group_payload = dict(group) if isinstance(group, dict) else None
    with _LOCK:
        if group_payload and group_payload.get("id"):
            # Cada tanda queda distinguible: al volver a bajar el mismo grupo se
            # descartan solo los terminados de ese grupo (la tanda vieja), sin
            # tocar items en curso ni nada fuera de este grupo.
            group_payload["batch"] = str(time.time_ns())
            gid = group_payload["id"]
            stale = [i for i, it in _QUEUE.items()
                     if it.get("status") in FINISHED
                     and isinstance(it.get("group"), dict)
                     and it["group"].get("id") == gid]
            for i in stale:
                _QUEUE.pop(i, None)
                _REQUEUED.pop(i, None)
        for spec in specs:
            key = spec.get("key_base") or ""
            fuente = spec.get("source") or ""
            if fuente in DIRECT_SOURCES:
                misma = _misma_directa(fuente, spec.get("track") or {})
                existente = next(
                    (it for it in _QUEUE.values()
                     if misma is not None
                     and it.get("status") in BUSY_STATES
                     and it.get("source") == fuente
                     and it.get("key_base") == key
                     and _misma_directa(fuente, it.get("track") or {})
                     == misma),
                    None)
            else:
                # Una directa en curso con la misma clave NO fusiona: es
                # otra grabacion que puede convivir con sufijo (la
                # eleccion de clave al publicar lo resuelve), no este
                # mismo archivo. Entre descargas de yt-dlp la clave de
                # salida sigue siendo la identidad, como hasta ahora.
                existente = next(
                    (it for it in _QUEUE.values()
                     if it.get("key_base") == key
                     and it.get("source") not in DIRECT_SOURCES
                     and it.get("status") in BUSY_STATES),
                    None)
            if existente is not None:
                # Sigue en curso de la tanda anterior del mismo grupo: pasa a la
                # nueva, o el aviso del grupo (que cuenta la ultima) la perderia.
                viejo = existente.get("group")
                if (group_payload and isinstance(viejo, dict)
                        and viejo.get("id") == group_payload.get("id")):
                    existente["group"] = dict(group_payload)
                salida.append({"id": existente["id"], "key": key})
                continue

            from .ytdlp_source import new_job
            jid = new_job((spec.get("track") or {}).get("title") or "")
            item = {
                "id": jid,
                "track": dict(spec.get("track") or {}),
                "source": spec.get("source") or "ytdlp",
                "fmt": spec.get("fmt") or "original",
                "media": spec.get("media") or "audio",
                "height": spec.get("height"),
                "query": spec.get("query"),
                "key_base": key,
                "ident": dict(spec.get("ident") or {}),
                "group": dict(group_payload) if group_payload else None,
                "status": QUEUED,
                "phase": None,
                "progress": 0.0,
                "downloaded_bytes": None,
                "total_bytes": None,
                "speed": None,
                "eta": None,
                "error": None,
                "error_code": None,
                "result": None,
                "created_at": now,
                "updated_at": now,
            }
            _QUEUE[jid] = item
            _CANCELS[jid] = threading.Event()
            _DONE[jid] = asyncio.Event()
            salida.append({"id": jid, "key": key})
            nuevos.append(jid)
    _save()
    _activity_update()
    for jid in nuevos:
        _schedule(jid)
    return salida


#: Una tanda de escritura del indice por GRUPO (album/lista), compartida por
#: todos sus workers: la abre la primera pista y la cierra la ultima, asi un
#: album de 15 temas sube el indice UNA vez, no 15 (P-drive-io-2).
_BATCH_LOCK = threading.Lock()
#: La clave lleva el adapter: una pista reencolada tras un cambio de cuenta no
#: entra en la tanda del retirado. `cm` lo mantiene vivo, asi su `id` no se repite.
_BATCHES: dict[tuple[str, int], tuple[object, int]] = {}


def _group_batch_enter(group_id: str) -> tuple[str, int] | None:
    """Suma una pista a la tanda del grupo. Devuelve la clave para
    `_group_batch_exit`, o None si no hay tanda."""
    from .storage import get_storage
    storage = get_storage()
    clave = (group_id, id(storage))
    with _BATCH_LOCK:
        actual = _BATCHES.get(clave)
        if actual is not None:
            cm, n = actual
            _BATCHES[clave] = (cm, n + 1)
            return clave
    gestor = getattr(storage, "batch_index_writes", None)
    if gestor is None:
        return None  # storage local: no hay indice remoto que agrupar
    cm = gestor()
    cm.__enter__()
    with _BATCH_LOCK:
        actual = _BATCHES.get(clave)
        if actual is None:
            _BATCHES[clave] = (cm, 1)
            return clave
        _BATCHES[clave] = (actual[0], actual[1] + 1)
    # Alguien mas abrio la tanda mientras tanto: nos sumamos y cerramos la
    # nuestra.
    cm.__exit__(None, None, None)
    return clave


def _group_batch_exit(clave: tuple[str, int] | None) -> None:
    with _BATCH_LOCK:
        actual = _BATCHES.get(clave)
        if actual is None:
            return
        cm, n = actual
        if n > 1:
            _BATCHES[clave] = (cm, n - 1)
            return
        _BATCHES.pop(clave, None)
    # Cierra la ultima pista del grupo: aqui es donde se sube el indice.
    cm.__exit__(None, None, None)


# ------------------------------------------------------- diario del indice
class CompactionStalled(RuntimeError):
    """Se compacto y lo que habia no subio: cuenta como un fallo."""


def _compact_if_due(leftover: bool = False) -> bool:
    """Sube el diario del indice si ya toca. True si quedan cambios sin subir.

    Toca segun `should_compact` (cantidad o tiempo). Con `leftover`, lo que dejo
    el proceso anterior toca ya: aun no esta contado, hay que mirar el archivo.
    Levanta `CompactionStalled` si compacto y sigue sin subir algo de lo que
    habia antes (lo anotado durante la subida no cuenta).
    """
    from .storage import get_storage
    storage = get_storage()
    if getattr(storage, "journal_due", None) is None:
        return False  # storage local: no hay indice remoto
    if storage.journal_due(leftover=leftover):
        with _BATCH_LOCK:
            # Las tandas de un adapter retirado no frenan al activo.
            en_tanda = any(k[1] == id(storage) for k in _BATCHES)
        stats = storage.journal_stats()
        tope = stats["compact_after_entries"] * BATCH_BACKLOG_FACTOR
        if not en_tanda or stats["pending"] >= tope:
            marca = storage.journal_mark()
            storage.compact_index_journal()
            quedan = storage.journal_pending_upto(marca)
            if quedan:
                raise CompactionStalled(f"siguen {quedan} cambios sin subir")
    return storage.journal_stats()["pending"] > 0


def _compact_delay(fallos: int) -> float:
    """Segundos hasta la proxima revision: con fallos seguidos (sin red, diario
    bloqueado) se dobla cada vez, hasta COMPACT_BACKOFF_MAX_S."""
    if not fallos:
        return COMPACT_CHECK_S
    return min(COMPACT_CHECK_S * 2 ** min(fallos, 16), COMPACT_BACKOFF_MAX_S)


async def _compact_wait(wake: asyncio.Event, plazo: float) -> None:
    """Hasta la proxima revision: un aviso que la adelante o `plazo`
    segundos."""
    try:
        await asyncio.wait_for(wake.wait(), plazo)
    except asyncio.TimeoutError:
        pass


async def _compactor(wake: asyncio.Event, wait_first: bool) -> None:
    """Revisa el diario hasta que no quede nada sin subir."""
    global _COMPACT_LEFTOVER, _COMPACT_FAILING, _COMPACT_RESET
    if wait_first:
        await _compact_wait(wake, COMPACT_CHECK_S)  # no compite con el arranque
    fallos = 0  # revisiones seguidas sin avanzar
    while True:
        wake.clear()
        if _COMPACT_RESET:
            _COMPACT_RESET, fallos = False, 0
        leftover, _COMPACT_LEFTOVER = _COMPACT_LEFTOVER, False
        try:
            queda = await run_storage(_compact_if_due, leftover)
            fallos = 0
        except Exception as exc:
            fallos += 1
            if fallos == 1:  # una racha se avisa una sola vez
                log.warning("no se pudo compactar el diario del indice: %s",
                            exc)
            _COMPACT_LEFTOVER = _COMPACT_LEFTOVER or leftover
            queda = True
        _COMPACT_FAILING = fallos > 0
        # Un aviso llegado durante la revision pide otra: pudo no verlo.
        if not queda and not wake.is_set():
            return
        if fallos and not _COMPACT_RESET:
            wake.clear()  # solo la red o la cuenta acortan la espera de un fallo
        await _compact_wait(wake, _compact_delay(fallos))


def compact_when_due(*, leftover: bool = False, reset: bool = False) -> None:
    """Avisa de que el diario pudo cambiar. Se llama desde el event loop.

    No sube nada en el acto de la llamada: un unico vigilante compacta cuando
    toca, para que cada descarga suelta no re-suba el indice entero. El cierre
    de un grupo, el de la app y el cambio de cuenta compactan por su cuenta
    (`cloud/base.py`, `main.py`).

    Con una racha de fallos, el aviso solo adelanta la revision si trae
    `reset` (volvio la red) o `leftover` (cambio la cuenta o el
    almacenamiento): ademas la racha vuelve a empezar.
    """
    global _COMPACTOR, _COMPACT_WAKE, _COMPACT_LEFTOVER
    global _COMPACT_FAILING, _COMPACT_RESET
    reset = reset or leftover
    loop = asyncio.get_running_loop()
    if (_COMPACTOR is None or _COMPACTOR.done()
            or _COMPACTOR.get_loop() is not loop):
        _COMPACT_LEFTOVER = leftover
        _COMPACT_FAILING = _COMPACT_RESET = False
        _COMPACT_WAKE = asyncio.Event()
        _COMPACTOR = loop.create_task(_compactor(_COMPACT_WAKE, leftover))
        _BG_TASKS.add(_COMPACTOR)
        _COMPACTOR.add_done_callback(_BG_TASKS.discard)
    else:
        _COMPACT_LEFTOVER = _COMPACT_LEFTOVER or leftover
        _COMPACT_RESET = _COMPACT_RESET or reset
        if reset or not _COMPACT_FAILING:
            _COMPACT_WAKE.set()


async def _download_archive(item: dict, cancel: threading.Event,
                            on_progress=None, on_phase=None) -> tuple[dict, list]:
    """Descarga una pista de Internet Archive por la ruta directa (resolve +
    descarga a la biblioteca). La cola solo orquesta el turno y el estado."""
    from .downloader import download_track
    from .sources import BY_NAME

    track = _to_track(item)
    src = BY_NAME.get(item.get("source") or "")
    if src is None:
        raise ValueError(f"fuente desconocida: {item.get('source')}")
    if not src.available():
        raise ValueError(f"la fuente {item.get('source')} esta desactivada")

    if not track.audio_url and track.extra.get("needs_resolve"):
        if cancel.is_set():
            raise asyncio.CancelledError()
        track = await src.resolve(track, query=item.get("query"))

    if cancel.is_set():
        raise asyncio.CancelledError()
    if not track.audio_url:
        raise ValueError("esta pista no es descargable (solo preview)")

    destino: list = []
    result = await download_track(track, item.get("fmt") or "original",
                                  on_destination=destino.append,
                                  on_progress=on_progress, cancel=cancel,
                                  on_phase=on_phase)
    result = {
        **(result or {}),
        "match": track.extra.get("match"),
        "match_label": track.extra.get("match_label"),
        "real_title": track.extra.get("real_title"),
    }
    return result, destino


async def _worker(item_id: str, cancel: threading.Event | None = None,
                  hecho: asyncio.Event | None = None) -> None:
    """Corre un intento de un item: espera red si hace falta, reserva la fase de
    red y, si hay que transcodificar, tambien la de CPU.

    `cancel` y `hecho` son las senales de ESTE intento (`_schedule` las fija al
    agendarlo). Si el item se reintenta mientras corre, deja de ser el suyo y no
    escribe mas en el."""
    if cancel is None:
        cancel = _CANCELS.setdefault(item_id, threading.Event())
    hecho = hecho or _DONE.get(item_id)
    item = get_item(item_id)
    if (item is None or item.get("status") in FINISHED
            or _reemplazado(item_id, cancel)):
        _abandonar(item_id, cancel, hecho)
        return
    from . import ytdlp_source as ys
    fmt = item.get("fmt") or "original"
    media = item.get("media") or "audio"
    cpu = _semaphore("cpu") if ys.is_transcode(fmt, media) else None

    async with _semaphore("network"):
        # R2: la UI informa el tipo de conexion y las preferencias. Mientras no
        # pueda descargar (Wi-Fi obligatorio, roaming desactivado, sin red), el
        # item sigue en cola con una fase que la UI traduce a «Esperando Wi-Fi».
        # Tampoco arranca a mitad de un cambio de cuenta: se cortaria al subir y
        # gastaria sus reintentos. La UI no traduce esa fase: sigue «En cola».
        limite_cambio = None
        while True:
            # Cancelado o reintentado mientras esperaba el hueco o la red.
            actual = get_item(item_id)
            if (actual is None or actual.get("status") in FINISHED
                    or _reemplazado(item_id, cancel)):
                _abandonar(item_id, cancel, hecho)
                return
            motivo = _network_wait()
            if motivo is None and account_switching():
                if limite_cambio is None:
                    limite_cambio = time.monotonic() + ACCOUNT_SWITCH_WAIT_S
                if time.monotonic() < limite_cambio:
                    motivo = "waiting_account"
            if motivo is None:
                break
            # Solo escribe al cambiar: cada _update reescribe el JSON de la cola.
            if (actual.get("status"), actual.get("phase")) != (QUEUED, motivo):
                _update(item_id, status="queued", phase=motivo)
            await asyncio.sleep(NETWORK_CHECK_S)
        _update(item_id, status="downloading", phase="preparing")

        cb = _progress_cb(item_id, cancel)
        grupo = (item.get("group") or {}).get("id") if isinstance(
            item.get("group"), dict) else None
        tanda = None
        cortado = False
        destino: list = []  # el storage donde quedo el archivo
        try:
            if grupo:
                tanda = await run_storage(_group_batch_enter, grupo)

            if item.get("source") in DIRECT_SOURCES:
                resultado, destino = await _download_archive(
                    item, cancel, _archive_progress_cb(item_id, cancel),
                    _archive_phase_cb(item_id, cancel))
                # Si esto volvió, el archivo ya está publicado (cancelar a
                # mitad de la subida aborta dentro de `download_track` y
                # limpia lo nuevo): cerrar como done y enlazar es la
                # verdad. Cancelar aquí dejaba la canción en la biblioteca
                # con el item «cancelled» y sin enlace.
                campos = {k: resultado[k] for k in _RESULT_FIELDS
                          if isinstance(resultado, dict)
                          and resultado.get(k) is not None}
                _update(item_id, result=resultado, status="done", phase=None,
                        progress=100.0,
                        downloaded_bytes=(resultado or {}).get("bytes"),
                        total_bytes=(resultado or {}).get("bytes"),
                        speed=None, eta=None,
                        save=False, intento=cancel, **campos)
            else:
                async def _download():
                    return await ys.YtDlpSource().download(
                        _to_track(item), fmt, job_id=item_id,
                        query=item.get("query"), media=media,
                        height=item.get("height"), cancel=cancel, on_progress=cb,
                        on_destination=destino.append)

                resultado = (await (_download() if cpu is None else _con_cpu(
                    cpu, _download)))
                _update(item_id, result=resultado, save=False, intento=cancel)
            # La descarga ya esta en la biblioteca: si corresponde a una cancion
            # guardada, se enlaza con UNA escritura del registro.
            key = (resultado or {}).get("key") if isinstance(resultado, dict) else None
            if key:
                try:
                    from .main import link_saved_download
                    await asyncio.to_thread(
                        link_saved_download, item.get("track") or {}, key,
                        destino[-1] if destino else None)
                except Exception as exc:
                    log.warning("no se pudo enlazar la descarga con guardadas: %s", exc)
        except BaseException as e:
            if _es_cancel_local(e, cancel):
                _cerrar_job(item_id, cancel, status="cancelled")
                _update(item_id, status="cancelled", phase=None, save=False,
                        intento=cancel)
            else:
                from .cloud.base import LibraryChanged
                from .cloud.tokens import AccountChanged
                cortado = isinstance(e, (AccountChanged, LibraryChanged))
                # Un apagado (`CancelledError`) no cierra el job: el item queda
                # en curso y el proximo arranque lo reanuda.
                if isinstance(e, Exception):
                    _cerrar_job(item_id, cancel, status="error", error=str(e))
                job = ys.get_job(item_id) or {}
                _update(item_id, status="error",
                        error=job.get("error") or str(e),
                        error_code=job.get("error_code"), save=False,
                        keep_cancelled=True, intento=cancel)
        finally:
            vigente = not _reemplazado(item_id, cancel)
            if vigente:
                # El job es la verdad del estado final y de los campos de
                # resultado.
                if item.get("source") not in DIRECT_SOURCES:
                    _sync_from_job(item_id, ys.get_job(item_id) or {}, save=True,
                                   intento=cancel)
                else:
                    _save()
                _CANCELS.pop(item_id, None)
            _finish_task(hecho)
            if (cortado and vigente and not cancel.is_set()
                    and _REQUEUED.get(item_id, 0) < ACCOUNT_REQUEUES):
                # Cambio la cuenta (o su biblioteca) a media descarga: va de
                # nuevo, con la actual.
                # Salvo que el usuario lo cancelara, lo quitara o lo
                # reintentara mientras: el item ya es del intento nuevo.
                _REQUEUED[item_id] = _REQUEUED.get(item_id, 0) + 1
                try:
                    retry(item_id)
                except (NotFound, AlreadyFinished):
                    _REQUEUED.pop(item_id, None)
            elif (get_item(item_id) or {}).get("status") == "done":
                _REQUEUED.pop(item_id, None)
            try:
                if tanda:
                    await run_storage(_group_batch_exit, tanda)
            finally:
                # Tambien con la cola ocupada: una racha larga no espera al
                # hueco. Y si fallo la subida del grupo, queda quien reintente.
                compact_when_due()


async def _con_cpu(cpu: asyncio.Semaphore, accion) -> dict:
    """Reserva la fase de CPU mientras yt-dlp hace extraccion + postproceso:
    en la misma llamada ocurren ambas cosas, asi que la conversion no se puede
    separar sin rehacer el pipeline de yt-dlp."""
    async with cpu:
        return await accion()


def _es_cancel_local(error: BaseException, cancel: threading.Event) -> bool:
    from .ytdlp_source import _es_cancel
    return cancel.is_set() or _es_cancel(error)


def _cerrar_job(item_id: str, intento: threading.Event, **campos) -> None:
    """Deja en estado final el job que la descarga no llego a cerrar (fallo o
    cancelacion antes de empezar): si no, la fila queda en curso para siempre."""
    from . import ytdlp_source as ys
    if _reemplazado(item_id, intento):
        return
    job = ys.get_job(item_id)
    if job and job.get("status") not in FINISHED:
        ys._finish(item_id, **campos)


def _abandonar(item_id: str, intento: threading.Event,
               hecho: asyncio.Event | None) -> None:
    """Salida de un intento que no llega a descargar."""
    if intento.is_set():
        _cerrar_job(item_id, intento, status="cancelled")
    _finish_task(hecho)


def _finish_task(hecho: asyncio.Event | None) -> None:
    if hecho is not None and not hecho.is_set():
        hecho.set()


#: Plazo de `wait_item`: sin esto, un job atascado en una llamada de red de
#: yt-dlp sin su propio timeout dejaba la conexion HTTP (y el navegador que
#: la espera) colgada para siempre. Mismo valor que el deadline del lado del
#: cliente que ya usan los jobs sueltos via progress-polling.
WAIT_ITEM_TIMEOUT_S = 60.0


async def wait_item(item_id: str, timeout: float | None = None) -> bool:
    """Espera a que el item termine (para `POST /api/download?wait=1`).

    Devuelve `True` si termino dentro del plazo. `False` significa que el job
    SIGUE corriendo (no es un error): el caller debe tratarlo como si nunca
    hubiera pedido `wait=1`, dejando que la UI siga por polling de progreso,
    nunca inventando un resultado o un error.

    `timeout=None` (el default real) lee `WAIT_ITEM_TIMEOUT_S` en el momento
    de la llamada, no al definir la funcion: asi un test puede monkeypatchear
    la constante del modulo sin tener que pasar el valor a mano.
    """
    ev = _DONE.get(item_id)
    if ev is None:
        return True
    if timeout is None:
        timeout = WAIT_ITEM_TIMEOUT_S
    try:
        await asyncio.wait_for(ev.wait(), timeout)
        return True
    except asyncio.TimeoutError:
        return False


# ------------------------------------------------------------------- comandos
class NotFound(LookupError):
    """No existe un item con ese id."""


class AlreadyFinished(RuntimeError):
    """El item ya esta en estado final: no se puede cancelar/reintentar."""


def cancel(item_id: str) -> dict:
    """Cancela un item esperando o corriendo: 404 si no existe, 409 si termino."""
    with _LOCK:
        it = _QUEUE.get(item_id)
        if it is None:
            raise NotFound(item_id)
        if it.get("status") in FINISHED:
            raise AlreadyFinished(item_id)
        it["status"] = "cancelled"
        it["phase"] = None
        it["updated_at"] = time.time()
        copia = dict(it)
        ev = _CANCELS.get(item_id)
    if ev is not None:
        ev.set()
    _save()
    _activity_update()
    return copia


def cancel_group(group_id: str) -> int:
    """Cancela todos los items esperando/corriendo de un grupo. Devuelve cuantos."""
    ids: list[str] = []
    eventos: list[threading.Event] = []
    with _LOCK:
        for it in _QUEUE.values():
            grupo = it.get("group") or {}
            if (isinstance(grupo, dict) and grupo.get("id") == group_id
                    and it.get("status") not in FINISHED):
                it["status"] = "cancelled"
                it["phase"] = None
                it["updated_at"] = time.time()
                ids.append(it["id"])
                ev = _CANCELS.get(it["id"])
                if ev is not None:
                    eventos.append(ev)
    for ev in eventos:
        ev.set()
    if ids:
        _save()
        _activity_update()
    return len(ids)


def retry(item_id: str) -> dict:
    """Vuelve a encolar un item en error/cancelado con un id de job nuevo estado."""
    with _LOCK:
        it = _QUEUE.get(item_id)
        if it is None:
            raise NotFound(item_id)
        if it.get("status") not in FINISHED:
            raise AlreadyFinished(item_id)
        it.update(status=QUEUED, phase=None, progress=0.0,
                  downloaded_bytes=None, total_bytes=None, speed=None,
                  eta=None, error=None, error_code=None, key=None,
                  filename=None, result=None, updated_at=time.time())
        copia = dict(it)
        _CANCELS[item_id] = threading.Event()
        _DONE[item_id] = asyncio.Event()
    _ensure_job(item_id, copia)
    _save()
    _activity_update()
    _schedule(item_id)
    return {"id": item_id, "key": it.get("key_base")}


# -------------------------------------------------------------------- lectura
def _sort(items: list[dict]) -> list[dict]:
    """Grupo mas nuevo primero; dentro de un grupo, por fecha de creacion."""
    def gid(it: dict) -> str:
        grupo = it.get("group") or {}
        return (grupo.get("id") if isinstance(grupo, dict) else None) or it["id"]

    newest: dict[str, float] = {}
    for it in items:
        k = gid(it)
        newest[k] = max(newest.get(k, 0.0), it.get("created_at", 0.0))
    return sorted(items, key=lambda it: (-newest[gid(it)],
                                         -it.get("created_at", 0.0)))


def get_items() -> list[dict]:
    now = time.time()
    with _LOCK:
        items = [dict(it) for it in _QUEUE.values()]
    return _sort([it for it in items
                  if not (it.get("status") in FINISHED
                          and now - it.get("updated_at", now) > FINISHED_TTL_S)])


def list_payload() -> dict:
    items = get_items()
    return {
        "items": items,
        "running": sum(1 for it in items if it.get("status") in ACTIVE),
        "queued": sum(1 for it in items if it.get("status") == QUEUED),
    }


def job_view(item: dict) -> dict:
    """Forma de `job` que consume la ruta de progreso, desde un item persistido."""
    vista: dict[str, Any] = {
        "status": item.get("status") or "unknown",
        "progress": item.get("progress", 0.0),
        "speed": item.get("speed"),
        "eta": item.get("eta"),
        "title": (item.get("track") or {}).get("title"),
        "phase": item.get("phase"),
    }
    for k in _RESULT_FIELDS + ("error", "error_code"):
        if item.get(k) is not None:
            vista[k] = item[k]
    return vista


def reset_for_tests() -> None:
    """Deja el modulo como al arrancar (lo usan los tests de la cola)."""
    global _activity_on, _reported, _COMPACTOR, _COMPACT_WAKE
    _COMPACTOR = _COMPACT_WAKE = None
    # Una tarea de otro event loop rompe a quien espere a las pendientes.
    _BG_TASKS.clear()
    _REQUEUED.clear()
    with _LOCK:
        _QUEUE.clear()
        _CANCELS.clear()
        _DONE.clear()
        _reported = False
        _NETWORK.update(type="unknown", online=True, wifi_only=False,
                        roaming_allowed=True)
        estaba = _activity_on
        _activity_on = False
        _SEMAPHORES and _SEMAPHORES.clear()
    with _BATCH_LOCK:
        _BATCHES.clear()
    if estaba:
        activity.end()
