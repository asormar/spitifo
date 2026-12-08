#!/usr/bin/env python3
"""Arranca la app con una biblioteca de prueba, navega, mide y saca capturas.

Con una sola orden deja la app corriendo con datos falsos, abre una pantalla en
Playwright, mide selectores y guarda capturas. Al salir (tambien si falla o con
Ctrl+C) para el backend y borra la biblioteca y los datos temporales.

Ejemplos:
  python scripts/dev/app-check.py --pantalla lista --crear-lista Verano --anchos 1100,1440
  python scripts/dev/app-check.py --pantalla biblioteca --selector ".nav" --selector ".card"
  python scripts/dev/app-check.py --pantalla inicio --tema oscuro --salida ./capturas
  python scripts/dev/app-check.py --pantalla album --dist frontend/dist --count 60

Requiere Playwright (Python) y Chromium:
  pip install playwright && playwright install chromium
"""
from __future__ import annotations

import argparse
import atexit
import json
import os
import secrets
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
READY = "SPITIFO_READY port="
DEFAULT_WIDTHS = "1100,1440"
DEFAULT_TIMEOUT = 120.0


def _on_rm_error(func, path, exc_info):
    # Windows marca archivos como solo lectura; hay que quitar el atributo.
    try:
        os.chmod(path, stat.S_IWRITE)
    except OSError:
        pass
    func(path)


def rmtree(path: Path) -> None:
    if path.exists():
        shutil.rmtree(path, onerror=_on_rm_error)


class Cleanup:
    def __init__(self) -> None:
        self._fns: list = []
        self._done = False

    def add(self, fn) -> None:
        self._fns.append(fn)

    def run(self) -> None:
        if self._done:
            return
        self._done = True
        errors: list[str] = []
        for fn in reversed(self._fns):
            try:
                fn()
            except Exception as exc:  # pragma: no cover - best effort
                errors.append(str(exc))
        if errors:
            print("app-check: avisos al limpiar: " + " | ".join(errors), file=sys.stderr)


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def parse_widths(raw: str) -> list[int]:
    widths: list[int] = []
    for part in raw.split(","):
        part = part.strip()
        if not part:
            continue
        w = int(part)
        if w <= 0:
            raise ValueError(f"ancho invalido: {part!r}")
        widths.append(w)
    if not widths:
        raise ValueError("indica al menos un ancho")
    return widths


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="app-check.py",
        description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    p.add_argument("--pantalla", required=True,
                   choices=["inicio", "biblioteca", "lista", "album", "buscar"],
                   help="pantalla a abrir")
    p.add_argument("--crear-lista", metavar="NOMBRE",
                   help="crea una lista con ese nombre y canciones sembradas")
    p.add_argument("--selector", action="append", default=[], metavar="CSS",
                   help="selector CSS a medir (repetible)")
    p.add_argument("--anchos", default=DEFAULT_WIDTHS,
                   help=f"anchos de ventana separados por coma (default: {DEFAULT_WIDTHS})")
    p.add_argument("--tema", choices=["claro", "oscuro"],
                   help="tema de la app")
    p.add_argument("--salida", type=Path,
                   help="carpeta para las capturas (default: ./app-check-<fecha>)")
    p.add_argument("--dist", type=Path,
                   help="carpeta del frontend ya compilado (omite la compilacion)")
    p.add_argument("--count", type=int, default=40, help="canciones a sembrar (default: 40)")
    p.add_argument("--folders", type=int, default=8, help="carpetas a sembrar (default: 8)")
    p.add_argument("--thumbs", type=int, default=0, help="portadas a generar (default: 0)")
    p.add_argument("--verdicts", action="store_true", help="sembrar veredictos")
    p.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT,
                   help=f"tope de espera del backend en segundos (default: {int(DEFAULT_TIMEOUT)})")
    p.add_argument("--python", default=default_python(),
                   help="interprete para arrancar el backend (default: el .venv del repo, "
                        "o el actual si no hay)")
    return p


def default_python() -> str:
    """El .venv del checkout principal: los worktrees no tienen el suyo."""
    candidates = [ROOT / ".venv"]
    try:
        common = subprocess.run(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"],
                                cwd=ROOT, capture_output=True, text=True, check=True).stdout.strip()
        candidates.append(Path(common).parent / ".venv")
    except Exception:
        pass
    for venv in candidates:
        for exe in (venv / "Scripts" / "python.exe", venv / "bin" / "python"):
            if exe.is_file():
                return str(exe)
    return sys.executable


