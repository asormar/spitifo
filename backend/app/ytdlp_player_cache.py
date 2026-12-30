"""Guardar en disco el reproductor de YouTube ya preparado para QuickJS.

Para resolver los desafios, QuickJS analiza y prepara el reproductor entero de
YouTube (3,4 MB) en cada extraccion completa: ~15 s en el PC, mas en un
telefono, contra ~0,6 s si se le da ya preparado. yt-dlp sabe guardarlo y
reusarlo (`_ENABLE_PREPROCESSED_PLAYER_CACHE`), pero lo trae apagado porque no
borra los viejos. Aqui se enciende solo para QuickJS y se guarda en la cache de
la app, no en la de yt-dlp (que sigue igual):

- un archivo por reproductor, version de yt-dlp y version del solver, con el
  SHA-256 de su contenido: uno cortado o danado se borra y se rehace;
- solo se guarda lo que resolvio todos los desafios; si uno guardado falla, se
  borra y se resuelve en el momento con el reproductor completo, como sin cache;
- se conservan los `KEEP` usados mas recientemente y solo se borran archivos
  creados aqui.

El archivo guardado es un script que QuickJS carga tal cual (`-I`): el solver y,
al final, el reproductor. yt-dlp escribe en cada extraccion un temporal nuevo de
~5 MB, y en Windows abrir un archivo recien escrito cuesta ~2,4 s (el
antivirus, por lo que parece); asi solo se escribe la llamada, de ~1 KB. Antes
de que qjs lo cargue se comprueba byte a byte contra lo que iria en el temporal,
y se mantiene abierto mientras corre (en Windows no se puede reemplazar ni
borrar). Ante cualquier fallo se resuelve como lo hace yt-dlp, y si es qjs el
que no puede con el, no se vuelve a intentar en este proceso.
Solo en Windows: en Android y Linux no hay esa espera y se lanza como siempre.
El antivirus olvida lo que ya reviso: aqui un archivo que no se abre en 40 min
vuelve a costar la primera vez como el temporal (no mas); a los 30 aun no.

yt-dlp se actualiza solo: si una version futura cambia la clase, el metodo o la
forma de usar su cache, no se toca nada y todo sigue como antes (solo mas
lento).
"""
from __future__ import annotations

import hashlib
import inspect
import json
import logging
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

from . import stream_heads

log = logging.getLogger("spitifo.ytdlp")

#: Reproductores que se conservan (YouTube sirve mas de uno a la vez).
KEEP = 3
#: Uno preparado ocupa ~5 MB; uno mayor que esto no se guarda. Tope en disco:
#: `KEEP * MAX_BYTES`, mas lo que se este escribiendo.
MAX_BYTES = 10 * 1024 * 1024
#: Un temporal mas viejo que esto quedo de un proceso matado a media escritura.
_TMP_MAX_AGE_S = 600
#: Con el archivo ya visto por el antivirus, qjs tarda ~0,4 s aqui y pocos
#: segundos en un telefono; pasado esto se mata y se resuelve como yt-dlp.
RUN_TIMEOUT_S = 15
#: Desde este tamano se lee al guardarlo, en otro hilo, para que el antivirus lo
#: revise antes de que haga falta.
_WARM_BYTES = 1024 * 1024
#: Solo aqui se le pasa el archivo a qjs: la espera que se ahorra es de Windows.
_WINDOWS = sys.platform == "win32"
#: La ultima linea del archivo: el reproductor, como cadena de JavaScript.
_VAR = "globalThis.__spitifo_pp"
_ASSIGN = f"{_VAR} = ".encode()
_ENTRY = re.compile(r"player-[0-9a-f]{64}\.js")
_TMP = re.compile(r"player-\w+\.tmp")
_FLAG = "_ENABLE_PREPROCESSED_PLAYER_CACHE"
#: qjs fallo con el archivo guardado y sin el no: no se usa mas en este proceso.
_split_off = False


