"""La ventana de reutilizacion de la firma de `/api/library` (T84).

Firmar recorre la carpeta entera en cada pedido (con 5.000 canciones,
~100 ms): dentro de la ventana se sirve la instantanea sin recorrer;
vencida, se firma de nuevo y un cambio fuera de la app se ve. Una
escritura de la propia app (descarga, borrado, ficha) sube la generacion
de firma del storage y invalida al instante, sin esperar a la ventana.
"""
from __future__ import annotations

import time

import pytest
from starlette.testclient import TestClient

from backend.app import main
from backend.app.storage import get_storage, set_storage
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


def _esperar_tarea(c) -> None:
    """Espera a que la vuelta de refresco en curso termine de verdad."""
    state = c.app.state.library_state
    limite = time.monotonic() + 10
    while True:
        tarea = getattr(state, "_task", None)
        if tarea is None or tarea.done():
            return
        assert time.monotonic() < limite, "la tarea de refresco no termino"
        time.sleep(0.01)


def _hasta_final(c, segundos: float = 10.0):
    """Repite como el frontend hasta una respuesta sin marca de pendiente."""
    limite = time.monotonic() + segundos
    while True:
        respuesta = c.get("/api/library?shape=compact")
        if main.LIBRARY_PENDING_HEADER not in respuesta.headers:
            return respuesta
        assert time.monotonic() < limite, "la biblioteca quedo pendiente"
        time.sleep(0.05)


def test_repetido_dentro_de_la_ventana_no_recorre_la_carpeta(
        library, monkeypatch):
    recorridos: list = []
    real = LocalStorage._scan_files

    def contado(self):
        recorridos.append(1)
        return real(self)

    monkeypatch.setattr(LocalStorage, "_scan_files", contado)

    with TestClient(main.create_app()) as c:
        primera = _hasta_final(c)
        assert primera.json()["count"] == 1
        etag = primera.headers["etag"]
        _esperar_tarea(c)

        recorridos.clear()
        repetido = c.get("/api/library?shape=compact",
                         headers={"If-None-Match": etag})
        assert repetido.status_code == 304
        assert recorridos == [], "recorrio la carpeta dentro de la ventana"

        plano = c.get("/api/library?shape=compact")
        assert plano.status_code == 200
        assert plano.json()["count"] == 1
        assert recorridos == [], "recorrio la carpeta dentro de la ventana"


def test_tras_la_ventana_un_archivo_externo_aparece(library, monkeypatch):
    # La ventana se vence a mano: con esperas reales, una maquina lenta la
    # dejaba vencer antes de tiempo o contestaba con la instantanea.
    monkeypatch.setattr(main, "LIBRARY_SIGNATURE_TTL_S", 60.0)
    monkeypatch.setattr(main, "LIBRARY_SNAPSHOT_WAIT_S", 10.0)
    with TestClient(main.create_app()) as c:
        assert _hasta_final(c).json()["count"] == 1
        _esperar_tarea(c)
        (library / "A" / "b.mp3").write_bytes(b"y" * 8)
        # Todavia dentro de la ventana: se sirve la instantanea anterior.
        assert c.get("/api/library?shape=compact").json()["count"] == 1
        c.app.state.library_state._signature_checked_at -= 61
        respuesta = c.get("/api/library?shape=compact")
        assert respuesta.json()["count"] == 2
        assert main.LIBRARY_PENDING_HEADER not in respuesta.headers


def test_una_escritura_de_la_app_invalida_al_instante(library, tmp_path):
    storage = get_storage()
    src = tmp_path / "descarga.mp3"
    src.write_bytes(b"z" * 8)
    with TestClient(main.create_app()) as c:
        primera = _hasta_final(c)
        assert primera.json()["count"] == 1
        etag_viejo = primera.headers["etag"]

        # Una descarga de la propia app: put_file sube la generacion y el
        # pedido siguiente no reutiliza la firma, aunque la ventana no
        # haya vencido.
        storage.put_file("A/b.mp3", src)
        respuesta = c.get("/api/library?shape=compact",
                          headers={"If-None-Match": etag_viejo})
        assert respuesta.status_code == 200
        assert respuesta.json()["count"] == 2

        # Un borrado de la propia app: igual, al instante.
        storage.delete("A/b.mp3")
        assert c.get("/api/library?shape=compact").json()["count"] == 1

        # Una ficha fileinfo nueva sube la generacion y se ve al instante:
        # cambia el ETag, asi que el condicional ya no es un 304.
        from backend.app.fileinfo import clean_record

        antes = storage.signature_generation
        storage.save_fileinfo("A/a.mp3", clean_record(
            {"verdict": "match", "at": 1_760_000_000, "bytes": 8,
             "meta": "itunes", "file": "youtube"}))
        assert storage.signature_generation > antes
        etag = c.get("/api/library?shape=compact").headers["etag"]
        assert etag != etag_viejo
