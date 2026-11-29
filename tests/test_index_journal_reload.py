"""El diario del indice sigue visible despues de releer la nube.

Lo que una descarga anoto solo en el journal local todavia no esta en
`index-<device>.json`: ninguna relectura (TTL, forzada, o por lo que subio otro
dispositivo) puede esconderlo, ni una linea vieja del journal puede pisar un
cambio posterior. Todo OFFLINE: `FakeDrive` y reloj falso.
"""
from __future__ import annotations

from dataclasses import replace
from pathlib import Path

import httpx
import pytest

from backend.app.cloud import index_journal
from backend.app.cloud.base import INDEX_TTL
from backend.app.cloud.drive import DriveStorage
from backend.app.cloud.index_journal import IndexJournal
from backend.app.cloud.library_index import IndexEntry, LibraryIndex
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
    storage.put_files([(key, _origen(tmp_path, key, data))], journal=journal)


def _origen(tmp_path: Path, key: str, data: bytes) -> Path:
    src = tmp_path / f"origen-{key.replace('/', '_')}"
    src.write_bytes(data)
    return src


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


# ------------------------------------------------ reloj atrasado (N133-reloj)
def _sin_red(storage: DriveStorage, accion) -> None:
    """Corre `accion` con la subida de archivos chicos cortada."""
    original = storage._store_small

    def falla(name, data, ref=None):
        raise httpx.ConnectError("sin red")

    storage._store_small = falla
    try:
        with pytest.raises(httpx.ConnectError):
            accion()
    finally:
        storage._store_small = original


def _sigue_borrado(fake, reloj, tmp_path, key: str = "A/x.mp3") -> None:
    """Proceso nuevo: la clave no vuelve ni al leer ni al compactar."""
    reiniciado = _storage(fake, tmp_path, reloj)
    assert key not in _keys(reiniciado)
    reiniciado.compact_index_journal()
    assert key not in _vivas(_subido(fake))
    reloj.now += INDEX_TTL + 1
    assert key not in _keys(reiniciado)
    assert key not in _keys(_storage(fake, tmp_path, reloj))


@pytest.mark.parametrize("en_diario", [True, False],
                         ids=["pendiente-en-diario", "ya-compactado"])
@pytest.mark.parametrize("avance", [1.0, 0.0, -500.0],
                         ids=["despues", "mismo-instante", "reloj-atrasado"])
def test_un_borrado_sin_subir_gana_a_la_copia_de_la_nube(
        fake, reloj, tmp_path, avance, en_diario):
    storage = _storage(fake, tmp_path, reloj)
    _put(storage, tmp_path, "A/x.mp3", b"v1", journal=False)
    if en_diario:
        reloj.now += 1
        _put(storage, tmp_path, "A/x.mp3", b"version 2")
    reloj.now += avance
    _sin_red(storage, lambda: storage.delete("A/x.mp3"))

    _sigue_borrado(fake, reloj, tmp_path)


def test_bajar_de_nuevo_con_el_reloj_atrasado_gana_al_borrado(
        fake, reloj, tmp_path):
    storage = _storage(fake, tmp_path, reloj)
    _put(storage, tmp_path, "A/x.mp3", b"v1", journal=False)
    reloj.now += 1
    storage.delete("A/x.mp3")
    reloj.now -= 500
    _put(storage, tmp_path, "A/x.mp3", b"version 2")
    assert _keys(storage) == ["A/x.mp3"]

    reiniciado = _storage(fake, tmp_path, reloj)
    assert reiniciado.stat("A/x.mp3").size == 9
    reiniciado.compact_index_journal()
    assert _vivas(_subido(fake)) == ["A/x.mp3"]
    assert _subido(fake).entries["A/x.mp3"].size == 9


def test_borrar_bajar_y_borrar_con_el_reloj_cada_vez_mas_atrasado(
        fake, reloj, tmp_path):
    storage = _storage(fake, tmp_path, reloj)
    _put(storage, tmp_path, "A/x.mp3", b"v1", journal=False)
    for _ in range(2):
        reloj.now -= 100
        storage.delete("A/x.mp3")
        reloj.now -= 100
        src = _origen(tmp_path, "A/x.mp3", b"v2")
        mtime = storage.put_files([("A/x.mp3", src)], journal=True)[0].mtime
        assert storage.stat("A/x.mp3").mtime == mtime
    reloj.now -= 100
    _sin_red(storage, lambda: storage.delete("A/x.mp3"))

    _sigue_borrado(fake, reloj, tmp_path)


