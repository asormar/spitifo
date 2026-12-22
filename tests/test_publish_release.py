"""Tests for scripts/publish_release.py (no network, no `gh`)."""
from __future__ import annotations

import hashlib
import importlib.util
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
_spec = importlib.util.spec_from_file_location(
    "publish_release", ROOT / "scripts" / "publish_release.py")
pr = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(pr)

BADGING = "package: name='dev.spitifo' versionCode='{}' versionName='{}' platform='14'\n"


def _release(folder: Path, version: str = "0.16.0") -> None:
    lines = []
    for name in sorted(pr.expected_files(version)):
        (folder / name).write_bytes(name.encode())
        lines.append(f"{hashlib.sha256(name.encode()).hexdigest()} *{name}")
    (folder / "SHA256SUMS.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")


def test_good_release_passes(tmp_path):
    _release(tmp_path)
    pr.check_sums(tmp_path, "0.16.0")
    pr.check_badging(BADGING.format(1600, "0.16.0"), "0.16.0")


def test_changed_file_is_rejected(tmp_path):
    _release(tmp_path)
    (tmp_path / "spitifo-0.16.0-android.apk").write_bytes(b"other")
    with pytest.raises(SystemExit, match="does not match"):
        pr.check_sums(tmp_path, "0.16.0")


def test_missing_file_is_rejected(tmp_path):
    _release(tmp_path)
    (tmp_path / "spitifo-0.16.0-windows-setup.exe").unlink()
    with pytest.raises(SystemExit, match="missing"):
        pr.check_sums(tmp_path, "0.16.0")


def test_files_of_another_version_are_rejected(tmp_path):
    _release(tmp_path, "0.15.0")
    with pytest.raises(SystemExit, match="lists"):
        pr.check_sums(tmp_path, "0.16.0")


@pytest.mark.parametrize("text", [
    BADGING.format(1500, "0.16.0"), BADGING.format(1600, "0.15.0"), ""])
def test_wrong_apk_version_is_rejected(text):
    with pytest.raises(SystemExit, match="expected"):
        pr.check_badging(text, "0.16.0")


def test_red_release_run_is_not_downloaded(monkeypatch):
    monkeypatch.setattr(pr, "latest_run", lambda *a: {"conclusion": "failure"})
    monkeypatch.setattr(pr, "gh", lambda *a: pytest.fail("must not call gh"))
    with pytest.raises(SystemExit, match="not green"):
        pr.check("v0.16.0", "0.16.0")
