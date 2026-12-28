"""Guardado de tokens OAuth, protegidos por el SO (ADR 0002, seccion 3).

Un archivo por proveedor dentro del directorio de datos del usuario. En Windows
los bytes van cifrados con DPAPI en el ambito del usuario actual; en el resto,
un `PlainProtector` de identidad. En Android, Kotlin pasara el token ya cifrado
por el Android Keystore en un paso posterior: hasta entonces aca no hay
proteccion real del SO (por eso `PlainProtector` es explicito, no un olvido).

Modulo neutral: no importa starlette ni uvicorn.
"""
from __future__ import annotations

import ctypes
import json
import logging
import os
import re
import secrets
import sys
import tempfile
import threading
import time
from collections import deque
from pathlib import Path
from typing import TYPE_CHECKING, Callable, Protocol

from .oauth import InvalidGrant, Provider, TokenSet, refresh

if TYPE_CHECKING:
    import httpx

log = logging.getLogger(__name__)

#: Cuanto antes de vencer se dispara el refresh de FONDO (sin bloquear al
#: llamador: el token todavia es valido). `TokenSet.expired` ya da un margen
#: de 60 s para el camino sincronico de respaldo; este es mas generoso para
#: que, en el uso normal, `access_token()` casi nunca tenga que esperar un
#: refresh en el camino caliente (P-drive-io-9).
PROACTIVE_REFRESH_MARGIN = 300.0


class Protector(Protocol):
    """Transforma los bytes guardados en disco. Ida y vuelta."""

    def protect(self, data: bytes) -> bytes: ...

    def unprotect(self, data: bytes) -> bytes: ...


class PlainProtector:
    """Identidad: no protege nada.

    Solo se usa donde el SO todavia no ofrece nada. En Android, el ciphertext
    con la clave del Keystore llega desde Kotlin mas adelante, no desde aca.
    """

    def protect(self, data: bytes) -> bytes:
        return data

    def unprotect(self, data: bytes) -> bytes:
        return data


class _DataBlob(ctypes.Structure):
    _fields_ = [
        ("cbData", ctypes.c_uint32),
        ("pbData", ctypes.POINTER(ctypes.c_char)),
    ]


#: Sin UI: DPAPI no puede mostrar un dialogo desde un proceso de fondo.
_UI_FORBIDDEN = 0x1
_API: dict = {}


def _api():
    """Carga crypt32/kernel32 una vez y fija las firmas (necesario en 64 bits)."""
    if not _API:
        crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        pb = ctypes.POINTER(_DataBlob)
        crypt32.CryptProtectData.argtypes = [
            pb, ctypes.c_wchar_p, pb, ctypes.c_void_p, ctypes.c_void_p,
            ctypes.c_uint32, pb]
        crypt32.CryptProtectData.restype = ctypes.c_int
        crypt32.CryptUnprotectData.argtypes = [
            pb, ctypes.c_void_p, pb, ctypes.c_void_p, ctypes.c_void_p,
            ctypes.c_uint32, pb]
        crypt32.CryptUnprotectData.restype = ctypes.c_int
        kernel32.LocalFree.argtypes = [ctypes.c_void_p]
        kernel32.LocalFree.restype = ctypes.c_void_p
        _API["crypt32"] = crypt32
        _API["kernel32"] = kernel32
    return _API["crypt32"], _API["kernel32"]


def _in_blob(data: bytes):
    """DATA_BLOB de entrada. El buffer se devuelve para mantenerlo vivo."""
    buf = ctypes.create_string_buffer(bytes(data), max(1, len(data)))
    blob = _DataBlob(len(data), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char)))
    return blob, buf


