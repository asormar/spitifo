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


# ------------------------------------------------------------------ portadas
# `<cancion>.jpg` tampoco se puede crear bajo Music/: con `SPITIFO_STATE_DIR`
# va a la carpeta privada, y se lee, se lista y se borra con la misma clave.

COVER, SMALL = "A/uno.jpg", "A/uno.s.jpg"


@pytest.fixture
def privada(tmp_path, monkeypatch) -> Path:
    base = tmp_path / "library-state"
    monkeypatch.setenv("SPITIFO_STATE_DIR", str(base))
    return base


@pytest.fixture
def android(privada, tmp_path, monkeypatch) -> LocalStorage:
    storage = LocalStorage(tmp_path / "Music")
    solo_audio(monkeypatch, storage.root)
    return storage


def subir(storage, tmp_path, *keys):
    items = [(key, fuente(tmp_path, f"{i}{Path(key).suffix}", key.encode()))
             for i, key in enumerate(keys)]
    return storage.put_files(items)


def test_la_cancion_guarda_sus_portadas_fuera_de_la_biblioteca(
        android, privada, tmp_path):
    android.put_file("A/uno.mp3", fuente(tmp_path, "0.mp3", b"audio"))
    sin_portada = android.fast_signature()
    generation = android.signature_generation

    subir(android, tmp_path, COVER, SMALL)

    assert archivos(android.root) == ["A/uno.mp3"]
    assert len(list(privada.glob("covers/*/A/*.jpg"))) == 2
    assert android.stat(COVER).size == len(COVER)
    assert b"".join(android.open_range(SMALL)) == SMALL.encode()
    assert [f.key for f in android.list()] == [COVER, "A/uno.mp3", SMALL]
    assert android.fast_signature() != sin_portada
    assert android.signature_generation > generation
    (row,) = downloader.library_scan(android)
    assert (row["thumb_key"], row["thumb_s"]) == (COVER, True)


def test_borrar_la_cancion_borra_las_portadas(android, privada, tmp_path):
    from backend.app import main

    subir(android, tmp_path, "A/uno.mp3", COVER, SMALL)

    deleted, failed = main._delete_library_files(android, ["A/uno.mp3"])

    assert (deleted, failed) == (["A/uno.mp3"], [])
    assert list(android.list()) == []
    assert list(privada.rglob("*.jpg")) == []
    with pytest.raises(FileNotFoundError):
        android.delete(COVER)


def test_cancelar_tras_el_audio_no_deja_portadas(android, privada, tmp_path):
    from backend.app.cloud.base import UploadCancelled

    hechos = []

    def cortar(done, total):
        hechos.append(done)
        if len(hechos) == 3:  # ya entraron el audio y la primera portada
            raise UploadCancelled()

    items = [(key, fuente(tmp_path, f"{i}{Path(key).suffix}", b"x"))
             for i, key in enumerate(["A/uno.mp3", COVER, SMALL])]
    with pytest.raises(UploadCancelled):
        android.put_files(items, on_bytes=cortar)
    assert archivos(android.root) == [] and list(privada.rglob("*.jpg")) == []


def test_una_portada_que_ya_estaba_en_la_biblioteca_se_lee_y_se_borra(
        privada, tmp_path):
    storage = LocalStorage(tmp_path / "Music")
    (storage.root / "A").mkdir()
    (storage.root / COVER).write_bytes(b"del pc")
    assert b"".join(storage.open_range(COVER)) == b"del pc"

    subir(storage, tmp_path, COVER)  # la nueva gana
    assert b"".join(storage.open_range(COVER)) == COVER.encode()
    assert [f.key for f in storage.list()] == [COVER]

    storage.delete(COVER)
    assert list(storage.list()) == []
    assert archivos(storage.root) == [] and list(privada.rglob("*.jpg")) == []


def test_sin_la_variable_las_portadas_van_junto_a_la_cancion(
        tmp_path, monkeypatch):
    monkeypatch.delenv("SPITIFO_STATE_DIR", raising=False)
    storage = LocalStorage(tmp_path / "Music")
    subir(storage, tmp_path, COVER, SMALL)
    assert archivos(storage.root) == [COVER, SMALL]


@pytest.mark.parametrize("name", ["backup_rules", "data_extraction_rules"])
def test_las_portadas_quedan_fuera_de_la_copia_de_seguridad(name):
    from xml.etree import ElementTree

    main = Path(__file__).resolve().parents[1] / "android/app/src/main"
    rules = ElementTree.parse(main / f"res/xml/{name}.xml")
    assert [e.attrib for e in rules.iter("exclude")] == [
        {"domain": "file", "path": "library-state/covers/"}]
    assert f"@xml/{name}" in (main / "AndroidManifest.xml").read_text("utf-8")
    kotlin = main / "kotlin/dev/spitifo/Backend.kt"
    assert '"library-state"' in kotlin.read_text("utf-8")
