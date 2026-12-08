#!/usr/bin/env python3
"""Arranca la app con una biblioteca de prueba, navega, mide y saca capturas.

Con una sola orden levanta el backend con datos falsos, abre una pantalla en
Playwright, comprueba que de verdad se ve, mide selectores y guarda capturas.
Al salir (tambien si falla o con Ctrl+C) para el backend y borra todo lo temporal.

Ejemplos:
  python scripts/dev/app-check.py --pantalla lista --crear-lista Verano --anchos 1100,1440 --selector ".srow"
  python scripts/dev/app-check.py --pantalla album --tema oscuro --anchos 1280
  python scripts/dev/app-check.py --pantalla biblioteca --anchos 390,1280 --salida ./capturas
  python scripts/dev/app-check.py --pantalla inicio --dist frontend/dist --count 60

Selectores utiles: ".srow" (filas de canciones), ".srow__t" (sus titulos).

Usa un Python con Playwright (el .venv del repo):
  pip install playwright && playwright install chromium
"""
from __future__ import annotations

import argparse
import contextlib
import json
import os
import re
import secrets
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
READY_RE = re.compile(r"^SPITIFO_READY port=(\d+)\r?\n", re.MULTILINE)
DEFAULT_WIDTHS = "1100,1440"
DEFAULT_TIMEOUT = 120.0
SCREEN_TIMEOUT = 20.0
ERROR_PAGES = ("unauthorized", "not found")


def _on_rm_error(func, path, exc_info):
    # Windows no borra los archivos de solo lectura.
    os.chmod(path, stat.S_IWRITE)
    func(path)


def rmtree(path: Path, attempts: int = 20) -> None:
    # En Windows el backend recien matado puede tardar en soltar sus archivos.
    for left in range(attempts - 1, -1, -1):
        try:
            shutil.rmtree(path, onerror=_on_rm_error)
            return
        except FileNotFoundError:
            return
        except OSError as exc:
            if not left:
                print(f"app-check: no se pudo borrar {path}: {exc}", file=sys.stderr)
                return
            time.sleep(0.25)


@contextlib.contextmanager
def work_dir():
    """Una sola carpeta temporal para todo lo que crea una ejecucion.

    Tambien lo de Playwright: su driver hereda el entorno y, si Ctrl+C lo mata,
    deja sus carpetas dentro y no en el temporal del sistema.
    """
    path = Path(tempfile.mkdtemp(prefix="app-check-"))
    names = ("TEMP", "TMP", "TMPDIR")
    before = {name: os.environ.get(name) for name in names}
    try:
        (path / "temp").mkdir()
        os.environ.update(dict.fromkeys(names, str(path / "temp")))
        yield path
    finally:
        for name, value in before.items():
            if value is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = value
        rmtree(path)