def default_output_dir() -> Path:
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    return Path.cwd() / f"app-check-{stamp}"


def seed_library(seed_dir: Path, *, count: int, folders: int, thumbs: int, verdicts: bool,
                 python: str) -> None:
    script = ROOT / "scripts" / "perf" / "seed_library.py"
    cmd = [python, str(script), str(seed_dir), "--count", str(count),
           "--folders", str(folders)]
    if thumbs:
        cmd += ["--thumbs", str(thumbs)]
    if verdicts:
        cmd += ["--verdicts"]
    res = subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True)
    if res.returncode != 0:
        msg = (res.stderr or res.stdout or "").strip()
        raise RuntimeError(f"no se pudo sembrar la biblioteca: {msg}")


def build_frontend() -> Path:
    frontend = ROOT / "frontend"
    npm = "npm.cmd" if os.name == "nt" else "npm"
    res = subprocess.run([npm, "run", "build"], cwd=frontend)
    if res.returncode != 0:
        raise RuntimeError("fallo la compilacion del frontend (npm run build)")
    dist = frontend / "dist"
    if not dist.is_dir():
        raise RuntimeError(f"no existe el dist tras compilar: {dist}")
    return dist


def start_backend(*, python: str, library: Path, data_dir: Path, dist: Path,
                  token: str) -> subprocess.Popen:
    env = {**os.environ,
           "SPITIFO_PORT": "0",
           "SPITIFO_LIBRARY": str(library),
           "SPITIFO_DATA_DIR": str(data_dir),
           "SPITIFO_FRONTEND_DIST": str(dist),
           "SPITIFO_TOKEN": token,
           "YTDLP_ENABLED": "1",
           "PYTHONIOENCODING": "utf-8"}
    cmd = [python, "-m", "backend.app"]
    return subprocess.Popen(
        cmd, env=env, cwd=ROOT,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True, encoding="utf-8", errors="replace",
    )


def wait_ready(proc: subprocess.Popen, timeout: float) -> int:
    deadline = time.time() + timeout
    lines: list[str] = []

    def drain(stream, sink):
        for line in stream:
            sink.append(line)

    t_err = threading.Thread(target=drain, args=(proc.stderr, lines), daemon=True)
    t_err.start()
    assert proc.stdout is not None
    while time.time() < deadline:
        if proc.poll() is not None:
            err = "".join(lines)[-1000:]
            raise RuntimeError(
                f"el backend salio con codigo {proc.returncode} antes de quedar listo.\n{err}")
        line = proc.stdout.readline()
        if not line:
            time.sleep(0.05)
            continue
        if line.startswith(READY):
            port = int(line[len(READY):].strip())
            threading.Thread(target=lambda: [None for _ in proc.stdout], daemon=True).start()
            return port
    proc.kill()
    proc.wait()
    err = "".join(lines)[-1000:]
    raise RuntimeError(f"el backend no quedo listo en {timeout:.0f}s.\n{err}")


def http_get_json(url: str, token: str, timeout: float = 30.0):
    req = urllib.request.Request(url, headers={"X-Spitifo-Token": token})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def wait_http(url: str, token: str, timeout: float) -> None:
    deadline = time.time() + timeout
    last_err = None
    while time.time() < deadline:
        try:
            req = urllib.request.Request(url, headers={"X-Spitifo-Token": token})
            with urllib.request.urlopen(req, timeout=10) as resp:
                resp.read()
            return
        except Exception as exc:
            last_err = exc
            time.sleep(0.2)
    raise RuntimeError(f"el backend no respondio en {url} dentro de {timeout:.0f}s: {last_err}")


def list_track_keys(base_url: str, token: str) -> list[str]:
    data = http_get_json(f"{base_url}/api/library", token, timeout=120.0)
    if "rows" in data and "fields" in data:
        fields = data["fields"]
        rows = data["rows"]
        idx = fields.index("key") if "key" in fields else 0
        return [row[idx] for row in rows if row]
    files = data.get("files") or []
    return [f["key"] for f in files if f.get("key")]


