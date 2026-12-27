"""Borrar de la biblioteca en la nube no espera a re-subir el indice.

Las lapidas quedan en el journal local antes de responder y el indice sube
despues. Todo OFFLINE (Drive falso).
"""
from __future__ import annotations

import pickle
import subprocess
import sys
import threading
import time
from pathlib import Path

import httpx
import pytest
from starlette.testclient import TestClient

from backend.app import main
from backend.app.cloud.index_journal import IndexJournal
from backend.app.cloud.library_index import LibraryIndex
from backend.app.main import create_app
from backend.app.storage import set_storage
from fake_drive import FakeDrive
from test_index_journal_reload import (INDEX_TTL, _keys, _put, _Reloj,  # noqa: F401
                                       _storage, _subido, _vivas, fake, reloj)
from test_journal_accounts import Token, _bajar, cuentas  # noqa: F401
from test_journal_accounts import _storage as _de_cuenta


def _tema(storage, tmp_path, nombre: str) -> tuple[str, dict]:
    """Audio y portada ya subidos al indice: `(clave, seguidoras)`."""
    audio, portada = f"A/{nombre}.m4a", f"A/{nombre}.jpg"
    _put(storage, tmp_path, audio, journal=False)
    _put(storage, tmp_path, portada, journal=False)
    return audio, {audio: [portada]}


def _con_un_tema(fake, reloj, tmp_path, device="A"):
    storage = _storage(fake, tmp_path, reloj, device)
    key, sides = _tema(storage, tmp_path, "x")
    reloj.now += 1
    return storage, key, sides


def _subidas_del_indice(storage) -> list[str]:
    subidas: list[str] = []
    original = storage._store_small

    def contar(name, data, ref=None):
        if name.startswith("index-"):
            subidas.append(name)
        return original(name, data, ref)

    storage._store_small = contar
    return subidas


def _sin_red(storage):
    original = storage._store_small

    def falla(name, data, ref=None):
        raise httpx.ConnectError("sin red")

    storage._store_small = falla
    return lambda: setattr(storage, "_store_small", original)


# ------------------------------------------------------------------ rendimiento
def test_el_borrado_de_la_app_no_sube_el_indice_antes_de_responder(
        fake, reloj, tmp_path):
    storage, key, _sides = _con_un_tema(fake, reloj, tmp_path)
    subidas = _subidas_del_indice(storage)

    deleted, failed = main._delete_library_files(storage, [key])

    assert (deleted, failed) == ([key], [])
    assert subidas == []
    assert _keys(storage) == []
    assert storage.journal_due()  # sin esperar al umbral ni a los 5 minutos


def test_la_compactacion_sube_una_vez_y_no_se_repite(fake, reloj, tmp_path):
    storage, key, sides = _con_un_tema(fake, reloj, tmp_path)
    subidas = _subidas_del_indice(storage)
    storage.delete_files([key], sides, journal=True)

    storage.compact_index_journal()

    assert len(subidas) == 1
    assert _vivas(_subido(fake)) == []
    assert not storage.journal_due()
    assert storage.journal_stats()["pending"] == 0


def test_la_api_responde_y_el_indice_sube_solo(fake, reloj, tmp_path):
    storage, key, _sides = _con_un_tema(fake, reloj, tmp_path)
    set_storage(storage)
    try:
        with TestClient(create_app()) as c:
            cortar = threading.Event()
            original = storage._store_small

            def lenta(name, data, ref=None):
                if name.startswith("index-"):
                    assert cortar.wait(10)
                return original(name, data, ref)

            storage._store_small = lenta
            r = c.post("/api/library/delete", json={"keys": [key]})

            assert r.json() == {"deleted": [key], "failed": []}
            assert _vivas(_subido(fake)) != []  # la respuesta no espero
            cortar.set()
            limite = time.monotonic() + 10
            while _vivas(_subido(fake)) and time.monotonic() < limite:
                time.sleep(0.02)
            assert _vivas(_subido(fake)) == []
    finally:
        set_storage(None)


# ----------------------------------------------------------- nunca reaparece
@pytest.mark.parametrize("cuando", ["tras-responder", "subida-cortada"])
def test_un_cierre_antes_de_subir_no_resucita_el_tema(
        fake, reloj, tmp_path, cuando):
    storage, key, sides = _con_un_tema(fake, reloj, tmp_path)
    assert storage.delete_files([key], sides, journal=True) == {}
    if cuando == "subida-cortada":
        _sin_red(storage)
        with pytest.raises(httpx.ConnectError):
            storage.compact_index_journal()
        assert storage.journal_due() and _keys(storage) == []

    reiniciado = _storage(fake, tmp_path, reloj)
    assert reiniciado.journal_due(leftover=True)
    assert _keys(reiniciado) == []
    reloj.now += INDEX_TTL + 1
    assert _keys(reiniciado) == []
    reiniciado.compact_index_journal()
    assert _vivas(_subido(fake)) == []