def child_env(work: Path, **extra: str) -> dict[str, str]:
    """Entorno de la semilla y el backend: nada se escribe fuera de `work`.

    Sin esto el backend crea %TEMP%\\spitifo al importarse y usa la cache real
    del usuario.
    """
    temp = str(work / "temp")
    env = {**os.environ,
           "TEMP": temp, "TMP": temp, "TMPDIR": temp,
           "SPITIFO_TEMP_DIR": str(work / "temp" / "spitifo"),
           "SPITIFO_DATA_DIR": str(work / "data"),
           "SPITIFO_CACHE_DIR": str(work / "cache"),
           "SPITIFO_LIBRARY": str(work / "library"),
           "SPITIFO_YTDLP_AUTOUPDATE": "0",
           "PYTHONIOENCODING": "utf-8"}
    # Lo que el usuario tenga puesto para su app real no vale aqui.
    for name in ("SPITIFO_STORAGE", "SPITIFO_YTDLP_DIR", "SPITIFO_HOST"):
        env.pop(name, None)
    env.update(extra)
    return env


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
                   help="crea una lista con ese nombre y 12 canciones "
                        "(con --pantalla lista, 'Verano' si se omite)")
    p.add_argument("--selector", action="append", default=[], metavar="CSS",
                   help="selector CSS a medir, repetible (p. ej. \".srow\": las filas "
                        "de canciones)")
    p.add_argument("--pulsar", action="append", default=[], metavar="BOTON",
                   help="antes de la captura, pulsa el boton con ese nombre accesible, "
                        "repetible y en orden (p. ej. \"Seleccionar\")")
    p.add_argument("--anchos", default=DEFAULT_WIDTHS,
                   help=f"anchos de ventana separados por coma (default: {DEFAULT_WIDTHS})")
    p.add_argument("--tema", choices=["claro", "oscuro"],
                   help="tema de la app")
    p.add_argument("--salida", type=Path,
                   help="carpeta para las capturas (default: ./app-check-<fecha>)")
    p.add_argument("--dist", type=Path,
                   help="carpeta del frontend ya compilado (omite la compilacion)")
    p.add_argument("--count", type=int, default=40, help="canciones a sembrar (default: 40)")
    p.add_argument("--folders", type=int, default=8,
                   help="carpetas a sembrar, un artista y un album cada una (default: 8)")
    p.add_argument("--thumbs", type=int, default=0, help="portadas a generar (default: 0)")
    p.add_argument("--verdicts", action="store_true", help="sembrar veredictos")
    p.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT,
                   help=f"tope de espera del backend en segundos (default: {int(DEFAULT_TIMEOUT)})")
    p.add_argument("--python", default=None,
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
    except (OSError, subprocess.CalledProcessError):
        pass
    for venv in candidates:
        for exe in (venv / "Scripts" / "python.exe", venv / "bin" / "python"):
            if exe.is_file():
                return str(exe)
    return sys.executable


def seed_library(work: Path, *, count: int, folders: int, thumbs: int, verdicts: bool,
                 python: str) -> None:
    script = ROOT / "scripts" / "perf" / "seed_library.py"
    cmd = [python, str(script), str(work / "library"), "--count", str(count),
           "--folders", str(folders)]
    if thumbs:
        cmd += ["--thumbs", str(thumbs)]
    if verdicts:
        cmd += ["--verdicts"]
    res = subprocess.run(cmd, cwd=ROOT, env=child_env(work), capture_output=True, text=True)
    if res.returncode != 0:
        msg = (res.stderr or res.stdout or "").strip()
        raise RuntimeError(f"no se pudo sembrar la biblioteca: {msg}")


def _with_album_tag(mp3: bytes, album: str, number: int) -> bytes:
    """El MP3 con una etiqueta ID3v2.3 de album y pista en lugar de la que traiga."""
    if mp3[:3] == b"ID3":
        size = 0
        for byte in mp3[6:10]:
            size = (size << 7) | byte
        mp3 = mp3[10 + size:]
    frames = b""
    for name, text in (("TALB", album), ("TRCK", str(number))):
        data = b"\x00" + text.encode("latin-1")
        frames += name.encode() + len(data).to_bytes(4, "big") + b"\x00\x00" + data
    length = bytes((len(frames) >> shift) & 0x7F for shift in (21, 14, 7, 0))
    return b"ID3\x03\x00\x00" + length + frames + mp3


def add_albums(library: Path) -> None:
    """La semilla de rendimiento no etiqueta albumes: uno por carpeta."""
    sizes: dict[str, int] = {}
    for folder in sorted(p for p in library.iterdir() if p.is_dir() and p.name != ".spitifo"):
        album = f"Disco {folder.name.split()[-1]}"
        for number, track in enumerate(sorted(folder.glob("*.mp3")), 1):
            track.write_bytes(_with_album_tag(track.read_bytes(), album, number))
            sizes[f"{folder.name}/{track.name}"] = track.stat().st_size
    # Los veredictos solo valen si el tamano coincide con el del archivo.
    for shard in library.glob(".spitifo/fileinfo-*.json"):
        data = json.loads(shard.read_text(encoding="utf-8"))
        for key, record in data["files"].items():
            record["bytes"] = sizes.get(key, record["bytes"])
        shard.write_text(json.dumps(data), encoding="utf-8")


def build_frontend() -> Path:
    frontend = ROOT / "frontend"
    npm = "npm.cmd" if os.name == "nt" else "npm"
    # La salida de npm va a stderr: stdout es solo el JSON del resultado.
    res = subprocess.run([npm, "run", "build"], cwd=frontend, stdout=sys.stderr)
    if res.returncode != 0:
        raise RuntimeError("fallo la compilacion del frontend (npm run build)")
    return frontend / "dist"


def wait_ready(proc: subprocess.Popen, out_log: Path, err_log: Path, timeout: float) -> int:
    deadline = time.monotonic() + timeout
    while True:
        exited = proc.poll()
        match = READY_RE.search(out_log.read_text(encoding="utf-8", errors="replace"))
        if match:
            return int(match[1])
        if exited is not None or time.monotonic() > deadline:
            why = (f"salio con codigo {exited}" if exited is not None
                   else f"no quedo listo en {timeout:.0f}s")
            tail = err_log.read_text(encoding="utf-8", errors="replace")[-1000:]
            raise RuntimeError(f"el backend {why}.\n{tail}")
        time.sleep(0.05)


@contextlib.contextmanager
def backend(*, python: str, work: Path, dist: Path, token: str, timeout: float):
    """El backend en marcha: entrega su URL y lo para al salir.

    La salida va a archivos, no a tuberias: no se llenan ni piden hilos.
    """
    out_log, err_log = work / "backend.out", work / "backend.err"
    env = child_env(work, SPITIFO_PORT="0", SPITIFO_FRONTEND_DIST=str(dist),
                    SPITIFO_TOKEN=token, YTDLP_ENABLED="1")
    with out_log.open("wb") as out, err_log.open("wb") as err:
        proc = subprocess.Popen([python, "-m", "backend.app"], env=env, cwd=ROOT,
                                stdin=subprocess.DEVNULL, stdout=out, stderr=err)
        try:
            yield f"http://127.0.0.1:{wait_ready(proc, out_log, err_log, timeout)}"
        finally:
            proc.kill()
            proc.wait(timeout=10)


def api(base_url: str, token: str, path: str, payload: dict | None = None):
    req = urllib.request.Request(
        base_url + path,
        data=None if payload is None else json.dumps(payload).encode("utf-8"),
        headers={"X-Spitifo-Token": token, "Content-Type": "application/json"},
        method="GET" if payload is None else "PUT",
    )
    with urllib.request.urlopen(req, timeout=120) as resp:
        return json.loads(resp.read().decode("utf-8"))


def create_playlist(base_url: str, token: str, name: str) -> str:
    keys = [f["key"] for f in api(base_url, token, "/api/library")["files"][:12]]
    if not keys:
        raise RuntimeError("la biblioteca sembrada no devolvio canciones")
    safe = "".join(ch if ch.isascii() and ch.isalnum() else "-" for ch in name.lower())
    playlist_id = f"appcheck-{safe.strip('-') or 'lista'}"
    api(base_url, token, f"/api/playlists/{playlist_id}", {
        "name": name, "keys": keys, "description": "", "cover_key": "",
        "folder_id": "", "is_folder": False,
    })
    return playlist_id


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
        return f"/?view=library&page=list:{urllib.parse.quote(playlist_id)}"
    if screen == "album":
        # "Ver todo: Albumes"; desde ahi se abre la primera tarjeta.
        return "/?view=library&page=all:albums"
    raise RuntimeError(f"pantalla desconocida: {screen}")


def page_problem(status: int | None, body: str) -> str | None:
    """Por que lo cargado no es la app, o None. `body` es el texto de la pagina."""
    text = body.strip()
    # Solo la pagina entera: una cancion puede llamarse "Not Found".
    short = text.lower()
    if len(short) < 80 and any(word in short for word in ERROR_PAGES):
        return f"la pagina dice «{text}»" + (f" (HTTP {status})" if status else "")
    if status and status >= 400:
        return f"HTTP {status}: {text[:200]}"
    return None


def _goto(page, url: str, timeout_ms: int) -> None:
    response = page.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)
    problem = page_problem(response.status if response else None,
                           page.locator("body").inner_text())
    if problem:
        # Sin el token en el mensaje.
        raise RuntimeError(f"no cargo {url.split('?token=')[0]}: {problem}")