def test_borrar_lo_de_otro_dispositivo_con_el_reloj_atrasado(
        fake, reloj, tmp_path):
    b = _storage(fake, tmp_path, reloj, "B")
    _put(b, tmp_path, "B/x.mp3", journal=False)
    reloj.now -= 500
    a = _storage(fake, tmp_path, reloj, "A")
    _sin_red(a, lambda: a.delete("B/x.mp3"))
    assert _keys(a) == []

    reiniciado = _storage(fake, tmp_path, reloj, "A")
    assert _keys(reiniciado) == []
    reiniciado.compact_index_journal()
    assert _keys(_storage(fake, tmp_path, reloj, "C")) == []


def test_una_subida_saca_del_diario_solo_lo_que_incluye(
        fake, reloj, tmp_path):
    """El borrado subido no deja nada pendiente (ni una segunda subida); lo que
    entra mientras sube se queda en el diario."""
    storage = _storage(fake, tmp_path, reloj)
    _put(storage, tmp_path, "A/x.mp3")
    reloj.now += 1
    storage.delete("A/x.mp3")
    assert storage.journal_stats()["pending"] == 0

    _put(storage, tmp_path, "A/y.mp3", journal=False)
    original = storage._store_small

    def con_descarga_en_medio(name, data, ref=None):
        if name.startswith("index-"):
            _put(storage, tmp_path, "A/z.mp3")
        return original(name, data, ref)

    storage._store_small = con_descarga_en_medio
    reloj.now += 1
    storage.delete("A/y.mp3")
    storage._store_small = original

    assert storage.journal_stats()["pending"] == 1
    assert _keys(_storage(fake, tmp_path, reloj)) == ["A/z.mp3"]


@pytest.mark.parametrize("borrado_al_final", [True, False],
                         ids=["borrado", "descarga"])
def test_en_el_diario_manda_la_ultima_linea_aunque_su_hora_sea_menor(
        fake, reloj, tmp_path, borrado_al_final):
    """Un diario escrito con el reloj atrasado: la nube tiene la primera linea y
    la segunda, posterior en secuencia, lleva una hora menor."""
    storage = _storage(fake, tmp_path, reloj)
    _put(storage, tmp_path, "A/x.mp3", b"v1", journal=False)
    if not borrado_al_final:
        reloj.now += 1
        storage.delete("A/x.mp3")
        storage.compact_index_journal()
    nube = _subido(fake).entries["A/x.mp3"]
    diario = IndexJournal(storage._journal.path, clock=reloj)
    if borrado_al_final:
        diario.append([nube])
        diario.append_delete("A/x.mp3", nube.updated_at - 500)
    else:
        diario.append_delete("A/x.mp3", nube.updated_at)
        diario.append([replace(nube, deleted=False,
                               updated_at=nube.updated_at - 500)])

    reiniciado = _storage(fake, tmp_path, reloj)
    esperado = [] if borrado_al_final else ["A/x.mp3"]
    assert _keys(reiniciado) == esperado
    reiniciado.compact_index_journal()
    assert _vivas(_subido(fake)) == esperado


# ------------------------------------------------ linea cortada (N133-linea)
def _entrada(key: str, updated_at: float = 1.0) -> IndexEntry:
    return IndexEntry(key=key, remote_id="r", revision="1", title="t",
                      artist="a", album="b", duration=1.0, size=1,
                      format="mp3", updated_at=updated_at)


def _cortar(path: Path, resto: bytes = b'{"v":1,"n":9,"k":"A/cort') -> None:
    with open(path, "ab") as f:
        f.write(resto)


