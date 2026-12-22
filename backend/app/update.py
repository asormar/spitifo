"""Aviso de version nueva con instalacion desde la app (T100, pieza E3).

`GET /api/update` dice si hay una release mas nueva que la instalada y, si la
hay, el recurso de ESTA plataforma (instalador de Windows o APK) con su
SHA-256 sacado del SHA256SUMS.txt de esa misma release. La instalacion la
hacen los shells (POST /api/update/install en Windows, SpitifoAndroid en
Android); aqui solo se averigua que hay.

- La version instalada la da `SPITIFO_VERSION`, que ponen los shells. Sin ella,
  o con la del repositorio (`DEV_VERSION`: una compilacion local), es modo
  desarrollo: nunca hay aviso y ni se pregunta a GitHub.
- A GitHub se pregunta como mucho una vez por hora, sin token (60 pedidos por
  hora por IP), y la respuesta se guarda en disco: reabrir la app no vuelve a
  preguntar. Un fallo (sin red, GitHub caido o lento) se recuerda solo unos
  minutos y no borra la release que ya se conocia; sin ninguna es un estado
  tranquilo, `{"available": false}`, nunca un error.
- Nunca se ofrece un recurso sin su linea en SHA256SUMS.txt, ni uno que no
  cuelgue de las descargas de releases de este repositorio.
"""
from __future__ import annotations

import json
import logging
import os
import re
import sys
import threading
import time
from pathlib import Path
from typing import TYPE_CHECKING

from .cloud.android import is_android
from .cloud.tokens import default_data_dir
from .config import USER_AGENT

if TYPE_CHECKING:
    import httpx

log = logging.getLogger("spitifo.update")

REPO = "asormar/spitifo"
API_URL = f"https://api.github.com/repos/{REPO}/releases/latest"
DOWNLOAD_PREFIX = f"https://github.com/{REPO}/releases/download/"
SUMS_NAME = "SHA256SUMS.txt"
CHECK_INTERVAL = 60 * 60
#: Un fallo se recuerda poco: al volver la red se vuelve a mirar.
FAIL_INTERVAL = 5 * 60
TIMEOUT_S = 5.0
#: SHA256SUMS.txt trae dos lineas; algo mucho mayor no es el archivo.
MAX_SUMS_BYTES = 64 * 1024
#: La version que hay en el repositorio. Solo CI la cambia
#: (scripts/set_version.py) antes de compilar una release, asi que un shell que
#: la trae es una compilacion local: no se le ofrece ni se le instala nada.
DEV_VERSION = "0.1.0"

_VERSION = re.compile(r"^v?(\d+)\.(\d+)\.(\d+)$")
_SUM_LINE = re.compile(r"^([0-9a-fA-F]{64}) [ *]?(\S+)$")
_lock = threading.Lock()


def _parse(version: str | None) -> tuple[int, int, int] | None:
    m = _VERSION.match((version or "").strip())
    return tuple(int(x) for x in m.groups()) if m else None


def cache_path() -> Path:
    """Se resuelve en cada llamada: `SPITIFO_DATA_DIR` cambia en los tests."""
    return default_data_dir() / "update" / "latest.json"


def platform() -> str | None:
    """"android", "windows" o None (Linux o macOS en desarrollo: sin aviso)."""
    if is_android():
        return "android"
    return "windows" if sys.platform == "win32" else None


def asset_name(version: str, plat: str) -> str:
    kind = "windows-setup.exe" if plat == "windows" else "android.apk"
    return f"spitifo-{version}-{kind}"


def check(client: httpx.Client | None = None, *, now: float | None = None) -> dict:
    """Payload de GET /api/update. Nunca lanza."""
    current = os.getenv("SPITIFO_VERSION", "").strip().lstrip("v")
    plat = platform()
    if _parse(current) in (None, _parse(DEV_VERSION)) or plat is None:
        return {"available": False, "current": current or None}
    release = latest(client, now=now)
    latest_v = release.get("version") if release else None
    off = {"available": False, "current": current, "latest": latest_v}
    if not _parse(latest_v) or _parse(latest_v) <= _parse(current):
        return off
    name = asset_name(latest_v, plat)
    asset = release["assets"].get(name)
    sha = release["sums"].get(name)
    if not asset or not sha:
        log.warning("update: la release %s no trae %s con su SHA-256", latest_v, name)
        return off
    return {
        "available": True,
        "current": current,
        "latest": latest_v,
        "notes_url": release["notes_url"],
        "asset": {"url": asset["url"], "sha256": sha, "size": asset["size"]},
    }


def latest(client: httpx.Client | None = None, *, now: float | None = None) -> dict | None:
    """Ultima release, de la cache en disco si aun vale (CHECK_INTERVAL).

    {"version", "notes_url", "assets": {nombre: {"url", "size"}},
    "sums": {nombre: sha256}} o None si no se pudo saber.
    """
    now = time.time() if now is None else now
    with _lock:
        cached = _read_cache()
        known = cached.get("release") if cached is not None else None
        if cached is not None:
            ttl = FAIL_INTERVAL if cached.get("failed") or known is None else CHECK_INTERVAL
            if 0 <= now - cached.get("checked_at", 0) < ttl:
                return known
        propio = client is None
        if propio:
            import httpx  # perezoso: el aviso no es del arranque
            client = httpx.Client(timeout=TIMEOUT_S, follow_redirects=True,
                                  headers={"User-Agent": USER_AGENT})
        failed = False
        try:
            release = _fetch(client)
        except Exception as exc:
            log.info("update: no se pudo consultar GitHub: %s", exc)
            release, failed = known, True
        finally:
            if propio:
                client.close()
        _write_cache({"checked_at": now, "release": release, "failed": failed})
        return release


def _fetch(client: httpx.Client) -> dict | None:
    resp = client.get(API_URL, headers={"Accept": "application/vnd.github+json"})
    resp.raise_for_status()
    data = resp.json()
    tag = data.get("tag_name") or ""
    if not _parse(tag) or not tag.startswith("v"):
        return None
    assets = {}
    for a in data.get("assets") or []:
        url = a.get("browser_download_url") or ""
        if url.startswith(DOWNLOAD_PREFIX) and isinstance(a.get("size"), int):
            assets[a.get("name")] = {"url": url, "size": a["size"]}
    sums = {}
    if SUMS_NAME in assets:
        r = client.get(assets.pop(SUMS_NAME)["url"])
        r.raise_for_status()
        if len(r.content) <= MAX_SUMS_BYTES:
            for line in r.text.splitlines():
                m = _SUM_LINE.match(line.strip())
                if m:
                    sums[m.group(2).lstrip("./")] = m.group(1).lower()
    return {
        "version": tag[1:],
        "notes_url": data.get("html_url") or f"https://github.com/{REPO}/releases/tag/{tag}",
        "assets": assets,
        "sums": sums,
    }


def _read_cache() -> dict | None:
    try:
        data = json.loads(cache_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _write_cache(data: dict) -> None:
    path = cache_path()
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(data), encoding="utf-8")
        os.replace(tmp, path)
    except OSError as exc:
        log.info("update: no se pudo guardar la cache: %s", exc)