def create_playlist(base_url: str, token: str, name: str, keys: list[str]) -> dict:
    safe = "".join(ch.lower() if ch.isalnum() else "-" for ch in name).strip("-") or "lista"
    playlist_id = f"appcheck-{safe}"
    payload = {
        "name": name,
        "keys": keys,
        "description": "",
        "cover_key": keys[0] if keys else "",
        "folder_id": "",
        "is_folder": False,
    }
    body = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        f"{base_url}/api/playlists/{playlist_id}",
        data=body,
        headers={"X-Spitifo-Token": token, "Content-Type": "application/json"},
        method="PUT",
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.loads(resp.read().decode("utf-8"))


def playlist_url(playlist_id: str) -> str:
    return f"/?view=library&page=list:{playlist_id}"


def screen_url(screen: str, playlist_id: str | None = None) -> str:
    if screen == "inicio":
        return "/"
    if screen == "biblioteca":
        return "/?view=library"
    if screen == "buscar":
        return "/?view=search"
    if screen == "lista":
        if not playlist_id:
            raise RuntimeError("falta el id de la lista para abrir la pantalla lista")
        return playlist_url(playlist_id)
    if screen == "album":
        # se resuelve navegando en la UI; empezamos en biblioteca
        return "/?view=library"
    raise RuntimeError(f"pantalla desconocida: {screen}")


def _require_playwright():
    try:
        from playwright.sync_api import sync_playwright  # type: ignore
    except Exception:
        print(
            "Playwright no esta instalado. Instalalo con:\n"
            "  pip install playwright && playwright install chromium",
            file=sys.stderr,
        )
        raise SystemExit(2)
    return sync_playwright


def _apply_theme_script(theme: str) -> str:
    # se ejecuta antes de que cargue la app
    value = "dark" if theme == "oscuro" else "light"
    return """
    () => {
      const t = %s;
      try { localStorage.setItem('spitifo-theme', t); } catch (e) {}
      document.documentElement.setAttribute('data-theme', t);
      window.__APP_CHECK_THEME__ = t;
    }
    """ % json.dumps(value)


def _measure(page, selectors: list[str]) -> list[dict]:
    measures = []
    for sel in selectors:
        items = page.evaluate(
            """(selector) => Array.from(document.querySelectorAll(selector)).map((el) => {
                const r = el.getBoundingClientRect();
                return {
                    selector,
                    text: (el.innerText || el.textContent || '').trim().slice(0, 80),
                    width: Math.round(r.width * 100) / 100,
                    height: Math.round(r.height * 100) / 100,
                    x: Math.round(r.x * 100) / 100,
                    y: Math.round(r.y * 100) / 100,
                };
            })""",
            sel,
        )
        if items:
            measures.extend(items)
        else:
            measures.append({"selector": sel, "found": False})
    return measures


def _open_album(page, base_url: str, timeout_ms: int) -> None:
    # Abre el primer album de Tu biblioteca por su tarjeta (AlbumCard en
    # listen/cards.jsx lleva aria-label "Abrir álbum <nombre>, <artista>").
    page.goto(base_url + "/?view=library", wait_until="domcontentloaded", timeout=timeout_ms)
    card = page.locator('[aria-label^="Abrir álbum"]').first
    try:
        card.wait_for(state="visible", timeout=min(timeout_ms, 15000))
    except Exception as exc:
        raise RuntimeError(
            "no hay ninguna tarjeta de álbum en Tu biblioteca "
            "([aria-label^='Abrir álbum']); ¿ha cambiado AlbumCard?") from exc
    card.click()
    page.wait_for_url("**page=album*", timeout=min(timeout_ms, 15000))


