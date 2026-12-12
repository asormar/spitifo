"""Tests for scripts/dev/pixel.py (no device, no network).

subprocess is replaced by a fake `run` (the script's single runner), the
DevTools socket by a fake, and the /json/list HTTP call by a fake response.
The repo and the "main repo" are throwaway trees under tmp_path.

The whole module also checks that nothing is left in the system temp
folder: its entries are counted before and after the session.
"""
from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
SECRET_MARKER = "SECRET-MARKER-DO-NOT-PRINT"
STATUS_BAR_DUMP = (
    "  Window #2 Window{1a2b u0 com.example.Decor}:\n"
    "    mFrame=[0,0][1080,2400]\n"
    "  Window #3 Window{3c4d u0 StatusBar}:\n"
    "    mFrame=[0,0][1080,153]\n"
    "  Window #4 Window{5e6f u0 NavigationBar}:\n"
    "    mFrame=[0,2247][1080,2400]\n"
)
TAP_PAYLOAD = {
    "x": 10, "y": 20, "width": 100, "height": 40,
    "devicePixelRatio": 2.5, "screenHeight": 960, "innerHeight": 860,
}


def _load():
    path = ROOT / "scripts" / "dev" / "pixel.py"
    spec = importlib.util.spec_from_file_location("pixel", path)
    mod = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


pixel = _load()


@pytest.fixture(autouse=True, scope="module")
def system_temp_unchanged():
    """Count the system temp folder's entries before and after this module.

    Module scope, not session: with session scope it also judged every other
    test file of the run (CI failed on partial-* files from other tests)."""
    temp = Path(tempfile.gettempdir())
    before = set(os.listdir(temp))
    yield
    after = set(os.listdir(temp))
    assert after == before, (
        f"nothing may be left in {temp}; extra: {sorted(after - before)}, "
        f"missing: {sorted(before - after)}")


def make_repo(tmp_path, monkeypatch, *, dist=True, preexisting_secret=False):
    """A fake worktree (pixel.ROOT) and a fake main repo (pixel.MAIN_REPO)."""
    root = tmp_path / "repo"
    main = tmp_path / "main"
    (root / "android" / "app").mkdir(parents=True)
    (root / "android" / "app" / "build.gradle.kts").write_text(
        'applicationId = "dev.spitifo"\n  versionCode = 100\n  versionName = "0.1.0"\n',
        encoding="utf-8")
    (root / "scripts").mkdir(parents=True)
    (root / "scripts" / "set_version.py").write_text("", encoding="utf-8")
    (root / "frontend").mkdir(parents=True)
    if dist:
        (root / "frontend" / "dist").mkdir()
    (root / "desktop").mkdir(parents=True)
    (main / "android").mkdir(parents=True)
    for rel in pixel.SECRET_FILES:
        (main / rel).write_text(SECRET_MARKER, encoding="utf-8")
    if preexisting_secret:
        (root / "android" / "local.properties").write_text("mine\n", encoding="utf-8")
    monkeypatch.setattr(pixel, "ROOT", root)
    monkeypatch.setattr(pixel, "MAIN_REPO", main)
    monkeypatch.setattr(pixel, "adb_exe", lambda: "adb")
    monkeypatch.setattr(pixel, "npm_exe", lambda: "npm")
    monkeypatch.delenv("SPITIFO_MAIN_REPO", raising=False)
    monkeypatch.delenv("ADB", raising=False)
    return root, main