@pytest.mark.parametrize("resto", [
    b'{"v":1,"n":9,"k":"A/cort', b'{"v":1,"k":"A/\xc3', b"\x00" * 16, b"{",
], ids=["a-medias", "utf8-partido", "ceros", "solo-llave"])
@pytest.mark.parametrize("operacion", ["upsert", "borrado"])
def test_tras_una_linea_cortada_la_siguiente_se_lee(tmp_path, resto, operacion):
    diario = IndexJournal(tmp_path / "d.jsonl")
    diario.append([_entrada("A/a.mp3")])
    _cortar(diario.path, resto)

    otro = IndexJournal(diario.path)
    otro.load()
    if operacion == "upsert":
        otro.append([_entrada("A/b.mp3")])
    else:
        otro.append_delete("A/b.mp3", 2.0)

    assert set(otro.snapshot()[0]) == {"A/a.mp3", "A/b.mp3"}


def test_varios_cortes_seguidos_no_se_comen_nada(tmp_path):
    diario = IndexJournal(tmp_path / "d.jsonl")
    _cortar(diario.path)  # el archivo entero es una linea a medias
    for i in range(3):
        diario = IndexJournal(diario.path)
        diario.load()
        diario.append([_entrada(f"A/{i}.mp3")])
        _cortar(diario.path)
        _cortar(diario.path)

    cambios, seq = diario.snapshot()
    assert sorted(cambios) == ["A/0.mp3", "A/1.mp3", "A/2.mp3"]
    assert seq == 3


def test_un_diario_sano_no_gana_lineas_vacias(tmp_path):
    diario = IndexJournal(tmp_path / "d.jsonl")
    diario.append([_entrada("A/a.mp3")])
    diario.append_delete("A/a.mp3", 2.0)
    diario.append([_entrada("A/b.mp3")])
    assert [bool(x) for x in diario.path.read_bytes().split(b"\n")] == [
        True, True, True, False]


def test_una_linea_completa_sin_salto_se_conserva(tmp_path):
    diario = IndexJournal(tmp_path / "d.jsonl")
    diario.append([_entrada("A/a.mp3")])
    diario.path.write_bytes(diario.path.read_bytes().rstrip(b"\r\n"))
    diario.append([_entrada("A/b.mp3")])
    assert sorted(diario.snapshot()[0]) == ["A/a.mp3", "A/b.mp3"]


def test_compactar_con_lineas_cortadas_no_pierde_cambios(
        fake, reloj, tmp_path):
    storage = _storage(fake, tmp_path, reloj)
    _put(storage, tmp_path, "A/new1.mp3")
    _cortar(storage._journal.path)

    reiniciado = _storage(fake, tmp_path, reloj)
    _put(reiniciado, tmp_path, "A/new2.mp3")
    original = reiniciado._store_small

    def con_corte_y_descarga(name, data, ref=None):
        if name.startswith("index-"):
            _cortar(reiniciado._journal.path)
            reloj.now += 1
            _put(reiniciado, tmp_path, "A/new3.mp3")
        return original(name, data, ref)

    reiniciado._store_small = con_corte_y_descarga
    reiniciado.compact_index_journal()
    reiniciado._store_small = original
    assert reiniciado.journal_stats()["pending"] == 1
    _cortar(reiniciado._journal.path)
    reloj.now -= 500
    _sin_red(reiniciado, lambda: reiniciado.delete("A/new2.mp3"))

    ultimo = _storage(fake, tmp_path, reloj)
    assert _keys(ultimo) == ["A/new1.mp3", "A/new3.mp3"]
    ultimo.compact_index_journal()
    assert _vivas(_subido(fake)) == ["A/new1.mp3", "A/new3.mp3"]
    assert ultimo.journal_stats()["pending"] == 0


# ------------------------------------------- lectura del diario fallida (N133)
def _falla_lectura_diario(monkeypatch, veces: int = 1) -> list[int]:
    """Las proximas `veces` lecturas del diario dan un bloqueo pasajero."""
    original = index_journal._latest
    quedan = [veces]

    def latest(path):
        if quedan[0]:
            quedan[0] -= 1
            raise PermissionError("archivo bloqueado")
        return original(path)

    monkeypatch.setattr(index_journal, "_latest", latest)
    return quedan


def _con_una_descarga_solo_en_el_diario(fake, reloj, tmp_path) -> DriveStorage:
    storage = _storage(fake, tmp_path, reloj)
    _put(storage, tmp_path, "A/base.m4a", journal=False)
    reloj.now += 1
    _put(storage, tmp_path, "A/bajada.m4a")
    reloj.now += INDEX_TTL + 1
    return storage


