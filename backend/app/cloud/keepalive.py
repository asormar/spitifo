"""Cliente HTTP que no suelta la conexion de lectura a los 5 s sin uso.

httpx la cierra a los 5 s: el primer toque tras una pausa paga TCP y TLS de
nuevo. Pero una conexion guardada puede estar muerta sin que se note (cambio de
Wi-Fi a datos, equipo suspendido, un router que la olvido). Por eso la primera
lectura tras una pausa sale a la vez por dos sitios:

- por la conexion guardada, que si vive contesta antes;
- por una nueva, que es exactamente lo que se haria hoy.

La guardada solo gana con una respuesta buena. En cualquier otro caso (muerta,
cerrada por el servidor, 429) manda la nueva, con su resultado y a su hora. Si
la guardada contesta antes de que la nueva termine de conectar, la nueva no
llega a pedir nada: ni una peticion de mas a Drive.

Lo demas va como siempre, sin hilos: las lecturas seguidas (la conexion
contesto hace menos de `WARM_S`), y las escrituras, que ni se repiten ni
guardan la conexion, porque tras un corte no se sabe si ya se aplicaron. Solo
las lecturas (GET y HEAD) se pueden pedir dos veces sin efecto.

"Hace menos de `WARM_S`" se cuenta por cuantas lecturas hay ya en marcha: las
conexiones de mas solo las usan las lecturas a la vez, y pueden llevar minutos
paradas mientras las seguidas mantienen viva la primera.

Modulo neutral: no importa starlette ni uvicorn.
"""
from __future__ import annotations

import queue
import threading
import time

import httpx

#: Cuanto se guarda sin uso una conexion de lectura.
READ_KEEPALIVE_S = 300.0
#: Con una respuesta mas reciente, la conexion se usa sin mas: es la ventana en
#: la que httpx ya la reusaba.
WARM_S = 5.0

#: Los fallos de una conexion que ya no sirve.
_DEAD = (httpx.ReadTimeout, httpx.ReadError, httpx.WriteError,
         httpx.RemoteProtocolError)


class KeepAliveClient(httpx.Client):
    def __init__(self, **kwargs) -> None:
        # Un solo contexto TLS para todos los grupos: armarlo cuesta.
        kwargs.setdefault("verify", httpx.create_ssl_context())
        super().__init__(**kwargs)
        self._read_options = {**kwargs, "limits": httpx.Limits(
            max_connections=100, max_keepalive_connections=20,
            keepalive_expiry=READ_KEEPALIVE_S)}
        self._reads = self._new_pool()
        #: El grupo nuevo de las lecturas que estan volviendo de una pausa.
        self._fresh: httpx.Client | None = None
        #: Las lecturas en marcha, con las descargas sin cerrar.
        self._busy: list[None] = []
        #: Por cuantas habia ya en marcha, cuando contesto `_reads` por ultima
        #: vez: `(monotonic, time)`.
        self._answered: dict[int, tuple[float, float]] = {}
        self._lock = threading.Lock()

    def _new_pool(self) -> httpx.Client:
        return httpx.Client(**self._read_options)

    def send(self, request: httpx.Request, **kwargs) -> httpx.Response:
        if request.method not in ("GET", "HEAD"):
            return super().send(request, **kwargs)
        stream = kwargs.get("stream", False)
        pool, level, idle = self._take()
        held = False
        try:
            if idle > WARM_S:
                response = self._resume(pool, level, request, kwargs)
            else:
                try:
                    response = pool.send(request, **kwargs)
                except _DEAD:
                    self._drop(pool)
                    raise
                self._mark(pool, level)
            if stream:      # la conexion sigue ocupada hasta que se cierre
                response.stream = _Held(response.stream, self._busy.pop)
                held = True
            return response
        finally:
            if not held:
                self._busy.pop()

    def _take(self) -> tuple[httpx.Client, int, float]:
        """El grupo, las lecturas ya en marcha y cuanto lleva sin contestar una
        lectura con esas por delante. Apunta la de ahora."""
        with self._lock:
            level = len(self._busy)
            self._busy.append(None)
            if self._answered and min(
                    map(_since, self._answered.values())) > READ_KEEPALIVE_S:
                self._reads, self._answered = self._new_pool(), {}
            mark = self._answered.get(level)
            # Sin haberla habido puede tocarle cualquiera de las guardadas:
            # cuenta la que mas lleva.
            idle = _since(mark) if mark else max(
                map(_since, self._answered.values()), default=0.0)
            return self._reads, level, idle

    def _mark(self, pool: httpx.Client, level: int) -> None:
        with self._lock:
            if pool is self._reads:
                self._answered[level] = time.monotonic(), time.time()

    def _drop(self, pool: httpx.Client) -> None:
        """Una conexion fallo: las otras guardadas son sospechosas.

        Ningun grupo retirado se cierra (otro hilo puede estar leyendo de el);
        se libera solo cuando terminan.
        """
        with self._lock:
            if pool is self._reads:
                self._reads, self._answered = self._new_pool(), {}

    def _resume(self, kept: httpx.Client, level: int, request: httpx.Request,
                kwargs: dict) -> httpx.Response:
        stream = kwargs.pop("stream", False)
        with self._lock:
            if self._fresh is None:
                self._fresh = self._new_pool()
            fresh = self._fresh
        race = _Race(request, kwargs)
        race.start(kept, only_reuse=True)
        race.start(fresh)
        pool, response, error = race.next()
        if pool is kept and (response is None or response.status_code >= 400):
            if response is not None:
                response.close()
            pool, response, error = race.next()     # lo que habria pasado hoy
        race.close()
        with self._lock:
            if self._fresh is fresh:
                self._fresh = None
            if pool is fresh and response is not None and self._reads is kept:
                self._reads = fresh
        if response is None:
            raise error
        self._mark(pool, level)
        if not stream:
            try:
                response.read()
            except BaseException:
                response.close()
                raise
        return response

    def close(self) -> None:
        self._reads.close()
        super().close()