class FakeRun:
    """Replacement for pixel.run: records every call, answers like adb/gradle."""

    def __init__(self, *, device=True, installed=100, gradle_rc=0, pid="4242",
                 window=STATUS_BAR_DUMP, shot=b"\x89PNG\r\n\x1a\nfake", apk=None):
        self.calls = []  # (cmd, cwd, env, capture)
        self.device = device
        self.installed = installed
        self.gradle_rc = gradle_rc
        self.pid = pid
        self.window = window
        self.shot = shot
        self.apk = apk
        self.watch_paths = []          # paths whose existence is snapshotted
        self.snapshots = {}            # "set_version"/"git checkout" -> [bool]

    def __call__(self, cmd, cwd=None, env=None, capture=True):
        cmd = [str(c) for c in cmd]
        self.calls.append((cmd, cwd, env, capture))

        def done(rc=0, out=b"", err=b""):
            return subprocess.CompletedProcess(cmd, rc, out, err)

        if cmd[:2] == ["adb", "devices"]:
            out = b"List of devices attached\n"
            if self.device:
                out += b"1B011FDF6001AB\tdevice\n"
            return done(out=out + b"\n")
        if "dumpsys" in cmd and "package" in cmd:
            out = b"Package [dev.spitifo]:\n"
            if self.installed is not None:
                out += f"  versionCode={self.installed} minSdk=30\n".encode()
            return done(out=out)
        if "pidof" in cmd:
            return done(out=(self.pid + "\n").encode())
        if "forward" in cmd:
            return done(out=b"9444\n")
        if "dumpsys" in cmd and "window" in cmd:
            return done(out=self.window.encode())
        if "input" in cmd and "tap" in cmd:
            return done()
        if "exec-out" in cmd:
            return done(out=self.shot)
        if "install" in cmd:
            return done(out=b"Success\n")
        if any("set_version.py" in part for part in cmd):
            self.snapshots["set_version"] = [p.exists() for p in self.watch_paths]
            return done()
        if cmd[0] == "npm":
            return done()
        if "assembleRelease" in cmd:
            if self.gradle_rc == 0 and self.apk is not None:
                self.apk.parent.mkdir(parents=True, exist_ok=True)
                self.apk.write_bytes(b"fake-apk")
            return done(rc=self.gradle_rc, err=b"gradle boom\n")
        if cmd[0] == "git" and "checkout" in cmd:
            self.snapshots["git checkout"] = [p.exists() for p in self.watch_paths]
            return done()
        raise AssertionError(f"unexpected command: {cmd}")

    def cmds(self):
        return [call[0] for call in self.calls]

    def find(self, *tokens):
        return [c for c in self.cmds()
                if all(any(t in part for part in c) for t in tokens)]


def apk_path(root):
    return (root / "android" / "app" / "build" / "outputs" / "apk"
            / "release" / "app-release.apk")


# ------------------------------------------------------------ pure helpers

@pytest.mark.parametrize("dump,expected", [
    (STATUS_BAR_DUMP, 153),
    ("Window{9 u0 StatusBar}:\n  Frames:\n    parent=[0,0][1080,2400]\n"
     "    frame=[0,0][1080,132]\n  Window{8 u0 Bar}:\n", 132),
    ("  Window #1 Window{1 u0 Decor}:\n    mFrame=[0,0][1080,2400]\n", None),
])
def test_parse_status_bar_height(dump, expected):
    assert pixel.parse_status_bar_height(dump) == expected


@pytest.mark.parametrize("installed,version,code", [
    (100, "0.1.1", 101),
    (199, "0.2.0", 200),
    (1099, "0.11.0", 1100),
    (10099, "1.1.0", 10100),
    (20100, "2.1.1", 20101),
])
def test_next_version(installed, version, code):
    assert pixel.next_version(installed) == (version, code)


def test_tap_point_maths():
    # centre ((10+50), (20+20)) * 2.5 -> (150, 100); y + 153 status bar.
    assert pixel.tap_point(TAP_PAYLOAD, 153) == (150, 253)
    with pytest.raises(pixel.PixelError, match="unexpected DevTools reply"):
        pixel.tap_point({"x": 0}, 153)


def test_read_application_id(tmp_path, monkeypatch):
    root, _ = make_repo(tmp_path, monkeypatch)
    assert pixel.read_application_id() == "dev.spitifo"
    assert root.name == "repo"


# -------------------------------------------------------------- no device

@pytest.mark.parametrize("argv", [
    ["build"],
    ["eval", "document.title"],
    ["tap", ".settings"],
    ["shot", "ignored.png"],
])
def test_no_device_fails_one_line(argv, tmp_path, monkeypatch, capsys):
    make_repo(tmp_path, monkeypatch)
    fake = FakeRun(device=False)
    monkeypatch.setattr(pixel, "run", fake)
    assert pixel.main(argv) == 1
    out, err = capsys.readouterr()
    assert out == ""
    assert len(err.strip().splitlines()) == 1
    assert "no device connected" in err
    assert fake.cmds() == [["adb", "devices"]]


