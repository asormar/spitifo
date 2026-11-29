"""El diario del indice: su plazo, sus archivos y sus fallos.

Todo OFFLINE.
"""
from __future__ import annotations

import json

import pytest

from backend.app.cloud.index_journal import IndexJournal, adopt, journal_path
from backend.app.cloud.library_index import IndexEntry
from test_journal_accounts import Token, _bajar, _storage, cuentas  # noqa: F401


def _entrada(key: str, updated_at: float = 1.0, title: str = "t") -> IndexEntry:
    return IndexEntry(key=key, remote_id="r-" + key, revision="1", title=title,
                      artist="a", album="b", duration=1.0, size=1,
                      format="mp3", updated_at=updated_at)


# ------------------------------------------------------------- plazo y adopcion
def test_el_plazo_cuenta_desde_el_primer_cambio_pendiente(tmp_path):
    ahora = [1000.0]
    diario = IndexJournal(tmp_path / "d.jsonl", clock=lambda: ahora[0],
                          compact_age_s=300)
    diario.load()
    ahora[0] += 600  # la app lleva rato abierta

    diario.append([_entrada("A/1.mp3")])
    assert not diario.should_compact()
    ahora[0] += 200
    diario.append([_entrada("A/2.mp3")])
    assert not diario.should_compact()
    ahora[0] += 100
    assert diario.should_compact()

    _cambios, seq = diario.snapshot()
    diario.drop_applied(seq)
    ahora[0] += 600
    diario.append([_entrada("A/3.mp3")])
    assert not diario.should_compact()


def test_dos_diarios_con_lineas_se_funden_sin_perder_ni_duplicar(tmp_path):
    viejo = IndexJournal(journal_path(tmp_path, "dev"))
    nuevo = IndexJournal(journal_path(tmp_path, "dev", "lib"))
    nuevo.append([_entrada("A/comun.mp3", 20.0, "de la biblioteca")])
    nuevo.append([_entrada("A/suya.mp3", 21.0)])
    viejo.append([_entrada("A/comun.mp3", 10.0, "anterior")])
    viejo.append([_entrada("A/antigua.mp3", 30.0)])
    viejo.append([_entrada("A/gana.mp3", 40.0, "posterior")])
    nuevo.append([_entrada("A/gana.mp3", 35.0, "anterior")])
    copia = viejo.path.read_bytes()

    adopt(viejo.path, nuevo.path)

    assert not viejo.path.exists()
    unido = IndexJournal(nuevo.path)
    cambios, seq = unido.snapshot()
    assert sorted(cambios) == ["A/antigua.mp3", "A/comun.mp3",
                               "A/gana.mp3", "A/suya.mp3"]
    assert cambios["A/comun.mp3"].title == "de la biblioteca"
    assert cambios["A/gana.mp3"].title == "posterior"
    lineas = nuevo.path.read_bytes().splitlines()
    assert len(lineas) == 6
    assert len({json.loads(x)["n"] for x in lineas}) >= 3

    # Un corte antes de borrar el antiguo: repetir no duplica nada.
    viejo.path.write_bytes(copia)
    adopt(viejo.path, nuevo.path)
    assert len(nuevo.path.read_bytes().splitlines()) == 6
    assert not viejo.path.exists()
    unido.drop_applied(unido.snapshot()[1])
    assert nuevo.path.read_bytes() == b""


# ------------------------------------------------------- carpeta recreada
def test_tras_recrear_la_carpeta_se_puede_seguir_escribiendo(
        cuentas, tmp_path):
    storage = _storage(cuentas, tmp_path, Token())
    storage.list()
    _bajar(storage, tmp_path, "A/perdida.mp3")
    cuentas.drives["a"].files.clear()  # borraron `Spitifo` en Drive

    with pytest.raises(RuntimeError):
        storage.compact_index_journal()

    _bajar(storage, tmp_path, "A/nueva.mp3", journal=False)
    storage.delete("A/nueva.mp3")
    assert cuentas.indice("a") == {"A/nueva.mp3"}  # como tombstone
    assert storage.list() == []


def test_una_relectura_forzada_no_falla_por_la_carpeta_recreada(
        cuentas, tmp_path):
    storage = _storage(cuentas, tmp_path, Token())
    storage.list()
    _bajar(storage, tmp_path, "A/perdida.mp3")
    cuentas.drives["a"].files.clear()
    with storage._index_lock:
        storage._own_dirty = True

    storage._load_index(force=True)

    assert storage.list() == []


# ------------------------------------------------------- diario sin disco
@pytest.mark.parametrize("en_tanda", [False, True], ids=["suelta", "en-tanda"])
def test_si_el_diario_no_se_puede_escribir_se_sube_el_indice(
        cuentas, tmp_path, monkeypatch, en_tanda):
    storage = _storage(cuentas, tmp_path, Token())
    storage.list()

    def lleno(self, lines):
        raise OSError(28, "disco lleno")

    monkeypatch.setattr(IndexJournal, "_write", lleno)
    if en_tanda:
        with storage.batch_index_writes():
            _bajar(storage, tmp_path, "A/x.mp3")
            assert cuentas.indice("a") == {"A/x.mp3"}
    else:
        _bajar(storage, tmp_path, "A/x.mp3")

    assert cuentas.indice("a") == {"A/x.mp3"}
