"""Descargar a una biblioteca local en Android.

Bajo `Music/` Android solo deja crear archivos con nombre de audio, tambien al
renombrar. Aqui se imita haciendo fallar con EPERM cualquier otra extension
dentro de la biblioteca. La biblioteca y el temporal de la descarga estan en
sistemas de archivos distintos, asi que el `os.replace` directo da EXDEV.
"""
from __future__ import annotations

import asyncio
import builtins
import errno
import io
import os
import shutil
import tempfile
from pathlib import Path

import pytest

from backend.app import downloader
from backend.app.sources import Track
from backend.app.storage import set_storage
from backend.app.storage.local import LocalStorage

#: Lo que acepto un telefono con Android 16 como temporal y como destino.
ACEPTADAS = {".mp3", ".m4a", ".ogg", ".opus", ".flac", ".wav"}


def solo_audio(monkeypatch, root: Path) -> None:
    root = root.resolve()

    def dentro(path) -> bool:
        return (isinstance(path, (str, os.PathLike))
                and Path(os.fsdecode(path)).resolve().is_relative_to(root))

    def vetar(path) -> None:
        if dentro(path) and Path(os.fsdecode(path)).suffix.lower() not in ACEPTADAS:
            raise PermissionError(errno.EPERM, "Operation not permitted", str(path))

    real_os_open, real_open = os.open, io.open
    real_replace, real_rename = os.replace, os.rename

    def os_open(path, flags, mode=0o777, **kwargs):
        if flags & os.O_CREAT:
            vetar(path)
        return real_os_open(path, flags, mode, **kwargs)

    def abrir(file, mode="r", *args, **kwargs):
        if set(mode) & set("wax+"):
            vetar(file)
        return real_open(file, mode, *args, **kwargs)

    def mover(real):
        def fake(src, dst, **kwargs):
            if dentro(dst):
                if Path(src).parent != Path(dst).parent:
                    raise OSError(errno.EXDEV, "cross-device link")
                vetar(dst)
            return real(src, dst, **kwargs)
        return fake

    real_mkstemp = tempfile.mkstemp

    # Aparte de `os.open`: en Windows, `mkstemp` reintenta sin fin al recibir
    # un PermissionError, y en el telefono falla a la primera.
    def mkstemp(suffix=None, prefix=None, dir=None, text=False):
        if dir is not None:
            vetar(Path(dir) / f"{prefix}x{suffix or ''}")
        return real_mkstemp(suffix, prefix, dir, text)

    monkeypatch.setattr(tempfile, "mkstemp", mkstemp)
    monkeypatch.setattr(os, "open", os_open)
    monkeypatch.setattr(io, "open", abrir)
    monkeypatch.setattr(builtins, "open", abrir)
    monkeypatch.setattr(os, "replace", mover(real_replace))
    monkeypatch.setattr(os, "rename", mover(real_rename))


@pytest.fixture
def biblioteca(tmp_path, monkeypatch) -> LocalStorage:
    storage = LocalStorage(tmp_path / "Music")
    solo_audio(monkeypatch, storage.root)
    return storage


def fuente(tmp_path: Path, name: str, data: bytes) -> Path:
    path = tmp_path / "tmp-descarga" / name
    path.parent.mkdir(exist_ok=True)
    path.write_bytes(data)
    return path


def archivos(root: Path) -> list[str]:
    """Todo lo que hay en la biblioteca, ocultos incluidos (sin las caches)."""
    return sorted(p.relative_to(root).as_posix() for p in root.rglob("*")
                  if p.is_file() and ".spitifo" not in p.parts)


@pytest.mark.parametrize("ext", sorted(ACEPTADAS) + [".MP3"])
def test_la_cancion_entra_en_la_biblioteca(biblioteca, tmp_path, ext):
    src = fuente(tmp_path, f"x{ext}", b"nuevo")
    stored = biblioteca.put_file(f"A/A - uno{ext}", src)
    assert stored.size == 5
    assert archivos(biblioteca.root) == [f"A/A - uno{ext}"]
    assert not src.exists()