def test_una_relectura_sin_diario_no_hace_perder_la_descarga_al_subir(
        fake, reloj, tmp_path, monkeypatch):
    storage = _con_una_descarga_solo_en_el_diario(fake, reloj, tmp_path)
    quedan = _falla_lectura_diario(monkeypatch)
    assert _keys(storage) == ["A/base.m4a"]
    assert quedan == [0]

    _put(storage, tmp_path, "A/otra.m4a", journal=False)

    esperado = ["A/base.m4a", "A/bajada.m4a", "A/otra.m4a"]
    assert _vivas(_subido(fake)) == sorted(esperado)
    assert _keys(storage) == sorted(esperado)
    assert _keys(_storage(fake, tmp_path, reloj)) == sorted(esperado)


def test_sin_poder_leer_el_diario_una_subida_no_descarta_nada(
        fake, reloj, tmp_path, monkeypatch):
    storage = _con_una_descarga_solo_en_el_diario(fake, reloj, tmp_path)
    antes = storage._journal.path.read_bytes()
    _falla_lectura_diario(monkeypatch, veces=1000)
    _put(storage, tmp_path, "A/otra.m4a", journal=False)
    # Se anota lo nuevo, pero nada de lo que habia se descarta.
    assert storage._journal.path.read_bytes().startswith(antes)

    monkeypatch.undo()
    storage.compact_index_journal()
    esperado = ["A/bajada.m4a", "A/base.m4a", "A/otra.m4a"]
    assert _vivas(_subido(fake)) == esperado
    assert storage._journal.path.read_bytes() == b""
    assert _keys(_storage(fake, tmp_path, reloj)) == esperado


def test_una_subida_normal_vacia_el_diario(fake, reloj, tmp_path):
    storage = _con_una_descarga_solo_en_el_diario(fake, reloj, tmp_path)
    _put(storage, tmp_path, "A/otra.m4a", journal=False)
    assert storage._journal.path.read_bytes() == b""
    assert _vivas(_subido(fake)) == [
        "A/bajada.m4a", "A/base.m4a", "A/otra.m4a"]


def test_tras_una_relectura_fallida_lo_que_entra_al_subir_se_conserva(
        fake, reloj, tmp_path, monkeypatch):
    storage = _con_una_descarga_solo_en_el_diario(fake, reloj, tmp_path)
    _falla_lectura_diario(monkeypatch)
    _keys(storage)
    original = storage._store_small

    def con_descarga_en_medio(name, data, ref=None):
        if name.startswith("index-"):
            _put(storage, tmp_path, "A/tarde.m4a")
        return original(name, data, ref)

    storage._store_small = con_descarga_en_medio
    _put(storage, tmp_path, "A/otra.m4a", journal=False)
    storage._store_small = original

    assert list(storage._journal.snapshot()[0]) == ["A/tarde.m4a"]
    assert _keys(_storage(fake, tmp_path, reloj)) == [
        "A/bajada.m4a", "A/base.m4a", "A/otra.m4a", "A/tarde.m4a"]


def test_compactar_sin_haber_leido_nada_no_pisa_el_indice_de_la_nube(
        fake, reloj, tmp_path, monkeypatch):
    _con_una_descarga_solo_en_el_diario(fake, reloj, tmp_path)
    reiniciado = _storage(fake, tmp_path, reloj)
    _falla_lectura_diario(monkeypatch)

    reiniciado.compact_index_journal()

    assert "A/base.m4a" in _vivas(_subido(fake))
    reiniciado.compact_index_journal()
    assert _vivas(_subido(fake)) == ["A/bajada.m4a", "A/base.m4a"]


def test_un_borrado_duro_anotado_en_el_diario_gana_con_el_reloj_atrasado(
        fake, reloj, tmp_path):
    storage = _storage(fake, tmp_path, reloj)
    _put(storage, tmp_path, "A/x.mp3", journal=False)
    reloj.now -= 500

    storage._write_own(lambda own: own.entries.pop("A/x.mp3"), journal=True)

    _sigue_borrado(fake, reloj, tmp_path)