def _expect(page, locator, what: str) -> None:
    try:
        locator.first.wait_for(state="visible", timeout=SCREEN_TIMEOUT * 1000)
    except Exception as exc:
        body = page.locator("body").inner_text()
        problem = page_problem(None, body) or f"se ve: {' '.join(body.split())[:200]!r}"
        raise RuntimeError(f"no aparece {what}; {problem}") from exc


def _expect_songs(page, title: str) -> None:
    _expect(page, page.get_by_role("heading", level=1, name=title, exact=True),
            f"el titulo «{title}»")
    _expect(page, page.locator(".srow:visible"), f"ninguna cancion de «{title}»")


def show_screen(page, base_url: str, screen: str, playlist: tuple[str, str] | None,
                timeout_ms: int) -> None:
    """Navega a la pantalla y no vuelve hasta que se ve algo propio de ella."""
    _goto(page, base_url + screen_url(screen, playlist and playlist[1]), timeout_ms)
    if screen == "inicio":
        _expect(page, page.locator(".hm__greet:visible"), "el saludo de Inicio")
    elif screen == "biblioteca":
        _expect(page, page.locator(".allsongs:visible"), "«Todas tus canciones»")
    elif screen == "buscar":
        _expect(page, page.locator('[aria-label="Cómo buscar"]:visible'), "Buscar")
        _expect(page, page.locator('[aria-label="Qué quieres escuchar"]:visible'),
                "la caja de busqueda")
    elif screen == "lista":
        _expect_songs(page, playlist[0])
    else:
        card = page.locator('[aria-label^="Abrir álbum "]:visible')
        _expect(page, card, "ninguna tarjeta de album")
        label = card.first.get_attribute("aria-label")
        card.first.click()
        _expect_songs(page, label.removeprefix("Abrir álbum ").rsplit(", ", 1)[0])