# --------------------------------------------------------------------- build

def test_build_success(tmp_path, monkeypatch, capsys):
    monkeypatch.delenv("ANDROID_HOME", raising=False)
    monkeypatch.delenv("SPITIFO_BUILD_PYTHON", raising=False)
    root, _ = make_repo(tmp_path, monkeypatch)  # frontend/dist exists
    apk = apk_path(root)
    fake = FakeRun(installed=100, apk=apk)
    fake.watch_paths = [root / rel for rel in pixel.SECRET_FILES]
    monkeypatch.setattr(pixel, "run", fake)

    assert pixel.main(["build"]) == 0
    out, err = capsys.readouterr()
    assert SECRET_MARKER not in out + err
    assert "versionCode 101" in out

    # Exact command lines, in order.
    assert fake.cmds()[1] == ["adb", "shell", "dumpsys", "package", "dev.spitifo"]
    set_version = fake.find("set_version.py")
    assert set_version == [[sys.executable, str(root / "scripts" / "set_version.py"), "0.1.1"]]
    set_version_call = next(c for c in fake.calls if "set_version.py" in c[0][1])
    assert set_version_call[1] == root
    assert not fake.find("npm")  # dist already there

    gradle_cmd, gradle_cwd, gradle_env, _ = next(c for c in fake.calls if "assembleRelease" in c[0])
    gradle_exe = "gradlew.bat" if os.name == "nt" else "gradlew"
    assert gradle_cmd == [str(root / "android" / gradle_exe),
                          "assembleRelease", "-Pspitifo.inspectable=true"]
    assert gradle_cwd == root / "android"
    assert gradle_env["ANDROID_HOME"].endswith(os.path.join("Android", "Sdk"))
    assert gradle_env["SPITIFO_BUILD_PYTHON"].endswith(
        os.path.join("Python312", "python.exe"))

    assert fake.find("install") == [["adb", "install", "-r", str(apk)]]
    git_calls = [c for c in fake.calls if c[0][0] == "git"]
    assert git_calls == [(["git", "checkout", "--", "android/app/build.gradle.kts",
                           "desktop/"], root, None, True)]
    assert fake.calls[-1][0][0] == "git"  # cleanup is last

    # The secrets were present during set_version/gradle, gone by checkout.
    assert fake.snapshots["set_version"] == [True, True, True]
    assert fake.snapshots["git checkout"] == [False, False, False]
    for rel in pixel.SECRET_FILES:
        assert not (root / rel).exists()


def test_build_builds_frontend_when_dist_missing(tmp_path, monkeypatch):
    root, _ = make_repo(tmp_path, monkeypatch, dist=False)
    fake = FakeRun(installed=110, apk=apk_path(root))
    monkeypatch.setattr(pixel, "run", fake)

    assert pixel.main(["build"]) == 0
    npm_calls = [(c[0], c[1]) for c in fake.calls if c[0][0] == "npm"]
    assert npm_calls == [(["npm", "ci"], root / "frontend"),
                         (["npm", "run", "build"], root / "frontend")]
    cmds = fake.cmds()
    gradle_at = next(i for i, c in enumerate(cmds) if "assembleRelease" in c)
    npm_at = [i for i, c in enumerate(cmds) if c[0] == "npm"]
    assert max(npm_at) < gradle_at
    # installed 110 is 0.1.10, bumped to 0.1.11
    assert fake.find("set_version.py")[0][2] == "0.1.11"


def test_build_falls_back_to_bundled_version_code(tmp_path, monkeypatch):
    root, _ = make_repo(tmp_path, monkeypatch)
    fake = FakeRun(installed=None, apk=apk_path(root))  # app not installed
    monkeypatch.setattr(pixel, "run", fake)
    assert pixel.main(["build"]) == 0
    assert fake.find("set_version.py")[0][2] == "0.1.1"  # bundled 100 + 1