class DpapiProtector:
    """Cifrado con DPAPI en el ambito del usuario actual (solo Windows)."""

    def protect(self, data: bytes) -> bytes:
        crypt32, _ = _api()
        blob_in, _buf = _in_blob(data)
        blob_out = _DataBlob()
        ok = crypt32.CryptProtectData(
            ctypes.byref(blob_in), None, None, None, None, _UI_FORBIDDEN,
            ctypes.byref(blob_out))
        if not ok:
            raise OSError(ctypes.get_last_error(), "CryptProtectData fallo")
        try:
            return ctypes.string_at(blob_out.pbData, blob_out.cbData)
        finally:
            _api()[1].LocalFree(ctypes.cast(blob_out.pbData, ctypes.c_void_p))

    def unprotect(self, data: bytes) -> bytes:
        crypt32, kernel32 = _api()
        blob_in, _buf = _in_blob(data)
        blob_out = _DataBlob()
        ok = crypt32.CryptUnprotectData(
            ctypes.byref(blob_in), None, None, None, None, _UI_FORBIDDEN,
            ctypes.byref(blob_out))
        if not ok:
            raise OSError(ctypes.get_last_error(), "CryptUnprotectData fallo")
        try:
            return ctypes.string_at(blob_out.pbData, blob_out.cbData)
        finally:
            kernel32.LocalFree(ctypes.cast(blob_out.pbData, ctypes.c_void_p))


def default_protector() -> Protector:
    """DPAPI donde existe; identidad en el resto hasta que el SO lo resuelva."""
    if sys.platform == "win32":
        return DpapiProtector()
    return PlainProtector()


def default_data_dir() -> Path:
    """Directorio de datos del usuario, segun el SO.

    Es la raiz de todo lo que la app guarda fuera de la biblioteca: los tokens
    y el `device_id` del conector de nube.
    """
    override = os.getenv("SPITIFO_DATA_DIR")
    if override:
        return Path(override)
    if sys.platform == "win32":
        local = os.getenv("LOCALAPPDATA")
        if local:
            return Path(local) / "Spitifo"
    return Path.home() / ".local" / "share" / "spitifo"


def default_token_dir() -> Path:
    """Directorio de tokens del usuario, segun el SO."""
    return default_data_dir() / "tokens"


#: El nombre del proveedor termina en un nombre de archivo: tiene que ser seguro.
_SAFE_NAME = re.compile(r"^[A-Za-z0-9._-]+$")


class TokenStore:
    """Un archivo por proveedor, escrito de forma atomica."""

    def __init__(self, directory: Path, protector: Protector | None = None) -> None:
        self.directory = Path(directory)
        self.protector = protector or default_protector()

    def _path(self, provider_name: str) -> Path:
        if not _SAFE_NAME.match(provider_name) or provider_name in (".", ".."):
            raise ValueError(f"nombre de proveedor invalido: {provider_name!r}")
        return self.directory / f"{provider_name}.bin"

    def load(self, provider_name: str) -> TokenSet | None:
        """Tokens guardados, o None si no hay o no se pueden descifrar."""
        # El nombre invalido es error de programacion: no se silencia.
        path = self._path(provider_name)
        try:
            raw = path.read_bytes()
            data = json.loads(self.protector.unprotect(raw).decode("utf-8"))
            return TokenSet.from_dict(data)
        except Exception:
            # No existe, esta corrupto, o DPAPI no lo puede descifrar (otra
            # cuenta de Windows): se trata como "sin token" y la UI reconecta.
            return None

    def save(self, provider_name: str, tokens: TokenSet) -> None:
        """Escribe atomico: temporal en el mismo dir + `os.replace`."""
        path = self._path(provider_name)
        self.directory.mkdir(parents=True, exist_ok=True)
        raw = self.protector.protect(
            json.dumps(tokens.to_dict()).encode("utf-8"))
        fd, tmp = tempfile.mkstemp(dir=self.directory, prefix=".tokens-",
                                   suffix=".tmp")
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(raw)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise

    def delete(self, provider_name: str) -> None:
        try:
            self._path(provider_name).unlink()
        except FileNotFoundError:
            pass


# --------------------------------------------------------------- token sources
class ReconnectRequired(RuntimeError):
    """El token no sirve y no se puede renovar solo: la UI ofrece reconectar.

    Es el caso `401`/`invalid_grant` de la ADR 0002, seccion 8. El adapter de
    nube lo deja subir tal cual: la capa de UI lo traduce a
    "Reconnect <proveedor>".
    """