def _require_playwright():
    try:
        from playwright.sync_api import sync_playwright  # type: ignore
    except ImportError as exc:
        raise RuntimeError(
            "Playwright no esta instalado. Instalalo con:\n"
            "  pip install playwright && playwright install chromium") from exc
    return sync_playwright


def theme_script(theme: str) -> str:
    # Playwright ejecuta el texto tal cual, antes que la app: index.html lee la clave.
    value = "dark" if theme == "oscuro" else "light"
    return f"localStorage.setItem('spitifo-theme', {json.dumps(value)});"


def _measure(page, selectors: list[str]) -> list[dict]:
    measures = []
    for sel in selectors:
        items = page.evaluate(
            """(selector) => Array.from(document.querySelectorAll(selector)).map((el) => {
                const r = el.getBoundingClientRect();
                const px = (n) => Math.round(n * 100) / 100;
                return {
                    selector,
                    text: (el.innerText || el.textContent || '').trim().slice(0, 80),
                    width: px(r.width), height: px(r.height), x: px(r.x), y: px(r.y),
                };
            })""",
            sel,
        )
        measures.extend(items or [{"selector": sel, "found": False}])
    return measures


def navigate_and_capture(*, base_url: str, token: str, screen: str,
                         playlist: tuple[str, str] | None, selectors: list[str],
                         widths: list[int], theme: str | None, output_dir: Path,
                         timeout: float, clicks: list[str] = ()) -> list[dict]:
    sync_playwright = _require_playwright()
    timeout_ms = int(timeout * 1000)
    captures = []
    output_dir.mkdir(parents=True, exist_ok=True)

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        try:
            for width in widths:
                context = browser.new_context(viewport={"width": width, "height": 900})
                if theme:
                    context.add_init_script(theme_script(theme))
                page = context.new_page()
                page.set_default_timeout(timeout_ms)
                # Como el shell: la primera carga lleva el token y deja la cookie.
                _goto(page, f"{base_url}/?token={token}", timeout_ms)
                show_screen(page, base_url, screen, playlist, timeout_ms)
                try:
                    page.wait_for_load_state("networkidle", timeout=15000)
                except Exception:
                    pass
                page.wait_for_timeout(1000)  # las animaciones de entrada
                for name in clicks:
                    button = page.get_by_role("button", name=name).first
                    try:
                        button.click(timeout=min(timeout_ms, 10000))
                    except Exception as exc:
                        raise RuntimeError(f"no encuentro el boton «{name}» en {page.url}") from exc
                    page.wait_for_timeout(500)

                shot = output_dir / f"{screen}-{width}.png"
                page.screenshot(path=str(shot))
                entry = {"width": width, "screenshot": str(shot), "url": page.url}
                if selectors:
                    entry["selectors"] = _measure(page, selectors)
                captures.append(entry)
                context.close()
        finally:
            browser.close()
    return captures


def run(args: argparse.Namespace) -> dict:
    widths = parse_widths(args.anchos)
    out_dir = (args.salida or Path.cwd() / f"app-check-{datetime.now():%Y%m%d-%H%M%S}").resolve()
    python = args.python or default_python()
    dist = args.dist.resolve() if args.dist else None
    if dist and not dist.is_dir():
        raise RuntimeError(f"no existe la carpeta --dist: {dist}")

    with work_dir() as work:
        seed_library(work, count=args.count, folders=args.folders,
                     thumbs=args.thumbs, verdicts=args.verdicts, python=python)
        add_albums(work / "library")
        dist = dist or build_frontend()
        token = secrets.token_hex(16)

        with backend(python=python, work=work, dist=dist, token=token,
                     timeout=args.timeout) as base_url:
            name = args.crear_lista or ("Verano" if args.pantalla == "lista" else None)
            playlist = (name, create_playlist(base_url, token, name)) if name else None
            captures = navigate_and_capture(
                base_url=base_url, token=token, screen=args.pantalla, playlist=playlist,
                selectors=args.selector, widths=widths, theme=args.tema,
                output_dir=out_dir, timeout=args.timeout, clicks=args.pulsar,
            )
    return {
        "screen": args.pantalla,
        "playlist": {"name": playlist[0], "id": playlist[1]} if playlist else None,
        "output_dir": str(out_dir),
        "captures": captures,
    }


def _interrupt(signum, frame):
    # Como Ctrl+C: la excepcion recorre los `finally` y se limpia todo.
    raise KeyboardInterrupt


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    for name in ("SIGTERM", "SIGBREAK"):
        if hasattr(signal, name):
            signal.signal(getattr(signal, name), _interrupt)
    try:
        result = run(args)
    except KeyboardInterrupt:
        print("app-check: interrumpido", file=sys.stderr)
        return 130
    except Exception as exc:
        print(f"app-check: error: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