def test_sin_red_tras_la_papelera_el_borrado_cuenta_y_sube_despues(
        fake, reloj, tmp_path):
    storage, key, _sides = _con_un_tema(fake, reloj, tmp_path)
    volver = _sin_red(storage)

    deleted, failed = main._delete_library_files(storage, [key])

    assert (deleted, failed) == ([key], [])
    volver()
    storage.compact_index_journal()
    assert _vivas(_subido(fake)) == []


def test_otro_dispositivo_lo_ve_al_subir_el_indice(fake, reloj, tmp_path):
    a, key, sides = _con_un_tema(fake, reloj, tmp_path)
    b = _storage(fake, tmp_path, reloj, "B")
    assert key in _keys(b)

    a.delete_files([key], sides, journal=True)
    reloj.now += INDEX_TTL + 1
    assert key in _keys(b)  # hasta la subida, como mientras subia antes

    a.compact_index_journal()
    reloj.now += INDEX_TTL + 1
    assert _keys(b) == []


@pytest.mark.parametrize("fallo", ["escribir", "leer"])
def test_con_el_diario_roto_se_sube_antes_de_responder(
        fake, reloj, tmp_path, monkeypatch, fallo):
    storage, key, sides = _con_un_tema(fake, reloj, tmp_path)

    def bloqueado(*_a, **_k):
        raise PermissionError("bloqueado")

    if fallo == "escribir":
        monkeypatch.setattr(IndexJournal, "_write", bloqueado)
    else:
        monkeypatch.setattr(IndexJournal, "snapshot", lambda self: (None, 0))

    assert storage.delete_files([key], sides, journal=True) == {}
    assert _vivas(_subido(fake)) == []


def test_un_diario_perdido_deja_una_fila_que_se_puede_volver_a_borrar(
        fake, reloj, tmp_path):
    """El limite: si el diario desaparece antes de subir (datos de la app
    borrados), la nube aun lista un archivo que esta en la papelera."""
    storage, key, sides = _con_un_tema(fake, reloj, tmp_path)
    storage.delete_files([key], sides, journal=True)
    storage._journal.path.write_bytes(b"\x00basura\n")

    reiniciado = _storage(fake, tmp_path, reloj)
    assert key in _keys(reiniciado)
    assert reiniciado.delete_files([key], sides, journal=True) == {}
    reiniciado.compact_index_journal()
    assert _vivas(_subido(fake)) == []


# --------------------------------------------------------- cambios en medio
def test_un_borrado_durante_la_subida_va_en_la_siguiente(fake, reloj, tmp_path):
    storage = _storage(fake, tmp_path, reloj)
    uno, lados_uno = _tema(storage, tmp_path, "uno")
    dos, lados_dos = _tema(storage, tmp_path, "dos")
    reloj.now += 1
    storage.delete_files([uno], lados_uno, journal=True)
    original = storage._store_small

    def con_borrado_en_medio(name, data, ref=None):
        if name.startswith("index-"):
            storage._store_small = original
            reloj.now += 1
            storage.delete_files([dos], lados_dos, journal=True)
        return original(name, data, ref)

    storage._store_small = con_borrado_en_medio
    storage.compact_index_journal()

    assert dos in _vivas(_subido(fake))
    assert storage.journal_due() and _keys(storage) == []
    storage.compact_index_journal()
    assert _vivas(_subido(fake)) == []
    assert not storage.journal_due()


def test_un_borrado_durante_una_relectura_no_lo_revive(fake, reloj, tmp_path):
    storage, key, sides = _con_un_tema(fake, reloj, tmp_path)
    original = storage._read_many
    hilos: list[threading.Thread] = []

    def lenta(files):
        blobs = original(files)
        if not hilos:
            hilo = threading.Thread(
                target=storage.delete_files, args=([key], sides),
                kwargs={"journal": True})
            hilos.append(hilo)
            hilo.start()
            time.sleep(0.2)
        return blobs

    storage._read_many = lenta
    storage._load_index(force=True)
    hilos[0].join(10)

    assert not hilos[0].is_alive()
    assert _keys(storage) == []


def test_bajar_de_nuevo_antes_de_subir_gana_al_borrado(fake, reloj, tmp_path):
    storage, key, sides = _con_un_tema(fake, reloj, tmp_path)
    storage.delete_files([key], sides, journal=True)
    reloj.now += 1
    _put(storage, tmp_path, key, b"otra version")

    reiniciado = _storage(fake, tmp_path, reloj)
    assert _keys(reiniciado) == [key]
    reiniciado.compact_index_journal()
    assert _vivas(_subido(fake)) == [key]
    assert b"".join(reiniciado.open_range(key)) == b"otra version"


