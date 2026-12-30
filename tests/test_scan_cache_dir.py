"""`SPITIFO_SCAN_CACHE_DIR`: donde van la cache de etiquetas y la instantanea.

En Android la biblioteca esta en la Music publica y ahi solo se puede escribir
audio: sin una carpeta privada cada arranque volvia a leer las etiquetas de
todas las canciones. Aqui ese rechazo se imita con un `.spitifo` que es un
archivo, asi que nada puede escribirse dentro.
"""
from __future__ import annotations

import os
import shutil
import time
from pathlib import Path

import pytest
from mutagen.id3 import ID3, TIT2
from starlette.testclient import TestClient

from backend.app import main
from backend.app.storage import set_storage
from backend.app.storage import local
from backend.app.storage.local import LocalStorage

ENV = "SPITIFO_SCAN_CACHE_DIR"


def _cancion(root: Path, key: str, titulo: str = "Uno") -> Path:
    p = root / key
    p.parent.mkdir(parents=True, exist_ok=True)
    # Unas tramas MPEG: sin ellas mutagen no reconoce el MP3 ni sus etiquetas.
    p.write_bytes((b"\xff\xfb\x90\x00" + bytes(413)) * 8)
    tags = ID3()
    tags.add(TIT2(encoding=3, text=titulo))
    tags.save(p)
    return p


def _android(root: Path) -> Path:
    """Biblioteca en la que no se puede guardar estado, como en el telefono."""
    root.mkdir(parents=True, exist_ok=True)
    (root / ".spitifo").write_bytes(b"")
    return root


def _titulos(root: Path) -> dict[str, str]:
    return {f.key: f.title for f in LocalStorage(root).list()}


@pytest.fixture
def lecturas(monkeypatch):
    llamadas: list[str] = []
    real = local._media_info

    def espia(p):
        llamadas.append(p.name)
        return real(p)

    monkeypatch.setattr(local, "_media_info", espia)
    return llamadas


@pytest.fixture
def privada(tmp_path, monkeypatch):
    base = tmp_path / "privada"
    monkeypatch.setenv(ENV, str(base))
    return base


def test_sin_la_variable_todo_sigue_en_la_biblioteca(tmp_path, monkeypatch):
    monkeypatch.delenv(ENV, raising=False)
    _cancion(tmp_path, "A/uno.mp3")
    list(LocalStorage(tmp_path).list())
    assert local.scan_cache_dir(tmp_path) == tmp_path / ".spitifo"
    assert (tmp_path / ".spitifo" / "media-cache.sqlite3").is_file()


def test_no_relee_etiquetas_si_la_biblioteca_no_admite_escribir(
        tmp_path, privada, lecturas):
    root = _android(tmp_path / "lib")
    _cancion(root, "A/uno.mp3")
    _titulos(root)
    lecturas.clear()
    assert _titulos(root) == {"A/uno.mp3": "Uno"}
    assert lecturas == []


def test_dos_bibliotecas_no_comparten_fichas(tmp_path, privada):
    a, b = _android(tmp_path / "a"), _android(tmp_path / "b")
    uno = _cancion(a, "A/x.mp3", "Alfa")
    dos = _cancion(b, "A/x.mp3", "Beta")
    # Mismo tamano y fecha: solo la carpeta las distingue.
    os.utime(dos, (uno.stat().st_atime, uno.stat().st_mtime))
    assert uno.stat().st_size == dos.stat().st_size
    assert _titulos(a) == {"A/x.mp3": "Alfa"}
    assert _titulos(b) == {"A/x.mp3": "Beta"}
    assert _titulos(a) == {"A/x.mp3": "Alfa"}


def test_borrar_la_carpeta_privada_cuesta_un_solo_reescaneo(
        tmp_path, privada, lecturas):
    root = _android(tmp_path / "lib")
    _cancion(root, "A/uno.mp3")
    _titulos(root)
    shutil.rmtree(privada)
    lecturas.clear()
    assert _titulos(root) == {"A/uno.mp3": "Uno"}
    assert _titulos(root) == {"A/uno.mp3": "Uno"}
    assert lecturas == ["uno.mp3"]


