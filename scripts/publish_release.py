#!/usr/bin/env python3
"""Check a draft release and, when asked, publish it.

    python scripts/publish_release.py 1.2.3                             # check only
    python scripts/publish_release.py 1.2.3 --publish --notes notes.md  # and publish

Checks: the tag's release run is green, the three files are there, they match
SHA256SUMS.txt and the APK carries the expected package, versionName and
versionCode. The signature and the size budgets are already enforced by
release.yml, so a green run covers them. After publishing it waits until
releases/latest and the landing page serve the new version, and restarts the
pages run once if it failed.

Needs `gh` signed in and `aapt` (Android SDK build-tools). Stdlib only.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

PACKAGE = "dev.spitifo"
WAIT_S = 240


def fail(message: str) -> None:
    sys.exit(f"publish_release: error: {message}")


def gh(*args: str) -> str:
    r = subprocess.run(["gh", *args], capture_output=True, text=True, encoding="utf-8")
    if r.returncode:
        fail(f"gh {' '.join(args[:3])}: {r.stderr.strip()}")
    return r.stdout


def version_code(version: str) -> int:
    """Same formula as set_version.py."""
    m = re.fullmatch(r"(\d+)\.(\d+)\.(\d+)", version)
    if not m:
        fail(f"'{version}' is not X.Y.Z")
    major, minor, patch = map(int, m.groups())
    return major * 10000 + minor * 100 + patch


def expected_files(version: str) -> set[str]:
    return {f"spitifo-{version}-windows-setup.exe", f"spitifo-{version}-android.apk"}


def check_sums(folder: Path, version: str) -> None:
    sums = {}
    for line in (folder / "SHA256SUMS.txt").read_text(encoding="utf-8").splitlines():
        digest, name = line.split(maxsplit=1)
        sums[name.lstrip("*")] = digest.lower()
    if set(sums) != expected_files(version):
        fail(f"SHA256SUMS.txt lists {sorted(sums)}")
    for name, digest in sums.items():
        path = folder / name
        if not path.is_file():
            fail(f"{name} is missing from the release")
        with path.open("rb") as fh:
            if hashlib.file_digest(fh, "sha256").hexdigest() != digest:
                fail(f"{name} does not match its SHA-256")


def check_badging(text: str, version: str) -> None:
    m = re.search(r"package: name='([^']*)' versionCode='(\d+)' versionName='([^']*)'", text)
    want = (PACKAGE, str(version_code(version)), version)
    if not m or m.groups() != want:
        fail(f"the APK says {m.groups() if m else 'nothing'}, expected {want}")


def find_aapt() -> str:
    found = shutil.which("aapt")
    if found:
        return found
    sdk = os.environ.get("ANDROID_HOME") or os.path.join(
        os.environ.get("LOCALAPPDATA", ""), "Android", "Sdk")
    tools = [p for p in Path(sdk).glob("build-tools/*/aapt*") if p.stem == "aapt"]
    if not tools:
        fail("aapt not found: set ANDROID_HOME")
    return str(max(tools, key=lambda p: [int(n) for n in re.findall(r"\d+", p.parent.name)]))


def latest_run(workflow: str, tag: str) -> dict:
    runs = json.loads(gh("run", "list", "--workflow", workflow, "--branch", tag,
                         "--limit", "1", "--json", "databaseId,status,conclusion"))
    return runs[0] if runs else {}


def check(tag: str, version: str) -> None:
    run = latest_run("release.yml", tag)
    if run.get("conclusion") != "success":
        fail(f"the release run of {tag} is not green: {run or 'not found'}")
    with tempfile.TemporaryDirectory(prefix="spitifo-release-") as tmp:
        folder = Path(tmp)
        gh("release", "download", tag, "--dir", tmp)
        check_sums(folder, version)
        out = subprocess.run(
            [find_aapt(), "dump", "badging", str(folder / f"spitifo-{version}-android.apk")],
            capture_output=True, text=True, encoding="utf-8", errors="replace")
        check_badging(out.stdout, version)
        for name in sorted(expected_files(version)):
            print(f"ok  {name}  {(folder / name).stat().st_size:,} bytes")


def landing_version(url: str) -> str | None:
    try:
        with urllib.request.urlopen(f"{url}release.js?t={time.time()}", timeout=15) as r:
            m = re.search(r'"version": "([^"]+)"', r.read().decode("utf-8"))
        return m and m[1]
    except OSError:
        return None


def wait_public(tag: str, version: str) -> None:
    if json.loads(gh("api", "repos/{owner}/{repo}/releases/latest"))["tag_name"] != tag:
        fail(f"published, but releases/latest is not {tag}")
    url = json.loads(gh("api", "repos/{owner}/{repo}/pages"))["html_url"]
    retried = False
    limit = time.monotonic() + WAIT_S
    while time.monotonic() < limit:
        if landing_version(url) == version:
            print(f"ok  {url} serves {version}")
            return
        run = latest_run("pages.yml", tag)
        if run.get("conclusion") == "failure" and not retried:
            print("pages failed: running it again")
            gh("run", "rerun", str(run["databaseId"]))
            retried = True
        time.sleep(6)
    fail(f"published, but {url} does not serve {version} yet")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("version", help="X.Y.Z")
    ap.add_argument("--publish", action="store_true", help="publish it after the checks")
    ap.add_argument("--notes", type=Path, help="release notes (required with --publish)")
    args = ap.parse_args()
    version_code(args.version)
    if args.publish and not (args.notes and args.notes.is_file()):
        ap.error("--publish needs --notes FILE")
    tag = f"v{args.version}"
    check(tag, args.version)
    if args.publish:
        gh("release", "edit", tag, "--notes-file", str(args.notes), "--draft=false", "--latest")
        wait_public(tag, args.version)
        print(f"published {tag}")


if __name__ == "__main__":
    main()