def test_build_gradle_failure_still_cleans_up(tmp_path, monkeypatch, capsys):
    root, _ = make_repo(tmp_path, monkeypatch)
    fake = FakeRun(installed=100, gradle_rc=1, apk=apk_path(root))
    fake.watch_paths = [root / rel for rel in pixel.SECRET_FILES]
    monkeypatch.setattr(pixel, "run", fake)

    assert pixel.main(["build"]) == 1
    out, err = capsys.readouterr()
    assert SECRET_MARKER not in out + err
    assert "gradle assembleRelease failed (exit 1)" in err
    assert len(err.strip().splitlines()) == 1
    assert not fake.find("install")
    # finally: copied files deleted, then the version files restored.
    assert fake.snapshots.get("set_version") == [True, True, True]
    assert fake.snapshots.get("git checkout") == [False, False, False]
    for rel in pixel.SECRET_FILES:
        assert not (root / rel).exists()
    assert fake.calls[-1][0] == ["git", "checkout", "--",
                                  "android/app/build.gradle.kts", "desktop/"]


def test_build_keeps_preexisting_secret_file(tmp_path, monkeypatch):
    root, _ = make_repo(tmp_path, monkeypatch, preexisting_secret=True)
    fake = FakeRun(installed=100, apk=apk_path(root))
    monkeypatch.setattr(pixel, "run", fake)
    assert pixel.main(["build"]) == 0
    kept = root / "android" / "local.properties"
    assert kept.read_text(encoding="utf-8") == "mine\n"  # not copied, not deleted
    assert not (root / "android" / "keystore.properties").exists()
    assert not (root / "android" / "spitifo-release.jks").exists()


def test_build_env_respects_preset_vars(tmp_path, monkeypatch):
    monkeypatch.setenv("ANDROID_HOME", "C:/preset-sdk")
    monkeypatch.setenv("SPITIFO_BUILD_PYTHON", "C:/preset/Python312/python.exe")
    root, _ = make_repo(tmp_path, monkeypatch)
    fake = FakeRun(installed=100, apk=apk_path(root))
    monkeypatch.setattr(pixel, "run", fake)
    assert pixel.main(["build"]) == 0
    env = next(c[2] for c in fake.calls if "assembleRelease" in c[0])
    assert env["ANDROID_HOME"] == "C:/preset-sdk"
    assert env["SPITIFO_BUILD_PYTHON"] == "C:/preset/Python312/python.exe"


# ---------------------------------------------------------------- DevTools

def test_page_ws_url_picks_first_page(monkeypatch):
    payload = json.dumps([
        {"type": "service_worker", "webSocketDebuggerUrl": "ws://worker"},
        {"type": "page", "webSocketDebuggerUrl": "ws://page-1"},
        {"type": "page", "webSocketDebuggerUrl": "ws://page-2"},
    ]).encode()

    class Resp:
        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def read(self):
            return payload

    seen = {}

    def fake_urlopen(url, timeout=None):
        seen["url"] = url
        seen["timeout"] = timeout
        return Resp()

    monkeypatch.setattr(pixel.urllib.request, "urlopen", fake_urlopen)
    assert pixel.page_ws_url() == "ws://page-1"
    assert seen == {"url": "http://127.0.0.1:9444/json/list", "timeout": 5}


class FakeWS:
    def __init__(self, replies):
        self.replies = list(replies)
        self.sent = []

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def send(self, data):
        self.sent.append(data)

    def recv(self, timeout=None):
        return self.replies.pop(0)


def test_cdp_eval_sends_and_returns_value(monkeypatch):
    ws = FakeWS([
        json.dumps({"method": "Page.frameNavigated"}),  # no id: skipped
        json.dumps({"id": 1, "result": {"result": {"value": {"a": 1}}}}),
    ])
    monkeypatch.setattr(pixel, "_ws_connect", lambda url, open_timeout=None: ws)
    assert pixel.cdp_eval("ws://page", "1+1") == {"a": 1}
    request = json.loads(ws.sent[0])
    assert request == {
        "id": 1, "method": "Runtime.evaluate",
        "params": {"expression": "1+1", "awaitPromise": True, "returnByValue": True},
    }


def test_cdp_eval_surfaces_page_exception(monkeypatch):
    ws = FakeWS([json.dumps({"id": 1, "result": {"exceptionDetails": {
        "text": "Uncaught",
        "exception": {"description": "Error: boom is not defined\n    at x"},
    }}})])
    monkeypatch.setattr(pixel, "_ws_connect", lambda url, open_timeout=None: ws)
    with pytest.raises(pixel.PixelError, match="boom is not defined"):
        pixel.cdp_eval("ws://page", "boom")


