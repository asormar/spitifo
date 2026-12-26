"""El primer escaneo de una carpeta nueva ensena la lista antes de leer las
etiquetas (T85).

Sin instantanea, `/api/library` esperaba al escaneo entero y leer las
etiquetas es lo lento. Ahora la primera respuesta sale con lo que dicen los
nombres (sin duracion, titulo ni artista), marcada como pendiente y con
`leidas/total`; cada pedido siguiente trae mas filas completas y la ultima es
la de siempre. Una biblioteca ya leida se abre como antes.
"""
from __future__ import annotations

import threading
import time

import pytest
from starlette.testclient import TestClient

from backend.app import main
from backend.app.downloader import library_scan
from backend.app.executors import STORAGE_EXECUTOR, STORAGE_WORKERS
from backend.app.fileinfo import with_checks
from backend.app.silence import with_silence
from backend.app.storage import set_storage
from backend.app.storage import local as local_module
from backend.app.storage.local import LocalStorage

TOTAL = 240  # por encima de LIBRARY_PARTIAL_MIN_UNREAD


@pytest.fixture
def puerta(monkeypatch):
    """Las etiquetas se leen solo cuando el test suelta permisos."""
    permisos = threading.Semaphore(0)

    def leer(path):
        permisos.acquire()
        return (12.5, f"Titulo {path.stem}", "Artista Leido", "Album Leido",
                1, 1, None)

    monkeypatch.setattr(local_module, "_media_info", leer)
    try:
        yield permisos
    finally:
        permisos.release(100_000)  # que ningun lector quede colgado
        # Un escaneo sigue en el pool de storage tras cerrar la app: se espera
        # a que todos sus hilos queden libres. Si no, sus lecturas caen en el
        # doble de `_media_info` del test siguiente.
        libres = threading.Barrier(STORAGE_WORKERS)
        for f in [STORAGE_EXECUTOR.submit(libres.wait, 10)
                  for _ in range(STORAGE_WORKERS)]:
            f.result(15)


def _carpeta(tmp_path, total=TOTAL, nombre="lib"):
    root = tmp_path / nombre
    for n in range(total):
        carpeta = root / f"Carpeta {n % 12:02d}"
        carpeta.mkdir(parents=True, exist_ok=True)
        (carpeta / f"Pista {n:03d}.mp3").write_bytes(b"x" * 16)
    return root


@pytest.fixture
def biblioteca(tmp_path):
    root = _carpeta(tmp_path)
    set_storage(LocalStorage(root, device_id="d1"))
    try:
        yield root
    finally:
        set_storage(None)


def _filas(respuesta):
    d = respuesta.json()
    return [dict(zip(d["fields"], fila)) for fila in d["rows"]]


def _leidas(respuesta):
    leidas, total = respuesta.headers[main.LIBRARY_PROGRESS_HEADER].split("/")
    return int(leidas), int(total)


def _hasta(c, cuando, url="/api/library?shape=compact", segundos=10.0):
    limite = time.monotonic() + segundos
    while True:
        respuesta = c.get(url)
        if cuando(respuesta):
            return respuesta
        assert time.monotonic() < limite, "la biblioteca no llego a ese punto"
        time.sleep(0.05)


def _final(respuesta):
    return main.LIBRARY_PENDING_HEADER not in respuesta.headers


def test_la_primera_respuesta_sale_antes_de_leer_las_etiquetas(biblioteca,
                                                               puerta):
    with TestClient(main.create_app()) as c:
        inicio = time.monotonic()
        r = c.get("/api/library?shape=compact")  # la puerta sigue cerrada
        assert time.monotonic() - inicio < 5

        assert r.status_code == 200
        assert r.headers[main.LIBRARY_PENDING_HEADER] == "1"
        assert _leidas(r) == (0, TOTAL)
        assert r.json()["count"] == TOTAL
        assert "unread" in r.json()["fields"]
        filas = _filas(r)
        assert len(filas) == TOTAL
        for fila in filas:
            assert fila["unread"] is True
            assert fila["duration_s"] is None
            assert fila["title"] is None and fila["artist"] is None
            # Lo que la interfaz usa para poner titulo y artista.
            assert fila["filename"].startswith("Pista ")
            assert fila["folder"].startswith("Carpeta ")
            assert fila["kind"] == "audio"
        # Ya van en el orden final de la biblioteca: lo mas nuevo primero.
        modificados = [f["modified"] for f in filas]
        assert modificados == sorted(modificados, reverse=True)