def directory() -> Path:
    """Junto a las cabezas de audio: cache de la app, en Android la del sistema
    (la que vacia "Borrar cache")."""
    return stream_heads.directory().with_name("yt-player")


def _path(key: str) -> Path:
    return directory() / f"player-{key}.js"


def _discard(path: Path) -> None:
    try:
        path.unlink()
    except OSError:
        pass


def _script(head: str, literal: str) -> bytes:
    """El archivo que carga qjs: su SHA-256 en un comentario, el solver (`head`)
    y el reproductor (`literal`)."""
    body = b"".join((head.encode("utf-8"), _ASSIGN, literal.encode("utf-8"), b";\n"))
    return b"".join((b"//", hashlib.sha256(body).hexdigest().encode(), b"\n", body))


def _load(key: str) -> tuple[str, str] | None:
    """`(reproductor, el mismo como cadena de JavaScript)`, o None si no sirve.

    Lee tambien el formato anterior (el SHA-256 sin `//` y el reproductor tal
    cual): se convierte la primera vez que se usa.
    """
    path = _path(key)
    try:
        first, _, body = path.read_bytes().partition(b"\n")
        if first.removeprefix(b"//") != hashlib.sha256(body).hexdigest().encode():
            _discard(path)
            return None
        if first.startswith(b"//"):
            start = body.rfind(b"\n", 0, -1) + 1 + len(_ASSIGN)
            literal = body[start:-2].decode("utf-8")  # sin el `;` y el salto
            code = json.loads(literal)
        else:
            code = body.decode("utf-8")
            literal = json.dumps(code)
    except (OSError, ValueError, MemoryError):
        return None
    try:
        os.utime(path)  # la poda borra los que hace mas que no se usan
    except OSError:
        pass
    return (code, literal) if code and isinstance(code, str) else None


def load(key: str) -> str | None:
    """El reproductor preparado guardado bajo `key`, o None si no sirve."""
    entry = _load(key)
    return entry[0] if entry else None


def _write(path: Path, data: bytes) -> bool:
    """Escribe de forma atomica. Si no se puede, no pasa nada."""
    tmp = None
    try:
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        fd, name = tempfile.mkstemp(dir=path.parent, prefix="player-", suffix=".tmp")
        tmp = Path(name)
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        os.replace(tmp, path)
        return True
    except (OSError, MemoryError) as exc:
        log.info("yt-dlp: no se pudo guardar el reproductor preparado: %s", exc)
        if tmp is not None:
            _discard(tmp)
        return False


def _warm(path: Path) -> None:
    try:
        path.read_bytes()
    except (OSError, MemoryError):
        pass


def save(key: str, code: str, head: str = "") -> None:
    """Guarda `code`, con el solver (`head`) delante para que qjs lo cargue."""
    try:
        if not code or len(code) > MAX_BYTES:
            return
        data = _script(head, json.dumps(code))
    except (UnicodeError, MemoryError) as exc:
        log.info("yt-dlp: no se pudo guardar el reproductor preparado: %s", exc)
        return
    if len(data) <= MAX_BYTES and _write(_path(key), data):
        if _WINDOWS and len(data) >= _WARM_BYTES:
            threading.Thread(target=_warm, args=(_path(key),), daemon=True).start()
    _prune()


def _open_exact(key: str, data: bytes):
    """El archivo de `key` abierto, si en disco es exactamente `data` (se
    reescribe si no); None si no se consigue."""
    path = _path(key)
    for retry in (True, False):
        try:
            f = open(path, "rb")
            if f.read(len(data) + 1) == data:
                return f
            f.close()
        except (OSError, MemoryError):
            pass
        # Aunque falle: otro proceso puede haberlo escrito a la vez.
        if retry:
            _write(path, data)
    return None