def test_apagar_o_cambiar_de_cuenta_sube_lo_borrado(fake, reloj, tmp_path):
    storage, key, sides = _con_un_tema(fake, reloj, tmp_path)
    storage.delete_files([key], sides, journal=True)

    storage.flush_all()

    assert _vivas(_subido(fake)) == []


def test_un_borrado_pendiente_no_pasa_a_otra_cuenta(cuentas, tmp_path):
    token = Token()
    storage = _de_cuenta(cuentas, tmp_path, token)
    storage.list()
    _bajar(storage, tmp_path, "A/x.mp3", journal=False)
    storage.delete_files(["A/x.mp3"], journal=True)

    token.cuenta = "b"
    otra = _de_cuenta(cuentas, tmp_path, token)
    otra.list()
    otra.flush_all()
    assert cuentas.indice("b") == set()

    token.cuenta = "a"
    vuelta = _de_cuenta(cuentas, tmp_path, token)
    assert vuelta.list() == []
    vuelta.compact_index_journal()
    indice = LibraryIndex.from_bytes(next(
        f["data"] for f in cuentas.drives["a"].files.values()
        if f["name"].startswith("index-")))
    assert indice.live() == []


def test_en_una_tanda_de_descarga_sube_al_cerrarla_como_antes(
        fake, reloj, tmp_path):
    storage, key, sides = _con_un_tema(fake, reloj, tmp_path)
    subidas = _subidas_del_indice(storage)

    with storage.batch_index_writes():
        storage.delete_files([key], sides, journal=True)
        assert subidas == []

    assert len(subidas) == 1
    assert _vivas(_subido(fake)) == []


# ------------------------------------------- otro dispositivo escribe el indice
@pytest.mark.parametrize("reloj_de_b", [-500.0, 0.0, 500.0],
                         ids=["atrasado", "igual", "adelantado"])
@pytest.mark.parametrize("duenio", ["A", "B"])
def test_otro_dispositivo_que_escribe_antes_de_la_subida_no_lo_revive(
        fake, reloj, tmp_path, duenio, reloj_de_b):
    """B escribe su indice entre el borrado de A y su subida, sin saber nada
    del borrado. Aunque la cancion sea de B (y su reloj vaya por delante),
    no vuelve."""
    reloj_b = _Reloj()
    reloj_b.now = reloj.now + reloj_de_b
    a = _storage(fake, tmp_path, reloj, "A")
    b = _storage(fake, tmp_path, reloj_b, "B")
    key, sides = _tema(a if duenio == "A" else b, tmp_path, "x")
    reloj.now = max(reloj.now, reloj_b.now) + 1
    assert key in _keys(a)

    a.delete_files([key], sides, journal=True)
    reloj_b.now += 10
    _put(b, tmp_path, "B/otra.mp3", journal=False)  # B re-sube su indice
    reloj.now += INDEX_TTL + 1
    assert _keys(a) == ["B/otra.mp3"]

    a.compact_index_journal()
    reloj_b.now += 10
    _put(b, tmp_path, "B/mas.mp3", journal=False)  # y otra vez despues
    for quien in (a, b, _storage(fake, tmp_path, reloj, "A"),
                  _storage(fake, tmp_path, reloj, "C")):
        reloj.now += INDEX_TTL + 1
        reloj_b.now += INDEX_TTL + 1
        assert _keys(quien) == ["B/mas.mp3", "B/otra.mp3"]


# ------------------------------------------------------ el journal, dos veces
def test_repetir_el_journal_dos_veces_no_revive_nada(fake, reloj, tmp_path):
    """Dos arranques sin red y, despues, un corte entre subir el indice y
    vaciar el journal: las mismas lineas se vuelven a aplicar."""
    storage, key, sides = _con_un_tema(fake, reloj, tmp_path)
    storage.delete_files([key], sides, journal=True)
    lineas = storage._journal.path.read_bytes()
    for _ in range(2):
        arranque = _storage(fake, tmp_path, reloj)
        _sin_red(arranque)
        assert _keys(arranque) == []
        with pytest.raises(httpx.ConnectError):
            arranque.compact_index_journal()

    for _ in range(2):
        arranque = _storage(fake, tmp_path, reloj)
        arranque.compact_index_journal()
        assert _keys(arranque) == [] and _vivas(_subido(fake)) == []
        arranque._journal.path.write_bytes(lineas)