def test_cdp_eval_without_websocket_client(monkeypatch):
    monkeypatch.setattr(pixel, "_ws_connect", None)
    with pytest.raises(pixel.PixelError, match="no WebSocket client"):
        pixel.cdp_eval("ws://page", "1")


def test_eval_forwards_to_current_pid_and_prints_json(tmp_path, monkeypatch, capsys):
    make_repo(tmp_path, monkeypatch)
    fake = FakeRun(pid="4242")
    monkeypatch.setattr(pixel, "run", fake)
    monkeypatch.setattr(pixel, "page_ws_url", lambda port=9444: "ws://page")
    seen = {}

    def fake_eval(ws_url, expression):
        seen["ws_url"] = ws_url
        seen["expression"] = expression
        return {"sum": 2}

    monkeypatch.setattr(pixel, "cdp_eval", fake_eval)
    assert pixel.main(["eval", "({a: 1 + 1})"]) == 0
    assert fake.cmds()[1:] == [
        ["adb", "shell", "pidof", "dev.spitifo"],
        ["adb", "forward", "tcp:9444", "localabstract:webview_devtools_remote_4242"],
    ]
    assert seen == {"ws_url": "ws://page", "expression": "({a: 1 + 1})"}
    assert json.loads(capsys.readouterr().out) == {"sum": 2}


# ----------------------------------------------------------------------- tap

def _tap_setup(tmp_path, monkeypatch, *, window=STATUS_BAR_DUMP, payload=TAP_PAYLOAD):
    make_repo(tmp_path, monkeypatch)
    fake = FakeRun(window=window)
    monkeypatch.setattr(pixel, "run", fake)
    monkeypatch.setattr(pixel, "page_ws_url", lambda port=9444: "ws://page")
    seen = {}

    def fake_eval(ws_url, expression):
        seen["expression"] = expression
        return payload

    monkeypatch.setattr(pixel, "cdp_eval", fake_eval)
    return fake, seen


def test_tap_uses_dpr_plus_status_bar_from_dumpsys(tmp_path, monkeypatch, capsys):
    fake, seen = _tap_setup(tmp_path, monkeypatch)
    assert pixel.main(["tap", ".settings-button"]) == 0
    # (10+100/2)*2.5 = 150 ; (20+40/2)*2.5 + 153 = 253
    assert fake.find("tap") == [["adb", "shell", "input", "tap", "150", "253"]]
    assert fake.find("dumpsys", "window") == [["adb", "shell", "dumpsys", "window"]]
    assert "querySelectorAll" in seen["expression"]
    assert json.dumps(".settings-button") in seen["expression"]
    assert "at 150,253" in capsys.readouterr().out


def test_tap_falls_back_to_screen_minus_inner_height(tmp_path, monkeypatch):
    # No StatusBar in dumpsys: (960-860) CSS px * 2.5 = 250 device px.
    fake, _ = _tap_setup(tmp_path, monkeypatch, window="no windows here\n")
    assert pixel.main(["tap", ".x"]) == 0
    assert fake.find("tap") == [["adb", "shell", "input", "tap", "150", "350"]]


def test_tap_no_visible_element_fails_clean(tmp_path, monkeypatch, capsys):
    fake, _ = _tap_setup(tmp_path, monkeypatch, payload=None)
    assert pixel.main(["tap", ".missing"]) == 1
    out, err = capsys.readouterr()
    assert "no visible element matches selector '.missing'" in err
    assert len(err.strip().splitlines()) == 1
    assert not fake.find("tap")


# ---------------------------------------------------------------------- shot

def test_shot_writes_png_bytes(tmp_path, monkeypatch, capsys):
    make_repo(tmp_path, monkeypatch)
    fake = FakeRun(shot=b"\x89PNG\r\n\x1a\nreal-bytes")
    monkeypatch.setattr(pixel, "run", fake)
    dest = tmp_path / "nested" / "shot.png"
    assert pixel.main(["shot", str(dest)]) == 0
    assert dest.read_bytes() == b"\x89PNG\r\n\x1a\nreal-bytes"
    assert fake.find("exec-out") == [["adb", "exec-out", "screencap", "-p"]]
    assert "saved" in capsys.readouterr().out