def _since(mark: tuple[float, float]) -> float:
    # El reloj monotono no cuenta el tiempo suspendido en Linux ni en Android;
    # el de pared si.
    return max(time.monotonic() - mark[0], time.time() - mark[1])


class _Held(httpx.SyncByteStream):
    """El cuerpo de una descarga, que avisa al cerrarse."""

    def __init__(self, stream, done) -> None:
        self._stream, self._done = stream, done

    def __iter__(self):
        return iter(self._stream)

    def close(self) -> None:
        try:
            self._stream.close()
        finally:
            self._done()


class _Late(Exception):
    """Este intento ya no hace falta: se corta antes de gastar red."""


class _Race:
    """Una lectura por dos grupos a la vez, cada uno en su hilo."""

    def __init__(self, request: httpx.Request, options: dict) -> None:
        self._request, self._options = request, options
        self._results: queue.SimpleQueue = queue.SimpleQueue()
        self._lock = threading.Lock()
        self._over = False

    def start(self, pool: httpx.Client, only_reuse: bool = False) -> None:
        threading.Thread(target=self._attempt, args=(pool, only_reuse),
                         name="drive-read", daemon=True).start()

    def _attempt(self, pool: httpx.Client, only_reuse: bool) -> None:
        def trace(event: str, _info: dict) -> None:
            # La guardada solo vale si ya estaba abierta, y nadie pide nada
            # cuando el otro intento ya contesto.
            if (only_reuse and event == "connection.connect_tcp.started") or (
                    self._over
                    and event.endswith(".send_request_headers.started")):
                raise _Late

        try:
            request = httpx.Request(
                self._request.method, self._request.url,
                headers=self._request.headers,
                extensions={**self._request.extensions, "trace": trace})
            response, error = pool.send(request, stream=True,
                                        **self._options), None
        except BaseException as exc:
            response, error = None, exc
        with self._lock:
            if not self._over:
                self._over = response is not None and response.status_code < 400
                self._results.put((pool, response, error))
                return
        if response is not None:
            response.close()

    def next(self):
        """`(grupo, respuesta, error)` del siguiente intento que termine."""
        return self._results.get()

    def close(self) -> None:
        """Se cierra sin leer lo que ya este en la cola y lo que llegue."""
        with self._lock:
            self._over = True
            while not self._results.empty():
                response = self._results.get()[1]
                if response is not None:
                    response.close()
