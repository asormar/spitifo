"""Un solo contexto TLS para los clientes httpx asincronos.

Cada `httpx.AsyncClient` construia su propio `ssl.SSLContext` en el event loop,
y cargar los certificados (~0,5 s en el PC) congelaba el backend entero, audio
incluido. Ahora el contexto es uno solo: nace vacio (instantaneo), los
certificados se cargan UNA vez en un hilo aparte y un hook de peticion espera a
que esten antes de salir a la red. Un contexto sin cargar rechaza cualquier
certificado, asi que un olvido nunca relaja la verificacion.

Se eligen los mismos certificados que httpx 0.28 (`SSL_CERT_FILE`,
`SSL_CERT_DIR` o certifi) con los mismos ajustes que
`ssl.create_default_context`; `test_tls.py` compara los dos. httpcore fija el
ALPN en cada conexion y ningun cliente de la app usa HTTP/2 ni certificado de
cliente, asi que compartirlo no mezcla estado entre ellos.
"""
from __future__ import annotations

import asyncio
import os
import sys
import threading
from concurrent.futures import Future


def _sources() -> tuple[str | None, str | None]:
    """`(cafile, capath)`, con la misma prioridad que httpx."""
    if os.environ.get("SSL_CERT_FILE"):
        return os.environ["SSL_CERT_FILE"], None
    if os.environ.get("SSL_CERT_DIR"):
        return None, os.environ["SSL_CERT_DIR"]
    import certifi
    return certifi.where(), None


def _empty_context():
    """`ssl.create_default_context` sin la parte cara: cargar certificados."""
    import ssl
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)  # exige certificado y host
    if sys.version_info >= (3, 13):
        ctx.verify_flags |= (ssl.VERIFY_X509_PARTIAL_CHAIN
                             | ssl.VERIFY_X509_STRICT)
    keylog = os.environ.get("SSLKEYLOGFILE")
    if keylog and not sys.flags.ignore_environment:
        ctx.keylog_filename = keylog
    return ctx


class _Shared:
    def __init__(self, cafile: str | None, capath: str | None) -> None:
        self.context = _empty_context()
        self._cafile, self._capath = cafile, capath
        self._lock = threading.Lock()
        self._load: Future | None = None

    def start(self) -> Future:
        """Empieza la carga si no hay una en curso o lograda; no bloquea."""
        with self._lock:
            load = self._load
            # Una carga fallida (archivo ausente o a medio escribir) se repite.
            if load is None or (load.done() and load.exception() is not None):
                load = Future()
                load.set_running_or_notify_cancel()  # nadie la puede cancelar
                threading.Thread(target=self._run, args=(load,),
                                 name="tls-context", daemon=True).start()
                self._load = load
            return load

    def _run(self, load: Future) -> None:
        try:
            self.context.load_verify_locations(self._cafile, self._capath)
        except BaseException as exc:  # le llega a quien esta esperando
            load.set_exception(exc)
        else:
            load.set_result(None)

    async def wait(self, request=None) -> None:
        """Hook `request` de httpx: espera los certificados sin frenar el loop."""
        load = self.start()
        if load.done():
            load.result()
        else:
            await asyncio.shield(asyncio.wrap_future(load))


_lock = threading.Lock()
_shared: dict[tuple[str | None, str | None], _Shared] = {}


def _current() -> _Shared:
    key = _sources()
    with _lock:
        shared = _shared.get(key)
        if shared is None:
            shared = _shared[key] = _Shared(*key)
        return shared


def options() -> dict:
    """Argumentos para `httpx.AsyncClient(**tls.options())`.

    Solo asincronos: el hook que espera la carga es una corrutina.
    """
    shared = _current()
    return {"verify": shared.context,
            "event_hooks": {"request": [shared.wait]}}


def preload() -> Future:
    """Deja los certificados cargandose antes de que alguien los pida."""
    return _current().start()