def test_una_cache_vieja_en_la_biblioteca_no_se_lee(
        tmp_path, monkeypatch, lecturas):
    monkeypatch.delenv(ENV, raising=False)
    p = _cancion(tmp_path, "A/uno.mp3", "Vie")
    _titulos(tmp_path)
    antes = p.stat()
    _cancion(tmp_path, "A/uno.mp3", "Nue")
    os.utime(p, (antes.st_atime, antes.st_mtime))
    monkeypatch.setenv(ENV, str(tmp_path.parent / f"{tmp_path.name}-privada"))
    lecturas.clear()
    assert _titulos(tmp_path) == {"A/uno.mp3": "Nue"}
    assert _titulos(tmp_path) == {"A/uno.mp3": "Nue"}
    assert lecturas == ["uno.mp3"]


def _cargar(root: Path) -> list[dict]:
    """Un arranque de la app: pide la biblioteca hasta que deja de estar
    pendiente."""
    set_storage(LocalStorage(root, device_id="d1"))
    try:
        with TestClient(main.create_app()) as c:
            limite = time.monotonic() + 10
            while True:
                r = c.get("/api/library")
                assert r.status_code == 200
                if main.LIBRARY_PENDING_HEADER not in r.headers:
                    return r.json()["files"]
                assert time.monotonic() < limite, "sigue pendiente"
                time.sleep(0.05)
    finally:
        set_storage(None)


def _filas(root: Path) -> dict[str, str]:
    return {f["key"]: f["title"] for f in _cargar(root)}


def test_la_instantanea_se_guarda_en_la_carpeta_privada(
        tmp_path, privada, monkeypatch):
    root = _android(tmp_path / "lib")
    _cancion(root, "A/uno.mp3")
    _filas(root)
    assert (local.scan_cache_dir(root) / "library-snapshot.sqlite3").is_file()

    def no_escanear(storage=None):
        raise AssertionError("el arranque tibio no debia escanear")

    monkeypatch.setattr(main, "library_scan", no_escanear)
    assert _filas(root) == {"A/uno.mp3": "Uno"}


def test_cambios_entre_arranques(tmp_path, privada):
    root = _android(tmp_path / "lib")
    _cancion(root, "A/editada.mp3", "Antes")
    borrada = _cancion(root, "A/borrada.mp3", "Borrada")
    _filas(root)
    borrada.unlink()
    _cancion(root, "A/editada.mp3", "Despues, mas largo")
    _cancion(root, "A/nueva.mp3", "Nueva")
    assert _filas(root) == {"A/editada.mp3": "Despues, mas largo",
                            "A/nueva.mp3": "Nueva"}


@pytest.mark.parametrize("rotura", ["no_se_puede_crear", "corrupta"])
def test_una_carpeta_privada_rota_no_rompe_la_biblioteca(
        tmp_path, privada, rotura):
    root = _android(tmp_path / "lib")
    _cancion(root, "A/uno.mp3")
    if rotura == "no_se_puede_crear":
        privada.write_bytes(b"")
    else:
        carpeta = local.scan_cache_dir(root)
        carpeta.mkdir(parents=True)
        for db in ("media-cache.sqlite3", "library-snapshot.sqlite3"):
            (carpeta / db).write_bytes(b"no es sqlite" * 100)
    for _ in range(2):
        assert _filas(root) == {"A/uno.mp3": "Uno"}
        assert _titulos(root) == {"A/uno.mp3": "Uno"}


def test_android_pasa_la_variable():
    kotlin = (Path(__file__).resolve().parents[1] / "android" / "app" / "src"
              / "main" / "kotlin" / "dev" / "spitifo" / "Backend.kt")
    assert f'"{ENV}"' in kotlin.read_text("utf-8")