def navigate_and_capture(*, base_url: str, screen: str, playlist_id: str | None,
                         selectors: list[str], widths: list[int], theme: str | None,
                         output_dir: Path, timeout: float) -> dict:
    sync_playwright = _require_playwright()
    timeout_ms = int(timeout * 1000)
    results = {"screen": screen, "widths": [], "screenshots": [], "measures": []}
    output_dir.mkdir(parents=True, exist_ok=True)

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        try:
            for width in widths:
                context = browser.new_context(viewport={"width": width, "height": 900})
                if theme:
                    context.add_init_script(_apply_theme_script(theme))
                page = context.new_page()
                page.set_default_timeout(timeout_ms)

                if screen == "album":
                    _open_album(page, base_url, timeout_ms)
                else:
                    url = base_url + screen_url(screen, playlist_id)
                    page.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)

                # esperar a que la app tenga algo visible
                try:
                    page.wait_for_load_state("networkidle", timeout=min(timeout_ms, 15000))
                except Exception:
                    pass
                page.wait_for_timeout(1000)

                shot_name = f"{screen}-{width}.png"
                shot_path = output_dir / shot_name
                page.screenshot(path=str(shot_path), full_page=False)

                entry = {
                    "width": width,
                    "screenshot": str(shot_path),
                    "url": page.url,
                    "title": page.title(),
                }
                if selectors:
                    entry["selectors"] = _measure(page, selectors)
                results["widths"].append(width)
                results["screenshots"].append(str(shot_path))
                results["measures"].append(entry)
                context.close()
        finally:
            browser.close()
    return results


def run(args: argparse.Namespace) -> dict:
    widths = parse_widths(args.anchos)
    out_dir = args.salida or default_output_dir()
    cleanup = Cleanup()
    atexit.register(cleanup.run)

    def _sig_handler(signum, frame):
        cleanup.run()
        raise SystemExit(1)

    old_int = signal.getsignal(signal.SIGINT)
    old_term = None
    try:
        signal.signal(signal.SIGINT, _sig_handler)
    except Exception:
        pass
    if hasattr(signal, "SIGTERM"):
        old_term = signal.getsignal(signal.SIGTERM)
        try:
            signal.signal(signal.SIGTERM, _sig_handler)
        except Exception:
            pass

    proc = None
    try:
        library_dir = Path(tempfile.mkdtemp(prefix="app-check-lib-"))
        cleanup.add(lambda p=library_dir: rmtree(p))
        data_dir = Path(tempfile.mkdtemp(prefix="app-check-data-"))
        cleanup.add(lambda p=data_dir: rmtree(p))

        seed_library(library_dir, count=args.count, folders=args.folders,
                     thumbs=args.thumbs, verdicts=args.verdicts, python=args.python)

        if args.dist:
            dist = args.dist.resolve()
            if not dist.is_dir():
                raise RuntimeError(f"no existe la carpeta --dist: {dist}")
        else:
            dist = build_frontend()

        token = secrets.token_hex(16)
        proc = start_backend(python=args.python, library=library_dir,
                             data_dir=data_dir, dist=dist, token=token)

        def _stop_proc():
            if proc.poll() is None:
                proc.kill()
                try:
                    proc.wait(timeout=5)
                except Exception:
                    pass

        cleanup.add(_stop_proc)

        port = wait_ready(proc, args.timeout)
        base_url = f"http://127.0.0.1:{port}"
        wait_http(base_url + "/", token, min(args.timeout, 30.0))

        playlist_name = args.crear_lista
        if args.pantalla == "lista" and not playlist_name:
            playlist_name = "Verano"
        playlist_id = None
        if playlist_name:
            keys = list_track_keys(base_url, token)
            if not keys:
                raise RuntimeError("la biblioteca sembrada no devolvio canciones")
            chosen = keys[: max(1, min(12, len(keys)))]
            created = create_playlist(base_url, token, playlist_name, chosen)
            playlist_id = created.get("id") or f"appcheck-{''.join(ch.lower() if ch.isalnum() else '-' for ch in playlist_name).strip('-') or 'lista'}"

        result = navigate_and_capture(
            base_url=base_url,
            screen=args.pantalla,
            playlist_id=playlist_id,
            selectors=args.selector,
            widths=widths,
            theme=args.tema,
            output_dir=out_dir,
            timeout=args.timeout,
        )
        result["playlist"] = {"name": playlist_name, "id": playlist_id} if playlist_name else None
        result["output_dir"] = str(out_dir)
        return result
    finally:
        cleanup.run()
        try:
            signal.signal(signal.SIGINT, old_int)
        except Exception:
            pass
        if old_term is not None:
            try:
                signal.signal(signal.SIGTERM, old_term)
            except Exception:
                pass


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        result = run(args)
    except KeyboardInterrupt:
        print("app-check: interrumpido", file=sys.stderr)
        return 130
    except SystemExit:
        raise
    except Exception as exc:
        print(f"app-check: error: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
