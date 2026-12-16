"""Actualizar Spitifo en Windows desde la propia app (T100, pieza E1).

El aviso de la interfaz (E3) pide `POST /api/update/install` con la version que
ofrece `GET /api/update`; aqui se baja el instalador de esa release, se
comprueba y se lanza en modo actualizacion. El instalador cierra la app (y con
ella este backend, que es su sidecar), copia la version nueva encima sin tocar
datos ni musica y la vuelve a abrir. Si el instalador termina (o pasan
`INSTALL_TIMEOUT_S`) y la app sigue viva, es un error y se puede reintentar.

Lo que se cumple siempre, sea lo que sea que mande el cliente:

- La version se vuelve a pedir a `update.check()` (el mismo dict
  que sirve `GET /api/update`): del cliente solo se acepta el numero, nunca una
  URL. Tiene que ser la que se ofrece y MAYOR que `SPITIFO_VERSION`: una
  version igual o menor no se instala jamas (ni como "reparacion").
- Solo se descarga de `https://github.com/asormar/spitifo/releases/download/`,
  del recurso `v<X.Y.Z>/spitifo-<X.Y.Z>-windows-setup.exe` y su
  `SHA256SUMS.txt`. Las redirecciones (GitHub sirve los recursos desde
  `release-assets.githubusercontent.com`; antes, `objects.`) se siguen a mano,
  una a una, y solo a esos dominios por https.
- El SHA-256 es obligatorio: tiene que estar en el `SHA256SUMS.txt` de esa
  misma release y coincidir con el del archivo bajado (releido del disco) y,
  si E3 lo manda, con el suyo.
- El instalador se lanza por ruta absoluta, sin shell, desde una carpeta
  temporal propia (`spitifo-update-*`) que se barre al arrancar.

El progreso se publica en `GET /api/update/status` con la misma forma que el
evento `spitifo:update`: `{"phase", "progress", "error"?}` (mas `"idle"` cuando
no hay nada en marcha).
"""
from __future__ import annotations

import hashlib
import logging
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import ExitStack, suppress
from pathlib import Path
from urllib.parse import urljoin, urlsplit

from .config import USER_AGENT

log = logging.getLogger("spitifo.update_install")

REPO = "asormar/spitifo"
#: Unico origen del que se baja un instalador. Los tests de extremo a extremo lo
#: cambian en una copia de trabajo, nunca aqui: no hay variable de entorno ni
#: ajuste que lo mueva.
ALLOWED_PREFIX = f"https://github.com/{REPO}/releases/download/"
#: Hosts (con puerto) a los que se puede llegar: el primero y los de las
#: redirecciones de GitHub.
ALLOWED_NETLOCS = frozenset({
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
})
ALLOWED_SCHEMES = ("https",)

MAX_REDIRECTS = 5
#: Un instalador de Spitifo pesa ~22 MB (presupuesto de CI: 24 MB).
MAX_INSTALLER_BYTES = 120 * 1024 * 1024
MAX_SUMS_BYTES = 64 * 1024
TIMEOUT_S = 30.0
WORKDIR_PREFIX = "spitifo-update-"
#: Una carpeta de actualizacion mas vieja que esto es un resto.
STALE_AFTER_S = 2 * 3600
#: El instalador cierra la app nada mas empezar (segundos; el margen es para un
#: antivirus que lo retenga). Si al pasar esto seguimos vivos, no la va a cerrar.
INSTALL_TIMEOUT_S = 120.0

_SEMVER = re.compile(r"(\d+)\.(\d+)\.(\d+)")
_SUMS_LINE = re.compile(r"([0-9a-fA-F]{64}) [ *](\S.*)")
_SHA256 = re.compile(r"[0-9a-f]{64}")
_REDIRECTS = (301, 302, 303, 307, 308)

ERR_NETWORK = "network"
ERR_CHECKSUM = "checksum"
ERR_OTHER = "other"

_ACTIVE = ("download", "verify", "install")


class _Fail(Exception):
    """Un paso fallo: `code` es el `error` que ve la interfaz."""

    def __init__(self, code: str, detail: str = "") -> None:
        super().__init__(detail or code)
        self.code = code
        self.detail = detail or code


# ------------------------------------------------------------------ estado
_lock = threading.Lock()
_state: dict = {"phase": "idle", "progress": 0.0, "error": None}
#: Un instalador que caduco sin cerrar la app y puede seguir vivo.
_stuck: subprocess.Popen | None = None


