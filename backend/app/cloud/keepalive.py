"""Cliente HTTP que no suelta la conexion de lectura a los 5 s sin uso.

httpx la cierra a los 5 s: el primer toque tras una pausa paga TCP y TLS de
nuevo. Pero una conexion guardada puede estar muerta sin que se note (cambio de
Wi-Fi a datos, equipo suspendido, un router que la olvido), y por eso:

- Solo las LECTURAS (GET y HEAD) la conservan. Se pueden repetir sin efecto: si
  una conexion reusada falla, o calla bastante mas de lo que viene tardando
  Drive, se pide UNA vez mas por una conexion nueva. La primera no se corta:
  gana la que conteste antes, asi que una red lenta pero viva no pierde nada.
- Las escrituras (subir, mover, borrar, renovar el token) van como siempre, con
  los 5 s y sin repetir nada: tras un corte no se sabe si ya se aplicaron.

Modulo neutral: no importa starlette ni uvicorn.
"""
from __future__ import annotations

import queue
import statistics
import threading
import time
from collections import deque

import httpx

#: Cuanto se guarda sin uso una conexion de lectura.
READ_KEEPALIVE_S = 300.0
#: Espera de la respuesta en una conexion reusada antes de pedirla tambien por
#: una nueva: `PATIENCE` veces la mediana de las ultimas `RECENT`, entre estos
#: topes. El suelo deja pasar un paquete reenviado.
PATIENCE = 3.0
MIN_WAIT_S = 1.2
MAX_WAIT_S = 5.0
RECENT = 20

#: Los fallos de una conexion que ya no servia. No `ConnectError`: sin red se
#: falla al primer intento.
_DEAD = (httpx.ReadTimeout, httpx.ReadError, httpx.WriteError,
         httpx.RemoteProtocolError)


class KeepAliveClient(httpx.Client):
    def __init__(self, **kwargs) -> None:
        # Un solo contexto TLS para los dos grupos: armarlo cuesta.
        kwargs.setdefault("verify", httpx.create_ssl_context())
        super().__init__(**kwargs)
        self._read_options = {**kwargs, "limits": httpx.Limits(
            max_connections=100, max_keepalive_connections=20,
            keepalive_expiry=READ_KEEPALIVE_S)}
        self._reads = httpx.Client(**self._read_options)
        self._swap_lock = threading.Lock()
        # Cuanto tardo en llegar cada una de las ultimas respuestas.
        self._waits: deque[float] = deque(maxlen=RECENT)

    def _patience(self) -> float:
        waits = tuple(self._waits)
        if not waits:
            return MAX_WAIT_S
        return min(MAX_WAIT_S,
                   max(MIN_WAIT_S, PATIENCE * statistics.median(waits)))

    def send(self, request: httpx.Request, **kwargs) -> httpx.Response:
        if request.method not in ("GET", "HEAD"):
            return super().send(request, **kwargs)
        stream = kwargs.pop("stream", False)
        race = _Race(request, kwargs, self._waits)
        old, new = self._reads, None
        started = time.monotonic()
        race.start(old)
        first = race.next(self._patience())
        if first is None and not race.reused:
            first = race.next()     # nueva: se espera lo normal
        if first is None or (race.reused and isinstance(first[2], _DEAD)):
            new = httpx.Client(**self._read_options)
            race.start(new)
            outcome = race.next()
            if first is None and outcome[1] is None:
                # Fallo una: la otra aun puede llegar. A la vieja no se la
                # espera mas de `MAX_WAIT_S` desde el principio.
                left = None if outcome[0] is old else max(
                    0.0, started + MAX_WAIT_S - time.monotonic())
                other = race.next(left)
                if other is not None and other[1] is not None:
                    outcome = other
        else:
            outcome = first
        race.close()
        pool, response, error = outcome
        if response is None:
            raise error
        if pool is new:
            self._adopt(old, new)
        if not stream:
            try:
                response.read()
            except BaseException:
                response.close()
                raise
        return response

    def _adopt(self, stale: httpx.Client, fresh: httpx.Client) -> None:
        """La conexion nueva contesto antes: las guardadas son sospechosas.

        El grupo viejo no se cierra (otro hilo puede estar leyendo de el); se
        libera solo cuando terminan.
        """
        with self._swap_lock:
            if self._reads is stale:
                self._reads = fresh

    def close(self) -> None:
        self._reads.close()
        super().close()


class _Race:
    """Los intentos de una lectura, cada uno en su hilo: vale el primero."""

    def __init__(self, request: httpx.Request, options: dict,
                 waits: deque[float]) -> None:
        self._request, self._options, self._waits = request, options, waits
        self._results: queue.SimpleQueue = queue.SimpleQueue()
        self._lock = threading.Lock()
        self._over = False
        #: Falso si el primer intento tuvo que abrir conexion.
        self.reused = True
        self._started = 0

    def start(self, pool: httpx.Client) -> None:
        self._started += 1
        threading.Thread(target=self._attempt, args=(pool, self._started == 1),
                         name="drive-read", daemon=True).start()

    def _attempt(self, pool: httpx.Client, first: bool) -> None:
        asked = 0.0

        def trace(event: str, _info: dict) -> None:
            nonlocal asked
            if event == "connection.connect_tcp.started" and first:
                self.reused = False
            elif event.endswith(".receive_response_headers.started"):
                asked = time.perf_counter()
            elif event.endswith(".receive_response_headers.complete"):
                self._waits.append(time.perf_counter() - asked)

        try:
            request = httpx.Request(
                self._request.method, self._request.url,
                headers=self._request.headers,
                extensions={**self._request.extensions, "trace": trace})
            response = pool.send(request, stream=True, **self._options)
        except BaseException as exc:
            self._results.put((pool, None, exc))
            return
        with self._lock:
            if not self._over:
                self._over = True
                self._results.put((pool, response, None))
                return
        response.close()

    def next(self, timeout: float | None = None):
        """`(grupo, respuesta, error)` del que termine, o None si no hay."""
        try:
            return self._results.get(timeout=timeout)
        except queue.Empty:
            return None

    def close(self) -> None:
        """Lo que llegue de aqui en adelante se cierra sin leer."""
        with self._lock:
            self._over = True