class AccountChanged(RuntimeError):
    """El adapter es de una cuenta que se dejo: no escribe mas en ella ni usa
    el token de otra. Lo que quedo a medias se reintenta con el adapter
    nuevo."""


#: Epoca de la cuenta del proceso. Sube SOLO al desconectar y al iniciar sesion:
#: pasar a la biblioteca local, o volver sin sign-in, no la toca.
_account_epoch = 0
_account_epoch_lock = threading.Lock()


def account_epoch() -> int:
    """La epoca de ahora: un adapter guarda la de cuando se armo."""
    return _account_epoch


def new_account_epoch() -> None:
    """Se deja la cuenta o entra otra: lo armado antes queda de la anterior."""
    global _account_epoch
    with _account_epoch_lock:
        _account_epoch += 1
    _new_account_mark()


#: La epoca es del proceso; la marca queda en disco, para saber tras un
#: reinicio si se cambio de cuenta desde que se anoto algo.
_MARK_FILE = "account_mark"
_mark_lock = threading.Lock()
#: Marca del proceso cuando el disco no deja guardarla.
_unsaved_mark = ""


def _write_mark(path: Path, mark: str) -> bool:
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(mark)
            f.flush()
            os.fsync(f.fileno())    # las escuchas pendientes cuelgan de ella
        os.replace(tmp, path)
    except OSError as exc:
        log.warning("no se pudo guardar la marca de la sesion: %s", exc)
        return False
    return True


def account_mark() -> str:
    """Id del inicio de sesion actual: igual hasta el proximo cambio de cuenta
    (`new_account_epoch`), tambien entre arranques."""
    global _unsaved_mark
    path = default_data_dir() / _MARK_FILE
    with _mark_lock:
        try:
            mark = path.read_text("utf-8").strip()
        except OSError:
            mark = ""
        if mark:
            return mark
        mark = _unsaved_mark or secrets.token_hex(8)
        _unsaved_mark = "" if _write_mark(path, mark) else mark
        return mark


def _new_account_mark() -> None:
    global _unsaved_mark
    path = default_data_dir() / _MARK_FILE
    with _mark_lock:
        mark = secrets.token_hex(8)
        if _write_mark(path, mark):
            _unsaved_mark = ""
            return
        # La marca vieja no puede quedar: diria que la cuenta no cambio.
        _unsaved_mark = mark
        try:
            path.unlink(missing_ok=True)
        except OSError:
            pass


class TokenSource(Protocol):
    """De donde sale el access token para cada request a la nube.

    Un origen puede ademas ofrecer `pinned()`: el origen que un adapter retirado
    sigue usando, que nunca entrega el token de otra cuenta.
    """

    def access_token(self) -> str: ...

    def invalidate(self) -> None:
        """El ultimo token dio 401: el proximo `access_token()` pide uno nuevo."""
        ...


