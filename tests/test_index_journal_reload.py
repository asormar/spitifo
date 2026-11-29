"""El diario del indice sigue visible despues de releer la nube.

Lo que una descarga anoto solo en el journal local todavia no esta en
`index-<device>.json`: ninguna relectura (TTL, forzada, o por lo que subio otro
dispositivo) puede esconderlo, ni una linea vieja del journal puede pisar un
cambio posterior. Todo OFFLINE: `FakeDrive` y reloj falso.
"""
from __future__ import annotations

from pathlib import Path

import httpx
import pytest

from backend.app.cloud.base import INDEX_TTL
from backend.app.cloud.drive import DriveStorage
from backend.app.cloud.library_index import LibraryIndex
from fake_drive import FakeDrive


class _FakeTokens:
    def access_token(self) -> str:
        return "test-token"


class _Reloj:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


@pytest.fixture
def fake() -> FakeDrive:
    return FakeDrive()


@pytest.fixture
def reloj() -> _Reloj:
    return _Reloj()


def _storage(fake: FakeDrive, tmp_path: Path, reloj: _Reloj,
             device: str = "A") -> DriveStorage:
    client = httpx.Client(transport=httpx.MockTransport(fake))
    return DriveStorage(_FakeTokens(), client, device, clock=reloj,
                        journal_dir=tmp_path / f"data-{device}")


def _put(storage: DriveStorage, tmp_path: Path, key: str,
         data: bytes = b"audio", journal: bool = True) -> None:
    src = tmp_path / f"origen-{key.replace('/', '_')}"
    src.write_bytes(data)
    storage.put_files([(key, src)], journal=journal)


def _keys(storage: DriveStorage) -> list[str]:
    return [f.key for f in storage.list()]


def _subido(fake: FakeDrive, device: str = "A") -> LibraryIndex:
    ids = [fid for fid, f in fake.files.items()
           if f["name"] == f"index-{device}.json"]
    assert len(ids) == 1
    return LibraryIndex.from_bytes(fake.data_of(ids[0]))


def _vivas(index: LibraryIndex) -> list[str]:
    return [e.key for e in index.live()]


def test_lo_recien_bajado_sigue_visible_tras_el_ttl(fake, reloj, tmp_path):
    """La secuencia del fallo: indice ya subido, una descarga al diario, TTL."""
    storage = _storage(fake, tmp_path, reloj)
    _put(storage, tmp_path, "A/old.mp3", journal=False)
    reloj.now += 1
    _put(storage, tmp_path, "A/new1.mp3")
    assert _keys(storage) == ["A/new1.mp3", "A/old.mp3"]

    for _ in range(3):
        reloj.now += INDEX_TTL + 1
        assert _keys(storage) == ["A/new1.mp3", "A/old.mp3"]
    assert storage.stat("A/new1.mp3").size == 5
    assert b"".join(storage.open_range("A/new1.mp3")) == b"audio"

    reloj.now += INDEX_TTL + 1
    _put(storage, tmp_path, "A/new2.mp3")
    todas = ["A/new1.mp3", "A/new2.mp3", "A/old.mp3"]
    assert _keys(storage) == todas
    assert _vivas(_subido(fake)) == ["A/old.mp3"], "releer no sube nada"

    storage.compact_index_journal()
    assert storage.journal_stats()["pending"] == 0
    assert _vivas(_subido(fake)) == todas
    reloj.now += INDEX_TTL + 1
    assert _keys(storage) == todas


def test_lo_recien_bajado_sigue_visible_tras_una_relectura_forzada(
        fake, reloj, tmp_path):
    storage = _storage(fake, tmp_path, reloj)
    _put(storage, tmp_path, "A/old.mp3", journal=False)
    reloj.now += 1
    _put(storage, tmp_path, "A/new1.mp3")

    # Una clave que no existe fuerza la relectura.
    with pytest.raises(FileNotFoundError):
        storage.stat("A/no-esta.mp3")
    assert _keys(storage) == ["A/new1.mp3", "A/old.mp3"]
    assert storage.stat("A/new1.mp3").size == 5