def test_los_pedidos_siguientes_traen_mas_filas_completas(biblioteca, puerta):
    with TestClient(main.create_app()) as c:
        primera = c.get("/api/library?shape=compact")
        orden = [f["key"] for f in _filas(primera)]

        puerta.release(100)
        r = _hasta(c, lambda x: _leidas(x)[0] == 100)
        filas = _filas(r)
        assert _leidas(r) == (100, TOTAL)
        assert [f["key"] for f in filas] == orden  # nadie cambio de sitio
        leidas = [f for f in filas if not f["unread"]]
        assert len(leidas) == 100
        for fila in leidas:
            assert fila["duration_s"] == 12.5
            assert fila["artist"] == "Artista Leido"
            assert fila["title"].startswith("Titulo Pista ")
        assert sum(1 for f in filas if f["unread"]) == TOTAL - 100
        assert main.LIBRARY_PENDING_HEADER in r.headers

        puerta.release(TOTAL)
        r = _hasta(c, _final)
        assert r.json()["count"] == TOTAL
        # La biblioteca terminada tampoco mueve ninguna fila.
        assert [f["key"] for f in _filas(r)] == orden


def test_la_respuesta_final_es_la_de_siempre(biblioteca, puerta):
    puerta.release(100_000)
    with TestClient(main.create_app()) as c:
        r = _hasta(c, _final)
        assert main.LIBRARY_PROGRESS_HEADER not in r.headers
        d = r.json()
        assert "unread" not in d["fields"]
        assert d["fields"] == list(main.COMPACT_FIELDS)
        assert d["count"] == TOTAL

    # El mismo contenido por el camino de siempre (cache de media ya llena).
    otro = LocalStorage(biblioteca, device_id="d1")
    filas = with_silence(with_checks(library_scan(otro), otro.load_fileinfo()),
                         otro.load_silence())
    esperado, _ = main._library_body(otro.describe(), filas, True)
    assert r.content == esperado


def test_la_respuesta_final_con_la_puerta_cerrada_y_abierta_a_mitad(
        biblioteca, puerta):
    """Pasar por la lista parcial no cambia la biblioteca terminada."""
    with TestClient(main.create_app()) as c:
        assert main.LIBRARY_PENDING_HEADER in c.get(
            "/api/library?shape=compact").headers
        puerta.release(100_000)
        r = _hasta(c, _final)
        filas = _filas(r)
        assert len(filas) == TOTAL
        assert all("unread" not in f for f in filas)
        assert all(f["duration_s"] == 12.5 for f in filas)
        modificados = [f["modified"] for f in filas]
        assert modificados == sorted(modificados, reverse=True)


def test_la_forma_clasica_tambien_marca_las_filas_sin_leer(biblioteca, puerta):
    with TestClient(main.create_app()) as c:
        r = c.get("/api/library")
        assert main.LIBRARY_PENDING_HEADER in r.headers
        files = r.json()["files"]
        assert len(files) == TOTAL
        assert all(f["unread"] is True and f["duration_s"] is None
                   for f in files)

        puerta.release(100_000)
        r = _hasta(c, _final, url="/api/library")
        assert all("unread" not in f for f in r.json()["files"])
        assert all(f["duration_s"] == 12.5 for f in r.json()["files"])


def test_una_biblioteca_ya_leida_se_abre_como_antes(biblioteca, puerta):
    puerta.release(100_000)
    with TestClient(main.create_app()) as c:
        _hasta(c, _final)

    # Otro arranque: con la instantanea guardada no hay lista parcial.
    with TestClient(main.create_app()) as c:
        r = c.get("/api/library?shape=compact")
        assert r.json()["count"] == TOTAL
        assert main.LIBRARY_PENDING_HEADER not in r.headers
        assert main.LIBRARY_PROGRESS_HEADER not in r.headers
        assert "unread" not in r.json()["fields"]


