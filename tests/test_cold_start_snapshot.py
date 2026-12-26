"""La instantanea de `/api/library` (P-cold-start-1).

El escaneo puede quedar frenado por el primer analisis del antivirus. Con
instantanea persistida la respuesta sale de ella, se marca como pendiente y el
frontend pide de nuevo; una vez escaneada, la firma coincide y la respuesta es
la de siempre, con su ETag. Sin instantanea se espera al escaneo.
"""
from __future__ import annotations

import os

import pytest
from starlette.testclient import TestClient

from backend.app import main
from backend.app.storage import set_storage
from backend.app.storage.local import LocalStorage


@pytest.fixture
def library(tmp_path):
    root = tmp_path / "lib"
    root.mkdir()
    (root / "A").mkdir()
    (root / "A" / "a.mp3").write_bytes(b"x" * 8)
    storage = LocalStorage(root, device_id="d1")
    set_storage(storage)
    try:
        yield root
    finally:
        set_storage(None)


def test_la_instantanea_sobrevive_al_reinicio(library, monkeypatch):
    with TestClient(main.create_app()) as c:
        assert c.get("/api/library").json()["count"] == 1

    # Otro arranque sobre la MISMA biblioteca: la firma coincide con la de la
    # instantanea guardada, asi que no hace falta escanear para responder.
    def no_escanear(storage=None):
        raise AssertionError("el arranque tibio no debia escanear")

    monkeypatch.setattr(main, "library_scan", no_escanear)
    with TestClient(main.create_app()) as c:
        respuesta = c.get("/api/library")
        assert respuesta.json()["count"] == 1
        assert main.LIBRARY_PENDING_HEADER not in respuesta.headers


def test_un_cambio_en_disco_invalida_la_instantanea(library, monkeypatch):
    # Un cambio FUERA de la app puede tardar la ventana de reutilizacion de
    # la firma (T84): dentro de ella se sirve la instantanea, y al vencer
    # se firma de nuevo y el cambio aparece. Se reintenta como el frontend
    # hasta verlo, sin asumir un instante concreto.
    import time

    monkeypatch.setattr(main, "LIBRARY_SIGNATURE_TTL_S", 0.3)
    with TestClient(main.create_app()) as c:
        assert c.get("/api/library").json()["count"] == 1
        (library / "A" / "b.mp3").write_bytes(b"y" * 8)
        limite = time.monotonic() + main.LIBRARY_SIGNATURE_TTL_S + 10
        while True:
            if c.get("/api/library").json()["count"] == 2:
                break
            assert time.monotonic() < limite, "el cambio externo no aparecio"
            time.sleep(0.1)


def test_la_firma_cambia_con_un_veredicto_nuevo(tmp_path):
    """Un veredicto guardado cambia lo que /api/library agrega a la fila: la
    firma barata tiene que cambiar aunque el audio sea el mismo."""
    from backend.app.storage.local import LocalStorage

    root = tmp_path / "lib"
    (root / "A").mkdir(parents=True)
    (root / "A" / "a.mp3").write_bytes(b"x" * 10)
    storage = LocalStorage(root)
    antes = storage.fast_signature()
    from backend.app.fileinfo import clean_record
    storage.save_fileinfo("A/a.mp3", clean_record(
        {"verdict": "match", "at": 1_760_000_000, "bytes": 10,
         "meta": "itunes", "file": "youtube"}))
    assert storage.fast_signature() != antes


def test_la_firma_distingue_dos_raices_con_los_mismos_archivos(tmp_path):
    from backend.app.storage.local import LocalStorage

    firmas = []
    for nombre in ("uno", "dos"):
        root = tmp_path / nombre
        (root / "A").mkdir(parents=True)
        f = root / "A" / "a.mp3"
        f.write_bytes(b"x" * 10)
        os.utime(f, (1_000_000, 1_000_000))
        firmas.append(LocalStorage(root).fast_signature())
    assert firmas[0] != firmas[1]