class StoredTokenSource:
    """Access token desde el `TokenStore`, renovado cuando vence.

    Cachea el token en memoria para no descifrar el archivo en cada request, que
    es lo que se pide en cada byte-range de audio. Es thread-safe porque
    Starlette corre las llamadas de storage en threads.
    """

    def __init__(self, provider: Provider, store: TokenStore, name: str,
                 client: httpx.Client,
                 clock: Callable[[], float] | None = None) -> None:
        self.provider = provider
        self.store = store
        self.name = name
        self.client = client
        self._clock = clock or time.time
        self._lock = threading.Lock()
        self._tokens: TokenSet | None = None
        self._force = False
        # Evita dos refresh de fondo a la vez (uno alcanza).
        self._refreshing_bg = False
        # Suelto del `TokenStore` (`pinned`): lo guardado puede ser ya de otra
        # cuenta. `_store_lock` cubre solo el disco, nunca la red.
        self._detached = False
        self._store_lock = threading.Lock()
        # De que cuenta es (`account_epoch`): suelto, no sobrevive a un cambio.
        self._epoch = account_epoch()

    def pinned(self) -> "StoredTokenSource":
        """Desde aqui sigue con los tokens que ya tiene en memoria: no vuelve a
        leer, escribir ni borrar los guardados. No espera a la red. Tras un
        cambio de cuenta, `access_token()` levanta `AccountChanged`."""
        with self._store_lock:
            if not self._detached:
                if self._tokens is None:
                    self._tokens = self.store.load(self.name)
                self._detached = True
        return self

    def _load(self) -> TokenSet:
        if self._detached and self._epoch != account_epoch():
            raise AccountChanged(f"{self.provider.name}: la cuenta cambio")
        with self._store_lock:
            if self._tokens is None and not self._detached:
                self._tokens = self.store.load(self.name)
        if self._tokens is None:
            if self._detached:
                raise AccountChanged(
                    f"{self.provider.name}: la cuenta cambio")
            raise ReconnectRequired(
                f"{self.provider.name}: no hay tokens guardados")
        return self._tokens

    def _persist(self, tokens: TokenSet | None) -> None:
        """Guarda `tokens` (None = borra los guardados), salvo suelto."""
        with self._store_lock:
            if self._detached:
                return
            if tokens is None:
                self.store.delete(self.name)
            else:
                self.store.save(self.name, tokens)

    def access_token(self) -> str:
        with self._lock:
            tokens = self._load()
            if self._force or tokens.expired(self._clock()):
                tokens = self._refresh(tokens)
            elif (not self._refreshing_bg
                  and tokens.expires_at - self._clock() < PROACTIVE_REFRESH_MARGIN):
                # Todavia vale: se devuelve YA y el refresh corre de fondo, asi
                # que el proximo pedido (el que SI estaria contra el vencimiento)
                # casi siempre encuentra un token nuevo sin esperar nada.
                self._refreshing_bg = True
                threading.Thread(target=self._refresh_bg, daemon=True,
                                 name="token-refresh").start()
            return tokens.access_token

    def _refresh_bg(self) -> None:
        """El refresh de fondo NUNCA mantiene `self._lock` durante la llamada
        de red: si lo hiciera, cualquier `access_token()` concurrente (que
        todavia tiene un token vigente para leer) quedaria esperando la
        vuelta de red igual que en el camino sincronico, exactamente lo que
        esto existe para evitar.
        """
        with self._lock:
            tokens = self._tokens
            if tokens is None or self._force or tokens.expired(self._clock()):
                self._refreshing_bg = False
                return  # el camino sincronico ya se esta haciendo cargo
        try:
            new = refresh(self.client, self.provider, tokens,
                          now=self._clock())
        except InvalidGrant:
            with self._lock:
                self._persist(None)
                self._tokens = None
                self._refreshing_bg = False
            return
        except Exception as exc:
            # Sin red u otro error pasajero: el proximo `access_token`, ya
            # contra el vencimiento de verdad, lo reintenta por el camino
            # sincronico de siempre.
            log.info("refresh de token de fondo fallo: %s", exc)
            with self._lock:
                self._refreshing_bg = False
            return
        with self._lock:
            self._persist(new)
            self._tokens = new
            self._refreshing_bg = False

    def _refresh(self, tokens: TokenSet) -> TokenSet:
        try:
            new = refresh(self.client, self.provider, tokens, now=self._clock())
        except InvalidGrant:
            # Revocado: los tokens guardados ya no sirven para nada.
            self._persist(None)
            self._tokens = None
            self._force = False
            raise ReconnectRequired(
                f"{self.provider.name}: el token quedo revocado") from None
        self._persist(new)
        self._tokens = new
        self._force = False
        return new

    def invalidate(self) -> None:
        with self._lock:
            self._force = True


#: Cuantos refrescos forzados (tras un 401) se piden como mucho por minuto: si
#: Google sigue dando tokens rechazados, no se le insiste en bucle.
MAX_FORCED_REFRESHES_PER_MIN = 3

