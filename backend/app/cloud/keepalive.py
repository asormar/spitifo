"""Cliente HTTP que no suelta la conexion de lectura a los 5 s sin uso.

httpx la cierra a los 5 s: el primer toque tras una pausa paga TCP y TLS de
nuevo. Pero una conexion guardada puede estar muerta sin que se note (cambio de
Wi-Fi a datos, equipo suspendido, un router que la olvido), y por eso:

- Solo las LECTURAS (GET y HEAD) la conservan. Se pueden repetir sin efecto: si
  una conexion reusada falla, o calla `REUSED_TIMEOUT_S`, se repite UNA vez en
  un grupo de conexiones nuevo.
- Las escrituras (subir, mover, borrar, renovar el token) van como siempre, con
  los 5 s y sin repetir nada: tras un corte no se sabe si ya se aplicaron.

Modulo neutral: no importa starlette ni uvicorn.
"""
from __future__ import annotations

import threading

import httpx

#: Cuanto se guarda sin uso una conexion de lectura.
READ_KEEPALIVE_S = 300.0
#: Espera de la respuesta en una conexion reusada antes de darla por muerta.
REUSED_TIMEOUT_S = 5.0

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

    def send(self, request: httpx.Request, **kwargs) -> httpx.Response:
        if request.method not in ("GET", "HEAD"):
            return super().send(request, **kwargs)
        reads = self._reads
        original = request.extensions
        timeouts = dict(original.get("timeout") or {})
        # httpcore lee este mismo diccionario antes de cada fase.
        live = dict(original)
        reused = True

        def trace(event: str, _info: dict) -> None:
            nonlocal reused
            if event == "connection.connect_tcp.started":
                reused = False
            elif reused and event.endswith(".receive_response_headers.started"):
                read = timeouts.get("read")
                live["timeout"] = {**timeouts, "read": min(
                    REUSED_TIMEOUT_S,
                    REUSED_TIMEOUT_S if read is None else read)}
            elif event.endswith(".receive_response_body.started"):
                live["timeout"] = timeouts

        live["trace"] = trace
        request.extensions = live
        try:
            return reads.send(request, **kwargs)
        except _DEAD:
            if not reused:
                raise
            request.extensions = original
            return self._replace_reads(reads).send(request, **kwargs)

    def _replace_reads(self, stale: httpx.Client) -> httpx.Client:
        """Grupo nuevo: las otras conexiones guardadas murieron igual que esta.

        El viejo no se cierra (otro hilo puede estar leyendo de el); se libera
        solo cuando terminan.
        """
        with self._swap_lock:
            if self._reads is stale:
                self._reads = httpx.Client(**self._read_options)
            return self._reads

    def close(self) -> None:
        self._reads.close()
        super().close()