def _run_file(qjs: str, path: Path, call: str) -> str:
    """`qjs -I path llamada`, como lanza yt-dlp su temporal."""
    from yt_dlp.utils import Popen
    tmp = tempfile.NamedTemporaryFile(mode="w", suffix=".js", delete=False,
                                      encoding="utf-8")
    try:
        with tmp:
            tmp.write(call)
        with Popen([qjs, "--script", "-I", str(path), tmp.name], text=True,
                   stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                   stderr=subprocess.PIPE) as proc:
            stdout, stderr = proc.communicate_or_kill(timeout=RUN_TIMEOUT_S)
        if proc.returncode or stderr:
            raise RuntimeError(f"qjs {proc.returncode}: {stderr.strip()[-300:]}")
        return stdout
    finally:
        _discard(Path(tmp.name))


def _solved(stdout: str) -> bool:
    try:
        output = json.loads(stdout)
        return (output["type"] != "error"
                and all(r["type"] != "error" for r in output["responses"]))
    except (ValueError, KeyError, TypeError):
        return False


def _runner(provider, original, cache: "_Cache", key: str):
    """El `_run_js_runtime` de yt-dlp, cargando el reproductor guardado."""
    def run(stdin: str) -> str:
        global _split_off
        # La ultima linea es la llamada; lo anterior, el solver.
        cut = stdin.rstrip().rfind("\n") + 1
        cache.head, call = stdin[:cut], stdin[cut:]
        failure = None
        literal = cache.literal
        if _WINDOWS and literal and not _split_off and call.count(literal) == 1:
            try:
                runtime = provider.runtime_info
                f = runtime and _open_exact(key, _script(cache.head, literal))
                if f:
                    with f:
                        stdout = _run_file(runtime.path, _path(key),
                                           call.replace(literal, _VAR))
                    if _solved(stdout):
                        return stdout
                    failure = "respuesta no valida"
            except Exception as exc:
                failure = exc
        stdout = original(stdin)
        # Si asi tampoco sale, el problema es el reproductor, no el archivo.
        if failure is not None and (isinstance(failure, subprocess.TimeoutExpired)
                                    or _solved(stdout)):
            _split_off = True
            log.warning("yt-dlp: qjs no pudo con el reproductor guardado en "
                        "archivo; se sigue como siempre: %s", failure)
        return stdout

    return run


def _can_split(provider_class) -> bool:
    """True si yt-dlp sigue lanzando qjs como `_run_file` lo imita."""
    try:
        run = provider_class._run_js_runtime
        return (list(inspect.signature(run).parameters) == ["self", "stdin"]
                and "runtime_info" in run.__code__.co_names
                and "--script" in run.__code__.co_consts)
    except (AttributeError, TypeError, ValueError):
        return False


def _prune() -> None:
    entries = []
    try:
        for path in directory().iterdir():
            try:
                if _ENTRY.fullmatch(path.name):
                    entries.append((path.stat().st_mtime, path))
                elif (_TMP.fullmatch(path.name)
                      and time.time() - path.stat().st_mtime > _TMP_MAX_AGE_S):
                    _discard(path)
            except OSError:
                pass
    except OSError:
        return
    for _, path in sorted(entries, reverse=True)[KEEP:]:
        _discard(path)


class _Cache:
    """La cache de yt-dlp con la entrada del reproductor desviada a la nuestra.

    Los scripts del solver (`lib`, `core`) siguen yendo a la de yt-dlp. Lo que
    yt-dlp manda guardar queda en `pending` hasta saber que resolvio todo.
    """

    def __init__(self, real, section: str, key: str, read: bool):
        self._real, self._section, self._key = real, section, key
        self._read = read
        self.hit = False
        self.pending: str | None = None
        #: El solver y el reproductor guardado, tal como van en el script.
        self.head = ""
        self.literal: str | None = None

    def _ours(self, section, key) -> bool:
        return section == self._section and str(key).startswith("player:")

    def load(self, section, key, *args, **kwargs):
        if not self._ours(section, key):
            return self._real.load(section, key, *args, **kwargs)
        entry = _load(self._key) if self._read else None
        self.hit = entry is not None
        if entry is None:
            return None
        code, self.literal = entry
        return code

    def store(self, section, key, data, *args, **kwargs):
        if not self._ours(section, key):
            return self._real.store(section, key, data, *args, **kwargs)
        if isinstance(data, str):
            self.pending = data

    def __getattr__(self, name):
        return getattr(self._real, name)