def _set(phase: str, progress: float = 0.0, error: str | None = None) -> None:
    with _lock:
        _state.update(phase=phase, progress=max(0.0, min(1.0, progress)),
                      error=error)


def status() -> dict:
    """`{"phase": idle|download|verify|install|error, "progress": 0..1,
    "error"?: network|checksum|other}` (`error` solo con phase "error")."""
    with _lock:
        out = {"phase": _state["phase"], "progress": _state["progress"]}
        if _state["phase"] == "error" and _state["error"]:
            out["error"] = _state["error"]
        return out


def reset() -> None:
    """Vuelve a `idle` (los tests; y tras un error, antes de reintentar)."""
    _set("idle")


# ---------------------------------------------------------------- versiones
def parse_version(text: object) -> tuple[int, int, int] | None:
    """`"0.14.0"` -> (0, 14, 0); cualquier otra cosa (`v0.14.0`, `0.14`,
    `0.14.0-rc1`) -> None."""
    if not isinstance(text, str):
        return None
    m = _SEMVER.fullmatch(text)
    return tuple(int(g) for g in m.groups()) if m else None  # type: ignore[return-value]


def asset_name(version: str) -> str:
    return f"spitifo-{version}-windows-setup.exe"


def release_base(version: str) -> str:
    return f"{ALLOWED_PREFIX}v{version}/"


def asset_url(version: str) -> str:
    return release_base(version) + asset_name(version)


def sums_url(version: str) -> str:
    return release_base(version) + "SHA256SUMS.txt"


def parse_sums(text: str) -> dict[str, str]:
    """`SHA256SUMS.txt` (salida de `sha256sum`) -> {nombre: sha256 en minusculas}."""
    out: dict[str, str] = {}
    for line in text.splitlines():
        m = _SUMS_LINE.fullmatch(line.strip())
        if m:
            out[m.group(2).strip()] = m.group(1).lower()
    return out


# ------------------------------------------------------------------- E3
def _latest() -> dict:
    """El dict de `GET /api/update` para esta plataforma (lo escribe E3)."""
    from . import update
    return update.check()


def _is_windows() -> bool:
    return sys.platform == "win32"


# ------------------------------------------------------------- red segura
def _client():
    import httpx  # perezoso: como release_check, no es del arranque
    return httpx.Client(timeout=TIMEOUT_S, follow_redirects=False,
                        headers={"User-Agent": USER_AGENT})


def _check_url(url: str, first: bool) -> None:
    parts = urlsplit(url)
    if parts.scheme not in ALLOWED_SCHEMES:
        raise _Fail(ERR_OTHER, f"esquema no permitido: {parts.scheme!r}")
    if parts.username is not None or parts.password is not None:
        raise _Fail(ERR_OTHER, "URL con credenciales")
    if parts.netloc.lower() not in ALLOWED_NETLOCS:
        raise _Fail(ERR_OTHER, f"host no permitido: {parts.netloc!r}")
    if first and not url.startswith(ALLOWED_PREFIX):
        raise _Fail(ERR_OTHER, "URL fuera de las releases de Spitifo")


def _open(client, url: str, stack: ExitStack):
    """GET con las redirecciones seguidas a mano y validadas una a una."""
    import httpx
    current = url
    for hop in range(MAX_REDIRECTS + 1):
        _check_url(current, first=(hop == 0))
        try:
            response = stack.enter_context(client.stream("GET", current))
            if response.status_code in _REDIRECTS:
                location = response.headers.get("location")
                if not location:
                    raise _Fail(ERR_NETWORK, "redireccion sin destino")
                current = urljoin(current, location)
                continue
            response.raise_for_status()
            return response
        except httpx.HTTPError as exc:
            raise _Fail(ERR_NETWORK, f"{type(exc).__name__}: {exc}") from exc
    raise _Fail(ERR_NETWORK, "demasiadas redirecciones")


def _download_sums(client, version: str) -> dict[str, str]:
    import httpx
    with ExitStack() as stack:
        response = _open(client, sums_url(version), stack)
        data = bytearray()
        try:
            for chunk in response.iter_bytes():
                data += chunk
                if len(data) > MAX_SUMS_BYTES:
                    raise _Fail(ERR_CHECKSUM, "SHA256SUMS.txt demasiado grande")
        except httpx.HTTPError as exc:
            raise _Fail(ERR_NETWORK, f"{type(exc).__name__}: {exc}") from exc
    return parse_sums(bytes(data).decode("utf-8", errors="replace"))


