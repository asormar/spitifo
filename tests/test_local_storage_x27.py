"""X27: put_file no debe dejar archivos parciales en la biblioteca.

Si mover entre filesystems falla a mitad de copia, el destino no puede quedar
con un parcial ni con el temporal oculto.
"""
from __future__ import annotations

import errno
import os
import shutil
from pathlib import Path

import pytest

from backend.app.storage.local import LocalStorage


def _force_cross_fs(monkeypatch):
    """Fuerza la rama cross-filesystem: rename/replace entre dirs distintos falla."""
    real_replace = os.replace
    real_rename = getattr(os, "rename", os.replace)

    def fake_replace(src, dst):
        if Path(src).parent != Path(dst).parent:
            raise OSError(errno.EXDEV, "cross-device link")
        return real_replace(src, dst)

    def fake_rename(src, dst):
        if Path(src).parent != Path(dst).parent:
            raise OSError(errno.EXDEV, "cross-device link")
        return real_rename(src, dst)

    monkeypatch.setattr(os, "replace", fake_replace)
    monkeypatch.setattr(os, "rename", fake_rename)


def _fail_mid_copy(monkeypatch):
    def broken(fsrc, fdst, length=1024 * 1024):
        # copia un trozo y falla: simula corte a mitad.
        chunk = fsrc.read(4096)
        if chunk:
            fdst.write(chunk)
        raise OSError("simulated mid-copy failure")

    monkeypatch.setattr(shutil, "copyfileobj", broken)
    # Windows: shutil.copyfile usa _copyfileobj_readinto y retorna antes.
    if hasattr(shutil, "_copyfileobj_readinto"):
        monkeypatch.setattr(shutil, "_copyfileobj_readinto", broken)
    # Windows: shutil.copy2 intenta CopyFile2 primero.
    try:
        import _winapi
        def deny_copyfile2(*a, **k):
            err = OSError("access denied")
            err.winerror = _winapi.ERROR_ACCESS_DENIED
            raise err
        monkeypatch.setattr(_winapi, "CopyFile2", deny_copyfile2)
    except Exception:
        pass


def test_put_file_cross_fs_failure_leaves_no_partial(tmp_path, monkeypatch):
    root = tmp_path / "lib"
    root.mkdir()
    src = tmp_path / "otherfs" / "song.mp3"
    src.parent.mkdir()
    src.write_bytes(b"A" * 1024 * 64)

    storage = LocalStorage(root)
    _force_cross_fs(monkeypatch)
    _fail_mid_copy(monkeypatch)

    with pytest.raises(OSError, match="simulated mid-copy failure"):
        storage.put_file("Artist/Artist - song.mp3", src)

    files = [p for p in root.rglob("*") if p.is_file()]
    assert files == [], f"quedaron archivos en la biblioteca: {files}"


def test_put_files_cross_fs_failure_leaves_no_partial(tmp_path, monkeypatch):
    root = tmp_path / "lib"
    root.mkdir()
    src = tmp_path / "otherfs" / "song.mp3"
    src.parent.mkdir()
    src.write_bytes(b"B" * 1024 * 64)

    storage = LocalStorage(root)
    _force_cross_fs(monkeypatch)
    _fail_mid_copy(monkeypatch)

    with pytest.raises(OSError, match="simulated mid-copy failure"):
        storage.put_files([("Artist/Artist - song.mp3", src)])

    files = [p for p in root.rglob("*") if p.is_file()]
    assert files == [], f"quedaron archivos en la biblioteca: {files}"


def test_scan_ignores_hidden_part_temps(tmp_path):
    """Mientras exista un temporal oculto, list()/scan no debe verlo."""
    root = tmp_path / "lib"
    root.mkdir()
    # simula un temporal dejado por accidente
    (root / ".song.mp3.part-deadbeef").write_bytes(b"partial")
    # y un archivo real que sí debe verse
    real = root / "Artist"
    real.mkdir()
    (real / "Artist - ok.mp3").write_bytes(b"ok")

    storage = LocalStorage(root)
    keys = [f.key for f in storage.list()]
    assert keys == ["Artist/Artist - ok.mp3"]
