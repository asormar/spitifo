"""Puente de tokens de Google Drive en Android (ADR 0002, secciones 2, 3 y 7).

En la PC el sign-in es un flujo OAuth por loopback (`cloud/connect.py`) y los
refresh tokens quedan en disco (`tokens.StoredTokenSource`). En Android eso no
existe: no hay navegador propio, ni client secret, ni redirect. El host Kotlin
le pide un access token a Google (Identity Services `AuthorizationClient`, scope
`drive.file`) y lo empuja a este modulo, que lo sirve con `StaticTokenSource`.

`connected` no es el token —vive solo en memoria y lo reempuja Kotlin en cada
arranque— sino la marca persistida de `settings.py`: sin ella, reiniciar la app
pareceria una desconexion.

Las funciones de nivel de modulo (`set_token`, `connect_failed`,
`is_google_connected`) son lo que Kotlin llama por Chaquopy. Modulo neutral: no
importa starlette ni uvicorn.
"""
from __future__ import annotations

import logging
import os
import threading
import time
from contextlib import nullcontext
from typing import Callable, ContextManager

from .settings import google_connected, set_google_connected
from .tokens import StaticTokenSource

log = logging.getLogger(__name__)

#: Variable que `Backend.setUp` deja puesta antes de importar el backend.
PLATFORM_ENV = "SPITIFO_PLATFORM"

#: Proveedores que Android sabe conectar: el host solo pide el scope de Drive.
PROVIDERS = ("google",)


def is_android() -> bool:
    """True si este proceso corre dentro de la app Android.

    Se lee en cada llamada y no al importar: los tests (y el backend de la PC)
    cambian la variable en caliente.
    """
    return os.getenv(PLATFORM_ENV, "").strip().lower() == "android"


#: En un arranque en frio la pagina puede pedir la biblioteca antes de que
#: Kotlin empuje el token del refresco silencioso (medido en un Pixel 9 Pro:
#: request a los 0.8 s, token a los 1.06 s). Una request que todavia no
#: encuentra token espera hasta este plazo en vez de contestar 503. Solo
#: mientras Google esta marcado como conectado: si no, no hay token en camino.
STARTUP_TOKEN_WAIT_S = 5.0

#: Cuanto espera una request que recibio un 401 a que Kotlin traiga un token
#: nuevo (borrar el viejo de la cache de Google y volver a autorizar tarda del
#: orden de 0.1 a 1 s) antes de dar la sesion por caducada.
REFRESH_WAIT_S = 8.0

#: El shell Kotlin (`DriveAuth`) que atiende los refrescos pedidos tras un 401.
#: Lo registra `attach_refresher`; sin uno (los tests, la PC) no se pide nada.
_refresher = None
_refresher_lock = threading.Lock()


def attach_refresher(refresher) -> None:
    """Kotlin se registra para atender `requestRefresh(rejected_token)`."""
    global _refresher
    with _refresher_lock:
        _refresher = refresher


def detach_refresher(refresher) -> None:
    """La Activity se va: solo se suelta si sigue siendo la registrada."""
    global _refresher
    with _refresher_lock:
        # `==` y no `is`: Chaquopy puede envolver el mismo objeto Java dos veces.
        if _refresher == refresher:
            _refresher = None


def _request_refresh(rejected: str | None) -> bool:
    """Le pide a Kotlin un refresco silencioso tras un 401. False = nadie lo
    atiende (o no hace falta esperar): la request no espera token nuevo."""
    with _refresher_lock:
        refresher = _refresher
    if refresher is None:
        return False
    return bool(refresher.requestRefresh(rejected))


#: Un unico `StaticTokenSource` por proceso: el mismo objeto que llena Kotlin y
#: que usan todos los adapters, aunque `reset_storage()` los rearme.
_tokens: StaticTokenSource | None = None
_tokens_lock = threading.Lock()


def android_tokens() -> StaticTokenSource:
    """El origen de tokens del proceso en Android (se crea la primera vez)."""
    global _tokens
    with _tokens_lock:
        if _tokens is None:
            _tokens = StaticTokenSource(
                first_token_wait_s=STARTUP_TOKEN_WAIT_S,
                expect_first_token=google_connected,
                refresh_wait_s=REFRESH_WAIT_S,
                request_refresh=_request_refresh)
        return _tokens


#: Flujo pendiente del proceso. Lo registra `AndroidConnectFlow.__init__`, que
#: es quien tiene el callback de `main.py`; las funciones de abajo lo buscan.
_flow: AndroidConnectFlow | None = None
_flow_lock = threading.Lock()


def _current_flow() -> AndroidConnectFlow | None:
    with _flow_lock:
        return _flow