def test_otro_dispositivo_sube_y_se_ven_las_dos_cosas(fake, reloj, tmp_path):
    a = _storage(fake, tmp_path, reloj, "A")
    b = _storage(fake, tmp_path, reloj, "B")
    _put(a, tmp_path, "A/old.mp3", journal=False)
    reloj.now += 1
    _put(a, tmp_path, "A/new1.mp3")
    reloj.now += 1
    _put(b, tmp_path, "B/b1.mp3", journal=False)

    # Relectura forzada: la pide la clave que A todavia no conoce.
    assert a.stat("B/b1.mp3").size == 5
    todas = ["A/new1.mp3", "A/old.mp3", "B/b1.mp3"]
    assert _keys(a) == todas

    reloj.now += 1
    _put(b, tmp_path, "B/b2.mp3", journal=False)
    reloj.now += INDEX_TTL + 1
    assert _keys(a) == sorted([*todas, "B/b2.mp3"])

    a.compact_index_journal()
    assert _vivas(_subido(fake, "A")) == ["A/new1.mp3", "A/old.mp3"], (
        "A no copia en su archivo lo que es de B")


def test_un_borrado_mas_nuevo_de_otro_dispositivo_gana_al_diario(
        fake, reloj, tmp_path):
    a = _storage(fake, tmp_path, reloj, "A")
    b = _storage(fake, tmp_path, reloj, "B")
    _put(a, tmp_path, "A/new1.mp3")
    a.compact_index_journal()
    reloj.now += 1
    _put(a, tmp_path, "A/new2.mp3")
    a.compact_index_journal()
    # new2 queda otra vez pendiente en el diario de A.
    reloj.now += 1
    _put(a, tmp_path, "A/new2.mp3", b"otro audio")
    reloj.now += 1
    b.delete("A/new2.mp3")

    reloj.now += INDEX_TTL + 1
    assert _keys(a) == ["A/new1.mp3"]
    a.compact_index_journal()
    assert _keys(a) == ["A/new1.mp3"]


def test_un_reemplazo_pendiente_manda_sobre_la_copia_de_la_nube(
        fake, reloj, tmp_path):
    storage = _storage(fake, tmp_path, reloj)
    _put(storage, tmp_path, "A/x.mp3", b"v1", journal=False)
    reloj.now += 1
    _put(storage, tmp_path, "A/x.mp3", b"version 2")

    reloj.now += INDEX_TTL + 1
    assert _keys(storage) == ["A/x.mp3"]
    assert storage.stat("A/x.mp3").size == 9


@pytest.mark.parametrize("avance", [1.0, 0.0, -5.0],
                         ids=["despues", "mismo-instante", "reloj-atrasado"])
def test_borrar_lo_que_estaba_en_el_diario_no_lo_resucita(
        fake, reloj, tmp_path, avance):
    """El borrado sube el indice enseguida, pero la linea vieja del diario sigue
    ahi: ni una relectura ni la compactacion la pueden volver a aplicar."""
    storage = _storage(fake, tmp_path, reloj)
    _put(storage, tmp_path, "A/new1.mp3")
    _put(storage, tmp_path, "A/new2.mp3")
    reloj.now += avance
    storage.delete("A/new1.mp3")

    reloj.now += INDEX_TTL + 10
    assert _keys(storage) == ["A/new2.mp3"]
    storage.compact_index_journal()
    assert _vivas(_subido(fake)) == ["A/new2.mp3"]
    reloj.now += INDEX_TTL + 1
    assert _keys(storage) == ["A/new2.mp3"]


def test_un_borrado_sin_subir_sobrevive_a_un_reinicio(fake, reloj, tmp_path):
    storage = _storage(fake, tmp_path, reloj)
    _put(storage, tmp_path, "A/new1.mp3")
    original = storage._store_small

    def sin_red(name, data, ref=None):
        raise httpx.ConnectError("sin red")

    storage._store_small = sin_red
    reloj.now += 1
    with pytest.raises(httpx.ConnectError):
        storage.delete("A/new1.mp3")
    storage._store_small = original

    reiniciado = _storage(fake, tmp_path, reloj)
    assert _keys(reiniciado) == []
    reiniciado.compact_index_journal()
    assert _vivas(_subido(fake)) == []