def _download_installer(client, version: str, dest: Path,
                        expected_size: int | None) -> None:
    import httpx
    limit = MAX_INSTALLER_BYTES
    if expected_size:
        limit = min(limit, expected_size)
    with ExitStack() as stack:
        response = _open(client, asset_url(version), stack)
        try:
            total = int(response.headers.get("content-length") or 0)
        except ValueError:
            total = 0
        total = total or (expected_size or 0)
        if total > MAX_INSTALLER_BYTES:
            raise _Fail(ERR_OTHER, f"instalador de {total} B: demasiado grande")
        received = 0
        last = 0.0
        try:
            with open(dest, "wb") as out:
                for chunk in response.iter_bytes(1 << 16):
                    received += len(chunk)
                    if received > limit:
                        raise _Fail(ERR_CHECKSUM,
                                    "el instalador pesa mas de lo esperado")
                    out.write(chunk)
                    now = time.monotonic()
                    if total and now - last >= 0.1:
                        last = now
                        _set("download", min(received / total, 0.999))
        except httpx.HTTPError as exc:
            raise _Fail(ERR_NETWORK, f"{type(exc).__name__}: {exc}") from exc
        except OSError as exc:
            raise _Fail(ERR_OTHER, f"no se pudo escribir el instalador: {exc}") from exc
    if total and received != total:
        raise _Fail(ERR_NETWORK, f"descarga truncada ({received} de {total} B)")


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


# ------------------------------------------------------------- lanzamiento
def _launch(installer: Path) -> subprocess.Popen:
    """Lanza el instalador en modo actualizacion, por ruta absoluta y sin shell.

    `/UPDATE` no pregunta nada y no desinstala antes, `/P` (pasivo) enseña una
    barra de progreso sin pedir nada y `/R` abre la app al terminar. El
    instalador cierra la app que esta en marcha por su cuenta (Restart
    Manager), y con ella este backend: por eso tiene que salir del grupo de
    procesos del shell (CREATE_BREAKAWAY_FROM_JOB; el shell crea su trabajo con
    BREAKAWAY_OK), o morir con el la mataria a mitad de la instalacion.
    """
    installer = installer.resolve()
    if not installer.is_absolute() or not installer.is_file():
        raise _Fail(ERR_OTHER, f"instalador no encontrado: {installer}")
    args = [str(installer), "/UPDATE", "/P", "/R"]
    kwargs: dict = {"shell": False, "close_fds": True, "cwd": str(installer.parent),
                    "stdin": subprocess.DEVNULL, "stdout": subprocess.DEVNULL,
                    "stderr": subprocess.DEVNULL}
    if os.name == "nt":
        detached = (subprocess.DETACHED_PROCESS
                    | subprocess.CREATE_NEW_PROCESS_GROUP)
        breakaway = 0x01000000  # CREATE_BREAKAWAY_FROM_JOB
        try:
            return subprocess.Popen(args, creationflags=detached | breakaway,
                                    **kwargs)
        except OSError as exc:
            # El trabajo del shell no admite salirse (shell antiguo o
            # contenedor ajeno): se lanza igual, pero sin garantia.
            log.warning("update: sin CREATE_BREAKAWAY_FROM_JOB (%s)", exc)
        subprocess.Popen(args, creationflags=detached, **kwargs)
        return
    return subprocess.Popen(args, **kwargs)  # pragma: no cover - solo Windows en uso


def _kill_stuck() -> None:
    """Antes de lanzar otro: nunca dos instaladores a la vez. Si este proceso
    sigue vivo, el anterior no llego a cerrar la app ni a tocar sus archivos."""
    global _stuck
    if _stuck is None:
        return
    with suppress(OSError, subprocess.TimeoutExpired):
        if _stuck.poll() is None:
            _stuck.kill()
            _stuck.wait(timeout=5)
    _stuck = None


def _new_workdir() -> Path:
    return Path(tempfile.mkdtemp(prefix=WORKDIR_PREFIX))


def cleanup_stale(root: Path | None = None, max_age_s: float = STALE_AFTER_S,
                  now: float | None = None) -> int:
    """Borra las carpetas `spitifo-update-*` de `root` (el temporal) con mas de
    `max_age_s`. Devuelve cuantas. Nunca lanza."""
    root = Path(tempfile.gettempdir()) if root is None else root
    now = time.time() if now is None else now
    removed = 0
    try:
        entries = list(os.scandir(root))
    except OSError:
        return 0
    for entry in entries:
        try:
            if (not entry.name.startswith(WORKDIR_PREFIX)
                    or entry.is_symlink()
                    or not entry.is_dir(follow_symlinks=False)
                    or now - entry.stat(follow_symlinks=False).st_mtime <= max_age_s):
                continue
            shutil.rmtree(entry.path)
            removed += 1
        except OSError:
            continue  # en uso (instalador vivo) o de otro: se deja
    return removed