# ------------------------------------------- diario bloqueado al escribir (N133)
def _falla_escritura_diario(monkeypatch, veces: int = 1) -> list[int]:
    """Las proximas `veces` escrituras del diario dan un bloqueo pasajero."""
    original = IndexJournal._write
    quedan = [veces]

    def write(self, lines):
        if quedan[0]:
            quedan[0] -= 1
            raise PermissionError("archivo bloqueado")
        return original(self, lines)

    monkeypatch.setattr(IndexJournal, "_write", write)
    return quedan


@pytest.mark.parametrize("en_tanda", [False, True], ids=["suelto", "en-tanda"])
def test_borrar_con_el_diario_bloqueado_sube_el_indice(
        fake, reloj, tmp_path, monkeypatch, en_tanda):
    """El archivo ya esta en la papelera: el indice tiene que subir YA."""
    storage = _storage(fake, tmp_path, reloj)
    _put(storage, tmp_path, "A/x.m4a", journal=False)
    reloj.now += 1
    quedan = _falla_escritura_diario(monkeypatch)

    if en_tanda:
        with storage.batch_index_writes():
            storage.delete("A/x.m4a")
            assert _vivas(_subido(fake)) == []
    else:
        storage.delete("A/x.m4a")

    assert quedan == [0]
    assert _vivas(_subido(fake)) == []
    _sigue_borrado(fake, reloj, tmp_path, "A/x.m4a")


@pytest.mark.parametrize("reinicio", [False, True], ids=["mismo", "reinicio"])
def test_sin_anotar_ni_subir_el_borrado_se_sube_despues(
        fake, reloj, tmp_path, monkeypatch, reinicio):
    """Diario sin escribir y sin red, con una linea vieja de la clave: mientras
    el proceso viva, el borrado le gana. Si muere antes, se pierde."""
    storage = _storage(fake, tmp_path, reloj)
    _put(storage, tmp_path, "A/x.m4a", journal=False)
    reloj.now += 1
    _put(storage, tmp_path, "A/x.m4a", b"version 2")
    reloj.now -= 500
    _falla_escritura_diario(monkeypatch)
    _sin_red(storage, lambda: storage.delete("A/x.m4a"))

    if reinicio:
        # Limite conocido: nada local recuerda el borrado.
        assert _keys(_storage(fake, tmp_path, reloj)) == ["A/x.m4a"]
        return
    reloj.now += INDEX_TTL + 1
    assert _keys(storage) == []
    storage.flush_all()
    _sigue_borrado(fake, reloj, tmp_path, "A/x.m4a")


# ------------------------------------- reloj atrasado sin leer el diario (N133)
def _con_una_linea_sin_aplicar(fake, reloj, tmp_path, monkeypatch,
                               fallos: int) -> DriveStorage:
    """`A/k.m4a` solo en el diario, una relectura que no lo pudo leer, el reloj
    atrasado y `fallos - 1` lecturas mas por fallar."""
    storage = _storage(fake, tmp_path, reloj)
    _put(storage, tmp_path, "A/base.m4a", journal=False)
    reloj.now += 1
    _put(storage, tmp_path, "A/k.m4a", b"vieja")
    reloj.now += INDEX_TTL + 1
    _falla_lectura_diario(monkeypatch, veces=fallos)
    assert _keys(storage) == ["A/base.m4a"]
    reloj.now = 500.0
    return storage


@pytest.mark.parametrize("fallos", [1, 2], ids=["una-lectura", "dos-lecturas"])
@pytest.mark.parametrize("journal", [False, True], ids=["sin-diario", "diario"])
def test_un_reemplazo_gana_a_la_linea_que_no_se_pudo_leer(
        fake, reloj, tmp_path, monkeypatch, fallos, journal):
    storage = _con_una_linea_sin_aplicar(
        fake, reloj, tmp_path, monkeypatch, fallos)
    src = _origen(tmp_path, "A/k.m4a", b"nueva-mas-larga")
    out = storage.put_files([("A/k.m4a", src)], journal=journal)[0]

    if not journal:
        assert _subido(fake).entries["A/k.m4a"].size == out.size
    # Con el diario y dos fallos no hay forma de saber la hora de la linea.
    if not (journal and fallos == 2):
        assert storage.stat("A/k.m4a").mtime == out.mtime
        listado = {f.key: f.mtime for f in storage.list()}
        assert listado["A/k.m4a"] == out.mtime
    assert storage.stat("A/k.m4a").size == out.size
    reiniciado = _storage(fake, tmp_path, reloj)
    assert reiniciado.stat("A/k.m4a").size == out.size
    reiniciado.compact_index_journal()
    assert _subido(fake).entries["A/k.m4a"].size == out.size