def test_una_linea_vieja_no_pisa_lo_ya_compactado(fake, reloj, tmp_path):
    """El corte entre subir el indice y vaciar el diario deja lineas ya subidas.
    Si la nube tiene algo mas nuevo para esa clave, gana la nube."""
    storage = _storage(fake, tmp_path, reloj)
    _put(storage, tmp_path, "A/x.mp3", b"v1")
    viejo = storage._journal.path.read_bytes()
    storage.compact_index_journal()
    reloj.now += 1
    _put(storage, tmp_path, "A/x.mp3", b"version 2", journal=False)
    storage._journal.path.write_bytes(viejo)

    reiniciado = _storage(fake, tmp_path, reloj)
    assert reiniciado.stat("A/x.mp3").size == 9
    reloj.now += INDEX_TTL + 1
    assert reiniciado.stat("A/x.mp3").size == 9
    reiniciado.compact_index_journal()
    assert _subido(fake).entries["A/x.mp3"].size == 9
    assert reiniciado.journal_stats()["pending"] == 0


def test_compactar_antes_de_leer_nada_no_pisa_el_indice_propio(
        fake, reloj, tmp_path):
    primero = _storage(fake, tmp_path, reloj)
    _put(primero, tmp_path, "A/old.mp3", journal=False)
    reloj.now += 1
    _put(primero, tmp_path, "A/new1.mp3")

    reiniciado = _storage(fake, tmp_path, reloj)
    reiniciado.compact_index_journal()
    assert _vivas(_subido(fake)) == ["A/new1.mp3", "A/old.mp3"]


def test_una_descarga_durante_la_compactacion_sigue_visible(
        fake, reloj, tmp_path):
    storage = _storage(fake, tmp_path, reloj)
    _put(storage, tmp_path, "A/new1.mp3")
    original = storage._store_small

    def con_descarga_en_medio(name, data, ref=None):
        if name.startswith("index-"):
            reloj.now += 1
            _put(storage, tmp_path, "A/new2.mp3")
        return original(name, data, ref)

    storage._store_small = con_descarga_en_medio
    storage.compact_index_journal()
    storage._store_small = original

    assert _vivas(_subido(fake)) == ["A/new1.mp3"]
    reloj.now += INDEX_TTL + 1
    assert _keys(storage) == ["A/new1.mp3", "A/new2.mp3"]
    storage.compact_index_journal()
    assert _vivas(_subido(fake)) == ["A/new1.mp3", "A/new2.mp3"]


def test_reintento_de_lectura_no_se_bloquea_con_una_subida(fake, reloj, tmp_path):
    """`_write_own` relee con `_index_lock` tomado; si eso subia antes, se
    bloqueaba con otra subida que ya tenia `_index_flush_lock`."""
    import threading
    import time

    s = _storage(fake, tmp_path, reloj)
    _put(s, tmp_path, "A/old.mp3", journal=False)
    reloj.now += INDEX_TTL + 1

    original_list = s._list_small
    original_parse = s._parse_small
    otra_lista = threading.Event()
    fallos = [1]

    def list_lento(*a, **kw):
        if threading.current_thread().name == "D" and not otra_lista.is_set():
            x = threading.Thread(target=s.flush_index, name="X", daemon=True)
            x.start()
            time.sleep(0.3)
            otra_lista.set()
        return original_list(*a, **kw)

    def parse_falla(rf, blob, parse):
        if rf.name == "index-A.json" and fallos[0]:
            fallos[0] -= 1
            raise httpx.ConnectError("lectura cortada")
        return original_parse(rf, blob, parse)

    s._list_small = list_lento
    s._parse_small = parse_falla
    d = threading.Thread(
        target=lambda: s._write_own(lambda own: own.remove("A/old.mp3", reloj.now)),
        name="D", daemon=True)
    d.start()
    d.join(5)
    assert not d.is_alive(), "bloqueo mutuo entre _write_own y flush_index"