class AndroidConnectFlow:
    """`ConnectFlow` sin navegador: espera a que Kotlin empuje el token.

    Expone la misma superficie que usa `main.py` (`status`, `start`, `cancel`,
    `is_connected`, `disconnect`). `start()` deja el flujo en `pending` y
    devuelve None (no hay URL que abrir); el cierre lo disparan `set_token()` o
    `connect_failed()`.
    """

    def __init__(
            self, on_connected: Callable[[str], None] | None = None,
            switching: Callable[[], ContextManager] = nullcontext) -> None:
        global _flow
        self._on_connected = on_connected
        #: Envuelve el cambio de cuenta: al entrar, el token en memoria todavia
        #: es el anterior.
        self._switching = switching
        self._lock = threading.Lock()
        self._state = "idle"
        self._provider: str | None = None
        self._error: str | None = None
        # Un flujo por proceso, igual que `main._connect_flow`.
        with _flow_lock:
            _flow = self

    def start(self, provider_id: str) -> None:
        """Deja el flujo pendiente. Devuelve None: en Android nada se abre."""
        with self._lock:
            self._state = "pending"
            self._provider = provider_id
            self._error = None
        return None

    def status(self) -> dict:
        """`{state, provider, error}`: lo que la UI necesita para pintarse."""
        with self._lock:
            return {"state": self._state, "provider": self._provider,
                    "error": self._error}

    def cancel(self) -> None:
        """Cancela el flujo en curso. Si no hay ninguno, no hace nada."""
        with self._lock:
            if self._state != "pending":
                return
            self._state = "cancelled"
            self._error = None

    def is_connected(self, provider_id: str) -> bool:
        """En Android "conectado" es la marca persistida, no el token."""
        return provider_id in PROVIDERS and google_connected()

    def disconnect(self, provider_id: str) -> None:
        """Tira el token de memoria y olvida la marca (no toca el ajuste activo)."""
        if provider_id not in PROVIDERS:
            raise ValueError(f"proveedor desconocido: {provider_id!r}")
        tokens = android_tokens()
        # Un refresco posterior no puede servir a los adapters ya retirados.
        tokens.new_epoch()
        tokens.invalidate()
        set_google_connected(False)

    # ------------------------------------------------- lo que reporta Kotlin
    def _token_received(self, store: Callable[[], None],
                        interactive: bool = False) -> None:
        """Token nuevo, que `store` guarda: si habia un connect pendiente, queda
        conectado. El de un consentimiento puede ser de otra cuenta aunque ya
        no haya connect pendiente: tambien entra como un cambio de cuenta y
        queda conectado."""
        if self.status()["state"] != "pending" and not interactive:
            store()
            return
        with self._switching():
            store()
            with self._lock:
                if self._state != "pending" and not interactive:
                    return
                provider = self._provider or "google"
            if self._on_connected is not None:
                try:
                    self._on_connected(provider)
                except Exception:
                    # El flujo ya esta conectado: un fallo de la UI no lo tumba.
                    log.exception("on_connected fallo")
        with self._lock:
            if self._state == "pending" or interactive:
                self._state = "connected"
                self._provider = provider
                self._error = None

    def _failed(self, message: str, cancelled: bool) -> None:
        with self._lock:
            if self._state != "pending":
                return
            self._state = "cancelled" if cancelled else "error"
            self._error = None if cancelled else message


def set_token(token: str, expires_at: float, interactive: bool = False,
              only_if_connected: bool = False) -> None:
    """Kotlin empuja un access token: se guarda y Google queda como conectado.

    `expires_at` es epoch en segundos. `interactive` distingue el token que sale
    del consentimiento (cambio de cuenta) del que llega por un refresco
    silencioso.

    `only_if_connected` lo pasa Kotlin con los refrescos silenciosos: el boton
    de desconectar no avisa a Kotlin, asi que una renovacion que ya estaba en
    vuelo puede llegar despues. Si la marca ya no esta, el token se tira: ni se
    guarda ni vuelve a dejar Google como conectado.
    """
    if only_if_connected and not interactive and not google_connected():
        log.info("token silencioso ignorado: Google ya no esta conectado")
        return

    def store() -> None:
        android_tokens().set(token, float(expires_at))
        set_google_connected(True)

    log.info("token de Google (%s), vence en %.0f s",
             "interactivo" if interactive else "silencioso",
             float(expires_at) - time.time())
    flow = _current_flow()
    if flow is None:
        store()
    else:
        flow._token_received(store, interactive)


def connect_failed(message: str, cancelled: bool = False) -> None:
    """Kotlin informa que el sign-in no salio (o que el usuario lo cancelo).

    Tambien se llama cuando falla el refresco silencioso del arranque: no
    viene ningun token, asi que las requests que esperan fallan ya.
    """
    android_tokens().stop_waiting()
    flow = _current_flow()
    if flow is not None:
        flow._failed(message, cancelled)


def is_google_connected() -> bool:
    """Marca persistida de Google conectado (Kotlin la consulta al arrancar)."""
    return google_connected()