def test_sobrescribe_una_cancion_que_ya_estaba(biblioteca, tmp_path):
    biblioteca.put_file("A/uno.ogg", fuente(tmp_path, "1.ogg", b"viejo"))
    biblioteca.put_file("A/uno.ogg", fuente(tmp_path, "2.ogg", b"mas nuevo"))
    assert (biblioteca.root / "A/uno.ogg").read_bytes() == b"mas nuevo"
    assert archivos(biblioteca.root) == ["A/uno.ogg"]


@pytest.mark.parametrize("fallo", [
    OSError(errno.ENOSPC, "No space left on device"),
    KeyboardInterrupt(),
])
def test_cortar_a_media_copia_deja_el_viejo_y_nada_mas(
        biblioteca, tmp_path, monkeypatch, fallo):
    biblioteca.put_file("A/uno.mp3", fuente(tmp_path, "1.mp3", b"viejo"))

    def a_medias(inp, out, length=0):
        out.write(inp.read(2))
        raise fallo

    monkeypatch.setattr(shutil, "copyfileobj", a_medias)
    with pytest.raises(type(fallo)):
        biblioteca.put_file("A/uno.mp3", fuente(tmp_path, "2.mp3", b"nuevo"))
    assert (biblioteca.root / "A/uno.mp3").read_bytes() == b"viejo"
    assert archivos(biblioteca.root) == ["A/uno.mp3"]


def test_un_temporal_que_quedo_al_morir_la_app_no_es_una_cancion(
        biblioteca, tmp_path, monkeypatch):
    biblioteca.put_file("A/uno.mp3", fuente(tmp_path, "1.mp3", b"viejo"))
    vacia = biblioteca.fast_signature()

    # Morir de golpe: ni el `os.replace` final ni la limpieza llegan a correr.
    def morir(inp, out, length=0):
        out.write(inp.read())
        raise SystemExit

    with monkeypatch.context() as m:
        m.setattr(shutil, "copyfileobj", morir)
        m.setattr(os, "unlink", lambda *a, **k: None)
        with pytest.raises(SystemExit):
            biblioteca.put_file("A/dos.mp3", fuente(tmp_path, "2.mp3", b"nuevo"))

    resto = [n for n in archivos(biblioteca.root) if n != "A/uno.mp3"]
    assert len(resto) == 1 and resto[0].startswith("A/.dos.part-")
    assert [f.key for f in biblioteca.list()] == ["A/uno.mp3"]
    assert biblioteca.list_near(["A/uno.mp3"]) == (["A/uno.mp3"], set())
    assert biblioteca.fast_signature() == vacia
    assert [r["key"] for r in downloader.library_scan(biblioteca)] == ["A/uno.mp3"]
    biblioteca.delete("A/uno.mp3")
    assert archivos(biblioteca.root) == resto


def test_el_temporal_no_alarga_la_ruta(biblioteca, tmp_path, monkeypatch):
    """Windows corta las rutas largas: el temporal no puede pasar de lo que
    ocupaba el anterior (`.<nombre>.part-XXXXXXXX.tmp`)."""
    creados = []
    real = os.replace
    monkeypatch.setattr(
        os, "replace", lambda s, d: (creados.append(Path(s).name), real(s, d)))
    biblioteca.put_file("A/uno.flac", fuente(tmp_path, "1.flac", b"x"))
    assert len(creados[-1]) <= len(".uno.flac.part-12345678.tmp")


@pytest.mark.parametrize("ext", [".ogg", ".mp3"])
def test_descarga_completa(biblioteca, tmp_path, monkeypatch, ext):
    async def bajar(url, dest, **kwargs):
        dest.write_bytes(b"audio")
        return dest

    monkeypatch.setattr(downloader, "_download_to", bajar)
    monkeypatch.setattr(downloader, "TEMP_DIR", tmp_path / "trabajo")
    (tmp_path / "trabajo").mkdir()
    set_storage(biblioteca)

    result = asyncio.run(downloader.download_track(Track(
        source="Wikimedia Commons", source_id="1", title="Tema",
        artist="Wikimedia Commons", artwork_url=None,
        audio_url=f"https://example.org/tema{ext}")))

    assert result["bytes"] > 0
    assert archivos(biblioteca.root) == [result["key"]]