# ---------------------------------------------------------------- el flujo
def _run(version: str, offered_sha: str | None, offered_size: int | None) -> None:
    global _stuck
    workdir: Path | None = None
    keep = False
    try:
        workdir = _new_workdir()
        dest = workdir / asset_name(version)
        _set("download", 0.0)
        with _client() as client:
            sums = _download_sums(client, version)
            expected = sums.get(asset_name(version))
            if not expected or not _SHA256.fullmatch(expected):
                raise _Fail(ERR_CHECKSUM,
                            f"{asset_name(version)} no esta en SHA256SUMS.txt")
            if offered_sha and offered_sha.lower() != expected:
                raise _Fail(ERR_CHECKSUM,
                            "el SHA-256 ofrecido no coincide con SHA256SUMS.txt")
            _download_installer(client, version, dest, offered_size)
        _set("verify", 0.0)
        actual = _sha256_file(dest)
        if actual != expected:
            raise _Fail(ERR_CHECKSUM, f"SHA-256 distinto: {actual} != {expected}")
        _set("install", 1.0)
        _kill_stuck()
        installer = _launch(dest)
        keep = True  # el instalador esta corriendo desde ahi: lo barre cleanup_stale
        log.info("update: instalador %s lanzado", version)
        # Si todo va bien, la app (y este backend) se cierra durante la espera.
        try:
            code = installer.wait(timeout=INSTALL_TIMEOUT_S)
        except subprocess.TimeoutExpired:
            _stuck = installer
            raise _Fail(ERR_OTHER, "el instalador sigue sin cerrar la app") from None
        keep = False
        raise _Fail(ERR_OTHER, f"el instalador termino ({code}) sin cerrar la app")
    except _Fail as exc:
        log.warning("update: %s (%s)", exc.detail, exc.code)
        _set("error", 0.0, exc.code)
    except Exception:  # nunca dejar el estado colgado en "download"
        log.exception("update: fallo inesperado")
        _set("error", 0.0, ERR_OTHER)
    finally:
        if workdir is not None and not keep:
            shutil.rmtree(workdir, ignore_errors=True)


def begin(version: object) -> tuple[int, dict]:
    """Valida la peticion y arranca la actualizacion en segundo plano.

    Devuelve (codigo HTTP, cuerpo). Un rechazo no toca el estado; lo que falle
    despues (red, SHA-256, lanzamiento) sale por `status()`.
    """
    if parse_version(version) is None:
        return 400, {"error": ERR_OTHER, "detail": "version invalida"}
    assert isinstance(version, str)
    if not _is_windows():
        return 501, {"error": ERR_OTHER, "detail": "solo en Windows"}
    current = parse_version(os.getenv("SPITIFO_VERSION", "").strip())
    if current is None:
        return 409, {"error": ERR_OTHER, "detail": "version actual desconocida"}
    try:
        info = _latest()
    except Exception as exc:
        log.info("update: no se pudo consultar la version: %s", exc)
        return 502, {"error": ERR_NETWORK, "detail": "no se pudo consultar la version"}
    if not isinstance(info, dict) or info.get("available") is not True:
        return 409, {"error": ERR_OTHER, "detail": "no hay actualizacion"}
    if info.get("latest") != version:
        return 409, {"error": ERR_OTHER, "detail": "esa version no es la ofrecida"}
    if parse_version(version) <= current:  # type: ignore[operator]
        return 409, {"error": ERR_OTHER,
                     "detail": "no se instala una version igual o menor"}
    asset = info.get("asset") if isinstance(info.get("asset"), dict) else {}
    if asset.get("url") != asset_url(version):
        return 409, {"error": ERR_OTHER, "detail": "recurso fuera de la release"}
    sha = asset.get("sha256")
    size = asset.get("size")
    sha = sha if isinstance(sha, str) and _SHA256.fullmatch(sha.lower()) else None
    size = size if isinstance(size, int) and not isinstance(size, bool) and size > 0 else None
    with _lock:
        if _state["phase"] in _ACTIVE:
            return 409, {"error": ERR_OTHER, "detail": "ya hay una actualizacion en marcha"}
        _state.update(phase="download", progress=0.0, error=None)
    cleanup_stale()
    threading.Thread(target=_run, args=(version, sha, size),
                     name="spitifo-update", daemon=True).start()
    return 202, {"started": True, "version": version}