class _Extractor:
    """El extractor de yt-dlp, igual salvo por `cache`."""

    def __init__(self, real, cache: _Cache):
        self._real, self.cache = real, cache

    def __getattr__(self, name):
        return getattr(self._real, name)


def cache_prepared_player() -> bool:
    """Instala la cache una vez; True si quedo instalada."""
    try:
        from yt_dlp.extractor.youtube.jsc._builtin.quickjs import QuickJSJCP
        from yt_dlp.version import __version__
    except Exception:  # pragma: no cover - yt-dlp sin ese modulo
        return False
    original = getattr(QuickJSJCP, "_real_bulk_solve", None)
    if getattr(original, "_spitifo_player_cache", False):
        return True
    try:
        # Solo si el metodo sigue siendo el que se conoce: recibe las
        # peticiones y usa `self.ie.cache` con ese interruptor. Si no, encenderlo
        # podria llenar la cache de yt-dlp sin que nadie borre nada.
        if (list(inspect.signature(original).parameters) != ["self", "requests"]
                or not {_FLAG, "ie", "cache", "load", "store"}
                <= set(original.__code__.co_names)
                or not hasattr(QuickJSJCP, _FLAG)
                or not isinstance(QuickJSJCP._CACHE_SECTION, str)):
            return False
    except (AttributeError, TypeError, ValueError):
        return False
    split = _can_split(QuickJSJCP)

    def _solve(provider, requests, key: str):
        real = provider.ie
        own_run = provider.__dict__.get("_run_js_runtime")
        run = provider._run_js_runtime if split else None

        def attempt(read: bool):
            cache = _Cache(real.cache, provider._CACHE_SECTION, key, read)
            provider.ie = _Extractor(real, cache)
            if split:
                provider._run_js_runtime = _runner(provider, run, cache, key)
            try:
                results = list(original(provider, requests))
            except Exception:
                if not cache.hit:
                    raise
                return cache, None
            if any(r.error for r in results):
                return cache, (results if not cache.hit else None)
            if cache.pending is not None:
                save(key, cache.pending, cache.head)
            return cache, results

        setattr(provider, _FLAG, True)
        try:
            _, results = attempt(read=True)
            if results is None:
                log.warning("yt-dlp: el reproductor preparado guardado fallo; "
                            "se borra y se resuelve con el completo")
                _discard(_path(key))
                _, results = attempt(read=False)
            return results
        finally:
            provider.ie = real
            delattr(provider, _FLAG)
            if own_run is not None:
                provider._run_js_runtime = own_run
            else:
                provider.__dict__.pop("_run_js_runtime", None)

    def _real_bulk_solve(self, requests):
        try:
            groups: dict = {}
            for request in requests:
                groups.setdefault(request.input.player_url, []).append(request)
            # El codigo del solver entra en la clave: otro solver, otra entrada.
            solver = f"{__version__}\0{self._lib_script.hash}\0{self._core_script.hash}"
        except Exception:
            # Sin scripts del solver o con otra forma de pedir: como siempre.
            yield from original(self, requests)
            return
        for player_url, group in groups.items():
            key = hashlib.sha256(f"{solver}\0{player_url}".encode()).hexdigest()
            yield from _solve(self, group, key)

    _real_bulk_solve._spitifo_player_cache = True
    QuickJSJCP._real_bulk_solve = _real_bulk_solve
    return True