def test_con_la_cache_de_media_llena_y_sin_instantanea_no_hay_parcial(
        biblioteca, puerta):
    puerta.release(100_000)
    with TestClient(main.create_app()) as c:
        _hasta(c, _final)
    # Sin la instantanea pero con las etiquetas ya leidas: nada que esperar.
    (biblioteca / ".spitifo" / "library-snapshot.sqlite3").unlink()
    with TestClient(main.create_app()) as c:
        r = c.get("/api/library?shape=compact")
        assert r.json()["count"] == TOTAL
        assert main.LIBRARY_PENDING_HEADER not in r.headers
        assert main.LIBRARY_PROGRESS_HEADER not in r.headers


def test_con_pocos_archivos_sin_leer_se_espera_como_siempre(tmp_path, puerta):
    root = _carpeta(tmp_path, total=5, nombre="pocas")
    set_storage(LocalStorage(root, device_id="d1"))
    try:
        puerta.release(100_000)
        with TestClient(main.create_app()) as c:
            r = c.get("/api/library?shape=compact")
            assert r.json()["count"] == 5
            assert main.LIBRARY_PENDING_HEADER not in r.headers
            assert main.LIBRARY_PROGRESS_HEADER not in r.headers
    finally:
        set_storage(None)


def test_con_canciones_nuevas_y_biblioteca_leida_no_hay_parcial(biblioteca,
                                                                puerta):
    """Solo una biblioteca sin nada que ensenar usa la lista parcial: con una
    instantanea, las canciones nuevas siguen el camino de siempre."""
    puerta.release(100_000)
    with TestClient(main.create_app()) as c:
        _hasta(c, _final)
    for n in range(TOTAL, TOTAL + 250):
        (biblioteca / "Nueva").mkdir(exist_ok=True)
        (biblioteca / "Nueva" / f"Tema {n}.mp3").write_bytes(b"y" * 16)
    with TestClient(main.create_app()) as c:
        r = _hasta(c, _final)
        assert main.LIBRARY_PROGRESS_HEADER not in r.headers
        assert r.json()["count"] == TOTAL + 250


def test_un_storage_sin_recorrido_firmado_sigue_igual(tmp_path, puerta):
    """Lo que no ofrece `signed_scan` (otro adapter) no tiene lista parcial."""
    root = _carpeta(tmp_path, nombre="otro")
    real = LocalStorage(root, device_id="d1")

    class SinParcial:
        def __getattr__(self, nombre):
            if nombre in ("signed_scan", "unread_files"):
                raise AttributeError(nombre)
            return getattr(real, nombre)

    set_storage(SinParcial())
    try:
        puerta.release(100_000)
        with TestClient(main.create_app()) as c:
            r = c.get("/api/library?shape=compact")
            assert r.json()["count"] == TOTAL
            assert main.LIBRARY_PENDING_HEADER not in r.headers
            assert main.LIBRARY_PROGRESS_HEADER not in r.headers
    finally:
        set_storage(None)


def test_una_carpeta_vacia_no_se_marca_como_parcial(tmp_path, puerta):
    root = tmp_path / "vacia"
    root.mkdir()
    set_storage(LocalStorage(root, device_id="d1"))
    try:
        with TestClient(main.create_app()) as c:
            r = c.get("/api/library?shape=compact")
            assert r.json()["count"] == 0
            assert main.LIBRARY_PROGRESS_HEADER not in r.headers
    finally:
        set_storage(None)


def test_las_filas_sin_leer_se_pueden_reproducir(biblioteca, puerta):
    """El archivo existe: el audio sale por su clave aunque nadie lo haya
    leido todavia."""
    with TestClient(main.create_app()) as c:
        fila = _filas(c.get("/api/library?shape=compact"))[0]
        assert fila["unread"] is True
        r = c.get("/api/audio", params={"key": fila["key"]})
        assert r.status_code in (200, 206)
        assert r.content == b"x" * 16
