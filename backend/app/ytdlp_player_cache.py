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

yt-dlp se actualiza solo: si una version futura cambia la clase, el metodo o la
forma de usar su cache, no se toca nada y todo sigue como antes (solo mas
lento).
"""
from __future__ import annotations

import hashlib
import inspect
import logging
import os
import re
import tempfile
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
_ENTRY = re.compile(r"player-[0-9a-f]{64}\.js")
_TMP = re.compile(r"player-\w+\.tmp")
_FLAG = "_ENABLE_PREPROCESSED_PLAYER_CACHE"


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


def load(key: str) -> str | None:
    """El reproductor preparado guardado bajo `key`, o None si no sirve."""
    path = _path(key)
    try:
        digest, _, body = path.read_bytes().partition(b"\n")
        if hashlib.sha256(body).hexdigest().encode() != digest:
            _discard(path)
            return None
        code = body.decode("utf-8")
    except (OSError, UnicodeError, MemoryError):
        return None
    try:
        os.utime(path)  # la poda borra los que hace mas que no se usan
    except OSError:
        pass
    return code or None


def save(key: str, code: str) -> None:
    """Escribe la entrada de forma atomica. Si no se puede, no pasa nada."""
    tmp = None
    try:
        body = code.encode("utf-8")
        if not body or len(body) > MAX_BYTES:
            return
        path = _path(key)
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        fd, name = tempfile.mkstemp(dir=path.parent, prefix="player-", suffix=".tmp")
        tmp = Path(name)
        with os.fdopen(fd, "wb") as f:
            f.write(hashlib.sha256(body).hexdigest().encode() + b"\n")
            f.write(body)
        os.replace(tmp, path)
    except (OSError, UnicodeError, MemoryError) as exc:
        log.info("yt-dlp: no se pudo guardar el reproductor preparado: %s", exc)
        if tmp is not None:
            _discard(tmp)
    _prune()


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

    def _ours(self, section, key) -> bool:
        return section == self._section and str(key).startswith("player:")

    def load(self, section, key, *args, **kwargs):
        if not self._ours(section, key):
            return self._real.load(section, key, *args, **kwargs)
        code = load(self._key) if self._read else None
        self.hit = code is not None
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

    def _solve(provider, requests, key: str):
        real = provider.ie

        def attempt(read: bool):
            cache = _Cache(real.cache, provider._CACHE_SECTION, key, read)
            provider.ie = _Extractor(real, cache)
            try:
                results = list(original(provider, requests))
            except Exception:
                if not cache.hit:
                    raise
                return cache, None
            if any(r.error for r in results):
                return cache, (results if not cache.hit else None)
            if cache.pending is not None:
                save(key, cache.pending)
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