#: Cuantos tokens rechazados se recuerdan para no volver a aceptarlos.
REJECTED_MEMORY = 8


class StaticTokenSource:
    """Token que empuja el shell desde afuera, sin refresh propio.

    En Android, Kotlin le pasa a Python solo el access token que le da su
    Identity Services SDK (ADR 0002, secciones 2, 3 y 7): no hay refresh token.
    El bridge va a llamar `set()` cada vez que su `AuthorizationClient` le da
    un token nuevo; si expira sin que llegue otro, hay que reconectar.

    En un arranque en frio, la pagina puede pedir la biblioteca antes de que
    el shell empuje el token del refresco silencioso. Con `first_token_wait_s`
    mayor que cero, `access_token()` espera ese plazo a que `set()` lo
    despierte en vez de pedir reconectar de entrada. La espera se saltea si
    `expect_first_token` dice que no hay token en camino.

    Un 401 de la nube (`reject`) significa que el token que Kotlin empujo ya no
    vale aunque el reloj diga que si: Google Play services devuelve el que tiene
    en cache, que puede llevar rato vivo. Con `request_refresh`, el 401 le pide
    al shell un refresco silencioso (que antes borra ese token de la cache de
    Google) y `access_token()` espera hasta `refresh_wait_s` a que llegue otro.
    Solo si no llega (el refresco fallo, no hay shell, demasiados pedidos) se
    pide reconectar. Un token rechazado no se vuelve a aceptar.
    """

    def __init__(
            self, clock: Callable[[], float] | None = None,
            first_token_wait_s: float = 0.0,
            expect_first_token: Callable[[], bool] | None = None,
            refresh_wait_s: float = 0.0,
            request_refresh: Callable[[str | None], bool] | None = None,
            max_refreshes_per_min: int = MAX_FORCED_REFRESHES_PER_MIN) -> None:
        self._clock = clock or time.time
        self._lock = threading.Lock()
        self._cond = threading.Condition(self._lock)
        self._token: str | None = None
        self._expires_at = 0.0
        self._first_token_wait_s = float(first_token_wait_s)
        self._expect_first_token = expect_first_token
        self._first_settled = False
        # Cuenta los cambios de cuenta (`new_epoch`), no los refrescos.
        self._epoch = 0
        # Refresco forzado tras un 401: a que hora se pidio cada uno (para el
        # limite por minuto), si hay uno en vuelo y que tokens ya dieron 401.
        self._refresh_wait_s = float(refresh_wait_s)
        self._request_refresh = request_refresh
        self._max_refreshes = int(max_refreshes_per_min)
        self._refresh_times: deque[float] = deque()
        self._refreshing = False
        self._rejected: deque[str] = deque(maxlen=REJECTED_MEMORY)

    def new_epoch(self) -> None:
        """Se deja la cuenta o entra otra (quiza la misma, no se sabe): los
        `pinned()` de antes dejan de servir. Se llama ANTES del `set()` del
        token que venga."""
        with self._cond:
            self._epoch += 1
        new_account_epoch()

    def _valid(self) -> bool:
        return bool(self._token) and self._clock() < self._expires_at

    def set(self, token: str, expires_at: float) -> None:
        with self._cond:
            if token in self._rejected:
                # Google devolvio el mismo token que acaba de dar 401: no sirve
                # y el refresco termino sin uno nuevo.
                log.warning("token ya rechazado por la nube: se ignora")
                self._token = None
                self._expires_at = 0.0
            else:
                self._token = token
                self._expires_at = float(expires_at)
            self._first_settled = True
            self._refreshing = False
            self._cond.notify_all()

    def stop_waiting(self) -> None:
        """El shell aviso que no viene ningun token (fallo el refresco).

        Las requests que estan esperando el token del arranque, o el del
        refresco tras un 401, fallan ya, en vez de quedarse hasta el timeout.
        """
        with self._cond:
            self._first_settled = True
            self._refreshing = False
            self._cond.notify_all()

    def pinned(self) -> "_PinnedToken":
        """Los tokens de la cuenta de ahora: sus refrescos sirven; tras un
        `new_epoch`, o sin un token vigente, levanta `AccountChanged`."""
        with self._cond:
            return _PinnedToken(
                self, None if self._token is None else self._epoch)

    def access_token(self) -> str:
        with self._cond:
            if (not self._valid() and not self._first_settled
                    and self._first_token_wait_s > 0
                    and (self._expect_first_token is None
                         or self._expect_first_token())):
                self._cond.wait_for(lambda: self._first_settled,
                                    timeout=self._first_token_wait_s)
                # El plazo se agoto sin token: no se vuelve a esperar.
                self._first_settled = True
            elif not self._valid() and self._refreshing:
                # Un 401 pidio un refresco: se espera el token nuevo, no se da
                # la sesion por caducada de entrada.
                self._cond.wait_for(
                    lambda: self._valid() or not self._refreshing,
                    timeout=self._refresh_wait_s)
                # Llego, fallo o se agoto el plazo: este refresco ya no cuenta
                # como en vuelo (el limite por minuto frena el siguiente).
                self._refreshing = False
            if not self._valid():
                raise ReconnectRequired("no hay un access token valido")
            return self._token

    def _may_refresh(self) -> bool:
        """Se puede pedir un refresco forzado ahora. Con `_cond` tomado."""
        if self._request_refresh is None or self._refresh_wait_s <= 0:
            return False
        if self._refreshing:
            return False  # uno en vuelo alcanza
        if self._expect_first_token is not None and not self._expect_first_token():
            return False  # desconectado: nada que refrescar
        now = self._clock()
        while self._refresh_times and now - self._refresh_times[0] >= 60.0:
            self._refresh_times.popleft()
        if len(self._refresh_times) >= self._max_refreshes:
            log.warning("demasiados refrescos tras un 401: no se pide otro")
            return False
        self._refresh_times.append(now)
        return True

    def reject(self, token: str | None) -> None:
        """La nube rechazo `token` con un 401.

        Si ya hay otro mas nuevo (otra request lo reemplazo antes de que llegara
        este 401) no se toca: solo se recuerda el viejo para no aceptarlo de
        nuevo. Si no, se descarta el de ahora y se le pide un refresco al shell;
        `access_token()` espera su respuesta un rato.
        """
        with self._cond:
            if token:
                if token not in self._rejected:
                    self._rejected.append(token)
                if self._token is not None and token != self._token:
                    return
            elif self._token:
                self._rejected.append(self._token)
            self._token = None
            self._expires_at = 0.0
            self._first_settled = True
            ask = self._may_refresh()
            if ask:
                self._refreshing = True
            self._cond.notify_all()
        if not ask:
            return
        try:
            asked = bool(self._request_refresh(token))
        except Exception:
            log.exception("no se pudo pedir el refresco del token")
            asked = False
        if not asked:
            with self._cond:
                self._refreshing = False
                self._cond.notify_all()

    def invalidate(self) -> None:
        """Descarta el token SIN pedir otro (el 401 pasa por `reject`)."""
        with self._cond:
            self._token = None
            self._expires_at = 0.0
            self._first_settled = True
            self._refreshing = False
            self._cond.notify_all()


class _PinnedToken:
    """La cuenta que tenia un `StaticTokenSource` al retirar un adapter:
    `epoch` es la de entonces, o None si no habia token (no se sabe cual era)."""

    def __init__(self, source: StaticTokenSource, epoch: int | None) -> None:
        self._source = source
        self._epoch = epoch

    def access_token(self) -> str:
        with self._source._lock:
            if (self._epoch != self._source._epoch
                    or not self._source._valid()):
                raise AccountChanged("la cuenta de este adapter ya no esta")
            return self._source._token

    def invalidate(self) -> None:
        """Nada: el origen compartido puede tener ya la cuenta nueva."""

    def pinned(self) -> "_PinnedToken":
        return self