def test_una_lapida_repetida_no_borra_la_copia_bajada_despues(
        fake, reloj, tmp_path):
    storage, key, sides = _con_un_tema(fake, reloj, tmp_path)
    storage.delete_files([key], sides, journal=True)
    lineas = storage._journal.path.read_bytes()
    storage.compact_index_journal()
    reloj.now += 1
    _put(storage, tmp_path, key, b"otra version", journal=False)
    storage._journal.path.write_bytes(lineas)

    reiniciado = _storage(fake, tmp_path, reloj)
    assert _keys(reiniciado) == [key]
    reiniciado.compact_index_journal()
    assert _vivas(_subido(fake)) == [key]


# ------------------------------------------- lectura sin candado (play de cache)
def test_lo_borrado_no_se_sirve_mientras_hay_una_relectura(
        fake, reloj, tmp_path):
    """`stat` lee la vista sin candado: la publicada tras borrar ya no lo da,
    tampoco con una relectura de la nube (vieja) a medias."""
    storage, key, sides = _con_un_tema(fake, reloj, tmp_path)
    otro, _ = _tema(storage, tmp_path, "queda")
    storage.delete_files([key], sides, journal=True)
    leyendo, seguir = threading.Event(), threading.Event()
    original = storage._read_many

    def lenta(files):
        blobs = original(files)
        leyendo.set()
        assert seguir.wait(10)
        return blobs

    storage._read_many = lenta
    hilo = threading.Thread(target=storage._load_index,
                            kwargs={"force": True})
    hilo.start()
    try:
        assert leyendo.wait(10)
        assert storage.stat(otro).size  # sin esperar la relectura
        resultado: list[object] = []

        def pedir():
            try:
                resultado.append(storage.stat(key))
            except FileNotFoundError:
                resultado.append("no esta")

        lector = threading.Thread(target=pedir)
        lector.start()
        lector.join(0.3)
        assert resultado in ([], ["no esta"])
    finally:
        seguir.set()
    hilo.join(10)
    lector.join(10)
    assert resultado == ["no esta"]


# ------------------------------------------------------- el proceso muere de golpe
_HIJO = """
import os, pickle, sys
from pathlib import Path
sys.path[:0] = [sys.argv[1], sys.argv[2]]
from test_delete_journal import _con_un_tema, _Reloj, FakeDrive

tmp = Path(sys.argv[3])
fake, reloj = FakeDrive(), _Reloj()
storage, key, sides = _con_un_tema(fake, reloj, tmp)
assert storage.delete_files([key], sides, journal=True) == {}
(tmp / "nube.pickle").write_bytes(
    pickle.dumps((fake.files, fake._next_id, reloj.now, key)))
os._exit(7)  # sin apagado, sin `flush_all`, sin cerrar nada
"""


def test_matar_el_proceso_antes_de_subir_no_resucita_el_tema(tmp_path):
    pruebas = Path(__file__).parent
    hijo = subprocess.run(
        [sys.executable, "-c", _HIJO, str(pruebas.parent), str(pruebas),
         str(tmp_path)], capture_output=True, text=True, timeout=60)
    assert hijo.returncode == 7, hijo.stderr

    nube, reloj = FakeDrive(), _Reloj()
    nube.files, nube._next_id, reloj.now, key = pickle.loads(
        (tmp_path / "nube.pickle").read_bytes())
    assert key in _vivas(_subido(nube))  # la subida no llego a ocurrir

    arranque = _storage(nube, tmp_path, reloj)
    assert arranque.journal_due(leftover=True)
    assert _keys(arranque) == []
    arranque.compact_index_journal()
    assert _vivas(_subido(nube)) == []


# ------------------------------------------------------- tras una racha de fallos
@pytest.mark.parametrize("papelera", [True, False], ids=["responde", "falla"])
def test_solo_un_borrado_hecho_corta_la_espera_de_un_fallo_anterior(
        fake, reloj, tmp_path, monkeypatch, papelera):
    """La papelera respondio: hay red, la subida no espera la racha anterior."""
    storage, key, _sides = _con_un_tema(fake, reloj, tmp_path)
    if not papelera:
        def sin_papelera(_remote_id):
            raise httpx.ConnectError("sin red")

        storage._trash = sin_papelera
    avisos: list[bool] = []
    monkeypatch.setattr(main.downloads, "compact_when_due",
                        lambda **kw: avisos.append(kw.get("reset", False)))
    set_storage(storage)
    try:
        with TestClient(create_app()) as c:
            avisos.clear()
            r = c.post("/api/library/delete", json={"keys": [key]})
            assert r.status_code == 200
            assert avisos[-1:] == [papelera]
    finally:
        set_storage(None)
