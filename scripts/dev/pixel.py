#!/usr/bin/env python3
"""Test the app on a USB-connected Pixel: build, inspect, tap, screenshot.

    python scripts/dev/pixel.py build
    python scripts/dev/pixel.py eval "document.title"
    python scripts/dev/pixel.py tap ".settings-button"
    python scripts/dev/pixel.py shot screenshot.png

Run it with the repo's .venv Python: the DevTools connection needs the
`websockets` package that venv already has (the stdlib has no WebSocket
client). adb is usually not on PATH, so it is looked up in the Android SDK
under the user profile (see the Pixel testing notes).

`build` copies the release signing files from the main repo into this
worktree, builds an inspectable release APK whose versionCode is above the
installed one, installs it with `adb install -r`, and then -- in a `finally`
block, so also when the build fails -- deletes the copied files and restores
every file the version bump touched. File contents of the signing files are
never printed or logged.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.request
from pathlib import Path

try:  # websockets (present in the repo .venv, pulled in by uvicorn[standard])
    from websockets.sync.client import connect as _ws_connect
except ImportError:  # a plain interpreter still loads this module
    _ws_connect = None

ROOT = Path(__file__).resolve().parents[2]
# The main checkout, where the signing files live. Worktrees do not (and must
# not) carry them; `build` copies them in and deletes the copies afterwards.
MAIN_REPO = Path(r"C:\Users\Alejandro\Desktop\PROYECTOS\spitifo")
DEVTOOLS_PORT = 9444
NO_DEVICE_MESSAGE = (
    "no device connected: connect the Pixel by USB, enable USB debugging, "
    "and make sure `adb devices` lists it as 'device'"
)
# (in the main repo) -> (in this worktree). Verified against the main repo:
# android/keystore.properties, android/local.properties, android/spitifo-release.jks.
SECRET_FILES = (
    "android/keystore.properties",
    "android/local.properties",
    "android/spitifo-release.jks",
)
GRADLE_FILE = "android/app/build.gradle.kts"


class PixelError(Exception):
    """A one-line, user-facing failure."""


def run(cmd, *, cwd=None, env=None, capture=True):
    """The single runner every command goes through (tests fake this)."""
    return subprocess.run(
        [str(c) for c in cmd],
        cwd=cwd,
        env=env,
        stdout=subprocess.PIPE if capture else None,
        stderr=subprocess.PIPE if capture else None,
    )


def _out(proc) -> str:
    out = getattr(proc, "stdout", None)
    if out is None:
        return ""
    if isinstance(out, bytes):
        return out.decode("utf-8", errors="replace")
    return str(out)


def _checked(cmd, what, *, cwd=None, env=None, capture=True):
    """Run a command; fail with a short message (never the env or secrets)."""
    try:
        proc = run(cmd, cwd=cwd, env=env, capture=capture)
    except OSError as exc:
        raise PixelError(f"could not run {cmd[0]}: {exc.strerror or exc}") from exc
    if proc.returncode != 0:
        detail = ""
        if capture:
            for line in (_out(proc) + "\n" + _out_err(proc)).splitlines():
                if line.strip():
                    detail = line.strip()
        suffix = f": {detail[:200]}" if detail else ""
        raise PixelError(f"{what} failed (exit {proc.returncode}){suffix}")
    return proc


def _out_err(proc) -> str:
    out = getattr(proc, "stderr", None)
    if out is None:
        return ""
    if isinstance(out, bytes):
        return out.decode("utf-8", errors="replace")
    return str(out)


def adb_exe() -> str:
    """$ADB, else adb on PATH, else the SDK install the testing notes name."""
    if os.environ.get("ADB"):
        return os.environ["ADB"]
    found = shutil.which("adb")
    if found:
        return found
    return str(Path.home() / "AppData" / "Local" / "Android" / "Sdk"
               / "platform-tools" / "adb.exe")


def npm_exe() -> str:
    return shutil.which("npm") or ("npm.cmd" if os.name == "nt" else "npm")


def main_repo() -> Path:
    return Path(os.environ.get("SPITIFO_MAIN_REPO") or MAIN_REPO)


def require_device() -> str:
    """Every subcommand starts here: no device, one clear line, stop."""
    try:
        proc = run([adb_exe(), "devices"])
    except OSError:
        raise PixelError(NO_DEVICE_MESSAGE) from None
    if proc.returncode == 0:
        for line in _out(proc).splitlines():
            parts = line.split()
            if len(parts) >= 2 and parts[1] == "device":
                return parts[0]
    raise PixelError(NO_DEVICE_MESSAGE)


# --------------------------------------------------------------------- build

def read_application_id() -> str:
    path = ROOT / GRADLE_FILE
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise PixelError(f"cannot read {path}: {exc.strerror or exc}") from exc
    match = re.search(r'applicationId\s*=\s*"([^"]+)"', text)
    if not match:
        raise PixelError(f"no applicationId found in {GRADLE_FILE}")
    return match.group(1)


def installed_version_code(app_id: str) -> int:
    proc = run([adb_exe(), "shell", "dumpsys", "package", app_id])
    match = re.search(r"versionCode=(\d+)", _out(proc)) if proc.returncode == 0 else None
    if match:
        return int(match.group(1))
    # The app is not installed yet (or dumpsys said nothing): bump above the
    # versionCode bundled in the tree, which `adb install -r` accepts either way.
    path = ROOT / GRADLE_FILE
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise PixelError(f"cannot read {path}: {exc.strerror or exc}") from exc
    match = re.search(r"(?m)^\s*versionCode\s*=\s*(\d+)", text)
    if not match:
        raise PixelError("could not read the installed or bundled versionCode")
    return int(match.group(1))


def next_version(installed_code: int) -> tuple[str, int]:
    """The first X.Y.Z whose versionCode (set_version.py's formula) is above.

    versionCode is major*10000 + minor*100 + patch, so decode the installed
    code and bump the patch, carrying into minor/major at 99.
    """
    major, rest = divmod(installed_code, 10000)
    minor, patch = divmod(rest, 100)
    patch += 1
    if patch > 99:
        patch = 0
        minor += 1
    if minor > 99:
        minor = 0
        major += 1
    return f"{major}.{minor}.{patch}", major * 10000 + minor * 100 + patch


def copy_secrets() -> list[Path]:
    """Copy the signing files from the main repo, only where missing here.

    Returns the destinations it actually copied: those, and only those, are
    deleted afterwards. A file that was already in the worktree is left alone.
    """
    main = main_repo()
    for rel in SECRET_FILES:
        if not (main / rel).is_file():
            raise PixelError(f"missing {rel} in the main repo ({main})")
    copied = []
    for rel in SECRET_FILES:
        src = main / rel
        dst = ROOT / rel
        if dst.exists():
            continue
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src, dst)
        copied.append(dst)
    return copied


def cleanup_after_build(copied: list[Path]) -> bool:
    """Delete the copied signing files, then undo the version bump.

    Returns True when something could not be cleaned up. File contents are
    never read here, let alone printed.
    """
    failed = False
    for path in copied:
        try:
            path.unlink(missing_ok=True)
        except OSError:
            failed = True
    try:
        proc = run(["git", "checkout", "--", GRADLE_FILE, "desktop/"], cwd=ROOT)
        failed = failed or proc.returncode != 0
    except OSError:
        failed = True
    return failed


def build_env() -> dict[str, str]:
    """The env vars the Android testing notes name, unless already set."""
    env = dict(os.environ)
    env.setdefault("ANDROID_HOME",
                   str(Path.home() / "AppData" / "Local" / "Android" / "Sdk"))
    env.setdefault("SPITIFO_BUILD_PYTHON",
                   str(Path.home() / "AppData" / "Local" / "Programs"
                       / "Python" / "Python312" / "python.exe"))
    return env


def gradle_cmd() -> list[str]:
    exe = ROOT / "android" / ("gradlew.bat" if os.name == "nt" else "gradlew")
    return [str(exe), "assembleRelease", "-Pspitifo.inspectable=true"]


def cmd_build() -> int:
    copied: list[Path] = []
    cleanup_failed = False
    try:
        app_id = read_application_id()
        installed = installed_version_code(app_id)
        version, code = next_version(installed)
        copied = copy_secrets()
        _checked([sys.executable, str(ROOT / "scripts" / "set_version.py"), version],
                 "set_version", cwd=ROOT, capture=False)
        if not (ROOT / "frontend" / "dist").is_dir():
            frontend = ROOT / "frontend"
            _checked([npm_exe(), "ci"], "npm ci", cwd=frontend, capture=False)
            _checked([npm_exe(), "run", "build"], "npm run build",
                     cwd=frontend, capture=False)
        android = ROOT / "android"
        _checked(gradle_cmd(), "gradle assembleRelease", cwd=android,
                 env=build_env(), capture=False)
        apk = android / "app" / "build" / "outputs" / "apk" / "release" / "app-release.apk"
        if not apk.is_file():
            raise PixelError(f"gradle finished but the APK is missing: {apk}")
        _checked([adb_exe(), "install", "-r", str(apk)], "adb install")
        print(f"installed {apk.name} (version {version}, versionCode {code})")
    finally:
        # Runs on success and on failure: no copied keys left in the tree and
        # no version bump left behind, so `git status` stays clean.
        cleanup_failed = cleanup_after_build(copied)
    if cleanup_failed:
        raise PixelError(
            "cleanup failed: copied signing files may remain or the version "
            "files could not be restored; check `git status`")
    return 0


# ---------------------------------------------------------------- DevTools

def current_pid(app_id: str) -> str:
    proc = run([adb_exe(), "shell", "pidof", app_id])
    if proc.returncode == 0:
        for token in _out(proc).split():
            if token.isdigit():
                return token
    raise PixelError(f"{app_id} is not running on the device (start the app first)")


def page_ws_url(port: int = DEVTOOLS_PORT) -> str:
    url = f"http://127.0.0.1:{port}/json/list"
    try:
        with urllib.request.urlopen(url, timeout=5) as resp:
            targets = json.loads(resp.read().decode("utf-8"))
    except (OSError, ValueError) as exc:
        raise PixelError(
            f"cannot reach the app's DevTools at 127.0.0.1:{port} "
            "(is the app running an inspectable build?)") from exc
    if isinstance(targets, list):
        for target in targets:
            if target.get("type") == "page" and target.get("webSocketDebuggerUrl"):
                return target["webSocketDebuggerUrl"]
    raise PixelError(
        "no app page in DevTools (is the app running an inspectable build?)")


def connect_page() -> str:
    """Forward DevTools to the app's current pid and return the page ws URL."""
    app_id = read_application_id()
    pid = current_pid(app_id)
    _checked([adb_exe(), "forward", f"tcp:{DEVTOOLS_PORT}",
              f"localabstract:webview_devtools_remote_{pid}"], "adb forward")
    return page_ws_url()


def cdp_eval(ws_url: str, expression: str):
    """Evaluate JS in the page over CDP; return the value (or None)."""
    if _ws_connect is None:
        raise PixelError(
            "this Python has no WebSocket client: run with the repo .venv "
            "Python (it has `websockets`)")
    try:
        with _ws_connect(ws_url, open_timeout=10) as ws:
            ws.send(json.dumps({
                "id": 1,
                "method": "Runtime.evaluate",
                "params": {"expression": expression,
                           "awaitPromise": True, "returnByValue": True},
            }))
            message = {}
            while message.get("id") != 1:
                message = json.loads(ws.recv(timeout=10))
    except PixelError:
        raise
    except Exception as exc:  # refused, timed out, bad JSON, ...
        raise PixelError(f"DevTools request failed: {exc}") from exc
    if "error" in message:
        err = message.get("error") or {}
        raise PixelError(f"DevTools error: {err.get('message', 'unknown error')}")
    result = message.get("result") or {}
    details = result.get("exceptionDetails")
    if details:
        text = ""
        exc = details.get("exception") or {}
        if isinstance(exc.get("description"), str):
            text = exc["description"]
        elif isinstance(details.get("text"), str):
            text = details["text"]
        first = text.splitlines()[0] if text.splitlines() else "evaluation failed"
        raise PixelError(first.removeprefix("Error: "))
    remote = result.get("result") or {}
    return remote.get("value")


def cmd_eval(args) -> int:
    value = cdp_eval(connect_page(), " ".join(args.js))
    print(json.dumps(value, ensure_ascii=False))
    return 0


# ----------------------------------------------------------------------- tap

def tap_expression(selector: str) -> str:
    """JS for the first *visible* element matching the selector, with its rect."""
    return (
        "(() => {\n"
        f"  const sel = {json.dumps(selector)};\n"
        "  for (const el of document.querySelectorAll(sel)) {\n"
        "    const r = el.getBoundingClientRect();\n"
        "    const s = getComputedStyle(el);\n"
        "    const visible = r.width > 0 && r.height > 0\n"
        "      && s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0'\n"
        "      && r.bottom > 0 && r.right > 0\n"
        "      && r.top < window.innerHeight && r.left < window.innerWidth;\n"
        "    if (visible) return {x: r.left, y: r.top, width: r.width, height: r.height,\n"
        "      devicePixelRatio: window.devicePixelRatio,\n"
        "      screenHeight: window.screen.height, innerHeight: window.innerHeight};\n"
        "  }\n"
        "  return null;\n"
        "})()"
    )


def parse_status_bar_height(dumpsys_window: str) -> int | None:
    """Height, in device pixels, of the StatusBar window's frame, if found."""
    start = dumpsys_window.find("StatusBar")
    if start < 0:
        return None
    end = dumpsys_window.find("\n  Window #", start)
    section = dumpsys_window[start:end if end >= 0 else len(dumpsys_window)]
    match = re.search(r"(?:mFrame|frame)=\[(\d+),(\d+)\]\[(\d+),(\d+)\]", section)
    if not match:
        return None
    return int(match.group(4)) - int(match.group(2))


def status_bar_height(payload: dict) -> int:
    """Status bar height in device pixels.

    Measured from `dumpsys window` first: `input tap` coordinates are physical
    display pixels, and the status bar is a real window whose frame is already
    in device pixels, so no scaling guess is involved. Only if that parse
    fails (dumpsys wording varies by Android version) fall back to
    screen.height - innerHeight, which is in CSS pixels and therefore has to
    be multiplied by devicePixelRatio to land in device pixels.
    """
    parsed = None
    try:
        proc = run([adb_exe(), "shell", "dumpsys", "window"])
        if proc.returncode == 0:
            parsed = parse_status_bar_height(_out(proc))
    except OSError:
        parsed = None
    if parsed is not None:
        return parsed
    dpr = float(payload.get("devicePixelRatio") or 1)
    css_diff = float(payload.get("screenHeight") or 0) - float(payload.get("innerHeight") or 0)
    return max(0, int(round(css_diff * dpr)))


def tap_point(payload: dict, status_bar_px: int) -> tuple[int, int]:
    """CSS centre -> device pixels: x = centre * dpr, y = centre * dpr + status bar."""
    try:
        dpr = float(payload["devicePixelRatio"])
        x = int(round((float(payload["x"]) + float(payload["width"]) / 2) * dpr))
        y = int(round((float(payload["y"]) + float(payload["height"]) / 2) * dpr + status_bar_px))
    except (KeyError, TypeError, ValueError) as exc:
        raise PixelError("unexpected DevTools reply while measuring the tap target") from exc
    return x, y


def cmd_tap(args) -> int:
    payload = cdp_eval(connect_page(), tap_expression(args.selector))
    if not isinstance(payload, dict) or "width" not in payload:
        raise PixelError(f"no visible element matches selector {args.selector!r}")
    x, y = tap_point(payload, status_bar_height(payload))
    # No CDP .click(): it is not a user gesture. A real tap through adb is.
    _checked([adb_exe(), "shell", "input", "tap", str(x), str(y)], "adb input tap")
    print(f"tapped {args.selector!r} at {x},{y}")
    return 0


# ---------------------------------------------------------------------- shot

def cmd_shot(args) -> int:
    proc = _checked([adb_exe(), "exec-out", "screencap", "-p"], "adb screencap")
    if not proc.stdout:
        raise PixelError("screencap produced no output")
    dest: Path = args.png
    dest.parent.mkdir(parents=True, exist_ok=True)
    data = proc.stdout if isinstance(proc.stdout, bytes) else str(proc.stdout).encode()
    dest.write_bytes(data)
    print(f"saved {dest}")
    return 0


# ----------------------------------------------------------------------- cli

def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="pixel.py",
        description="Build, inspect, tap and screenshot the app on a USB Pixel.",
    )
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("build",
                   help="inspectable release APK above the installed versionCode, "
                        "then adb install -r (signing files are copied in and "
                        "removed again, version bump reverted)")
    p_eval = sub.add_parser("eval", help="evaluate JS in the app page, print as JSON")
    p_eval.add_argument("js", nargs="+", metavar="JS", help="JavaScript to evaluate")
    p_tap = sub.add_parser("tap", help="tap the first visible element matching a selector")
    p_tap.add_argument("selector", metavar="SELECTOR", help="CSS selector")
    p_shot = sub.add_parser("shot", help="save a screenshot (adb exec-out screencap -p)")
    p_shot.add_argument("png", type=Path, metavar="PNG", help="output .png file")
    return parser


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    try:
        require_device()
        if args.command == "build":
            return cmd_build()
        if args.command == "eval":
            return cmd_eval(args)
        if args.command == "tap":
            return cmd_tap(args)
        return cmd_shot(args)
    except PixelError as exc:
        print(f"pixel: error: {' '.join(str(exc).split())}", file=sys.stderr)
        return 1
    except OSError as exc:
        print(f"pixel: error: {' '.join(str(exc).split())}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