def _borrar_k(storage: DriveStorage, reloj: _Reloj) -> None:
    # `delete` no ve la clave si la vista no la tiene: se borra en el indice.
    storage._write_own(lambda own: own.remove("A/k.m4a", reloj.now))


@pytest.mark.parametrize("fallos", [1, 2], ids=["una-lectura", "dos-lecturas"])
def test_un_borrado_gana_a_la_linea_que_no_se_pudo_leer(
        fake, reloj, tmp_path, monkeypatch, fallos):
    storage = _con_una_linea_sin_aplicar(
        fake, reloj, tmp_path, monkeypatch, fallos)
    _borrar_k(storage, reloj)

    assert "A/k.m4a" not in _vivas(_subido(fake))
    _sigue_borrado(fake, reloj, tmp_path, "A/k.m4a")


def test_sin_leer_ni_escribir_el_diario_una_descarga_no_toca_nada(
        fake, reloj, tmp_path, monkeypatch):
    storage = _con_una_linea_sin_aplicar(fake, reloj, tmp_path, monkeypatch, 2)
    _falla_escritura_diario(monkeypatch)
    propio, vista = storage._own, storage._index
    subido = _subido(fake)

    with pytest.raises(PermissionError):
        storage._write_own(
            lambda own: own.remove("A/base.m4a", reloj.now), journal=True)

    assert storage._own is propio and storage._index is vista
    assert not storage._own_dirty
    assert _subido(fake) == subido


def test_leer_un_diario_vacio_no_es_lo_mismo_que_no_poder_leerlo(
        tmp_path, monkeypatch):
    diario = IndexJournal(tmp_path / "d.jsonl")
    assert diario.snapshot() == ({}, 0)
    _falla_lectura_diario(monkeypatch)
    assert diario.snapshot() == (None, 0)


# --------------------------------------------- clave quitada del todo (N133)
@pytest.mark.parametrize("subida", [True, False], ids=["sube", "sin-red"])
def test_quitar_una_clave_sin_diario_no_la_revive(fake, reloj, tmp_path, subida):
    storage = _storage(fake, tmp_path, reloj)
    _put(storage, tmp_path, "A/x.mp3", journal=False)
    reloj.now += 1
    _put(storage, tmp_path, "A/x.mp3", b"version 2")
    reloj.now -= 500

    def quitar():
        storage._write_own(lambda own: own.entries.pop("A/x.mp3"))

    if subida:
        quitar()
        assert _vivas(_subido(fake)) == []
        assert _keys(storage) == []
    else:
        _sin_red(storage, quitar)
    _sigue_borrado(fake, reloj, tmp_path)


def test_borrar_con_el_diario_ilegible_y_bloqueado_sube_el_indice(fake, reloj, tmp_path, monkeypatch):
    """Si el diario no se puede ni leer ni escribir, el borrado (ya en la
    papelera) se sube igual, como en main."""
    from backend.app.cloud import index_journal
    from backend.app.cloud.index_journal import IndexJournal

    s = _storage(fake, tmp_path, reloj)
    _put(s, tmp_path, "A/x.m4a", journal=False)
    reloj.now += 1

    def boom(*a, **k):
        raise PermissionError("bloqueado")

    monkeypatch.setattr(index_journal, "_latest", boom)

    def append(self, entries):
        if entries:
            raise PermissionError("bloqueado")

    monkeypatch.setattr(IndexJournal, "append", append)
    s.delete("A/x.m4a")
    ids = [fid for fid, f in fake.files.items() if f["name"] == "index-A.json"]
    subido = LibraryIndex.from_bytes(fake.data_of(ids[0]))
    assert [e.key for e in subido.live()] == []
