"""X18: restos de #169 (diario antiguo y cambio de cuenta).

Todo OFFLINE con `FakeDrive`, como `test_journal_accounts.py`.
"""
from __future__ import annotations

import time

import pytest

from backend.app.cloud.index_journal import IndexJournal, journal_path
from backend.app.cloud.library_index import LibraryIndex
from backend.app.cloud.tokens import AccountChanged, StaticTokenSource
from test_journal_accounts import Token, _bajar, _storage, _usar, cuentas  # noqa: F401


def _legacy(tmp_path):
    return tmp_path / "data" / "index-journal-dev.jsonl"


def _hacer_antiguo(tmp_path) -> None:
    """Lo que dejo la version anterior: un solo diario, sin biblioteca."""
    (escrito,) = (tmp_path / "data").glob("index-journal-dev-*.jsonl")
    escrito.rename(_legacy(tmp_path))


# ------------------------------------------------ 1. el diario antiguo no se adopta a ciegas
def test_el_diario_antiguo_de_a_no_pasa_a_b_si_a_no_se_puede_leer(
        cuentas, tmp_path):
    """Version anterior con lo pendiente de A; A no responde y se entra con B."""
    a = _storage(cuentas, tmp_path, Token("a"))
    a.list()
    _bajar(a, tmp_path, "A/pendiente.mp3")
    _hacer_antiguo(tmp_path)

    cuentas.caidas.add("a")
    b = _storage(cuentas, tmp_path, Token("b"))
    _usar(b)

    assert cuentas.indice("b") == set()
    # No se perdio: sigue en disco hasta que vuelva su cuenta.
    cuentas.caidas.discard("a")
    de_vuelta = _storage(cuentas, tmp_path, Token("a"))
    assert "A/pendiente.mp3" in _usar(de_vuelta)
    assert "A/pendiente.mp3" in cuentas.indice("a")
    assert "A/pendiente.mp3" not in cuentas.indice("b")


def test_el_diario_antiguo_sin_dueno_conocido_se_adopta_en_la_primera_lectura(
        cuentas, tmp_path):
    """Sin ids de carpeta en disco no hay a quien preguntar: como siempre."""
    a = _storage(cuentas, tmp_path, Token("a"))
    a.list()
    _bajar(a, tmp_path, "A/pendiente.mp3")
    _hacer_antiguo(tmp_path)
    for f in (tmp_path / "snapshot").glob("*"):
        if f.is_file():
            f.unlink()

    _usar(_storage(cuentas, tmp_path, Token("a")))

    assert cuentas.indice("a") == {"A/pendiente.mp3"}


# ------------------------------------ 3. audio subido a la carpeta vieja, anotado tras la marca
def test_el_audio_subido_a_la_carpeta_vieja_no_se_indexa_en_la_nueva(
        cuentas, tmp_path):
    """La carpeta se recrea MIENTRAS una descarga sube: el audio ya esta en la
    vieja, pero la linea se anota despues de la marca."""
    drive = cuentas.drives["a"]
    storage = _storage(cuentas, tmp_path, Token())
    storage.list()
    vieja = storage._folders[""]
    escribir = storage._write_own

    def recreada(*args, **kwargs):
        # Otra peticion de la misma cuenta perdio la carpeta: la rebusca y crea
        # la nueva, con la subida de esta descarga ya hecha en la vieja.
        drive.files[vieja]["name"] = "Spitifo (papelera)"
        storage._forget_folders()
        storage._folder_id("")  # crea la nueva
        storage._write_own = escribir
        return escribir(*args, **kwargs)

    storage._write_own = recreada
    _bajar(storage, tmp_path, "A/en-vieja.mp3")
    assert storage._folders[""] != vieja

    storage.compact_index_journal()
    storage.compact_index_journal()

    def raiz(file_id: str) -> str:
        while drive.files[file_id]["parents"][0] != "root":
            file_id = drive.files[file_id]["parents"][0]
        return file_id

    # Los indices de la carpeta nueva no pueden apuntar a audio de la vieja.
    for f in drive.files.values():
        if f["name"].startswith("index-"):
            for e in LibraryIndex.from_bytes(f["data"]).entries.values():
                assert raiz(e.remote_id) != vieja, e.key
    # ... y tampoco se tira: espera en el diario de la vieja.
    resto, _seq = IndexJournal(
        journal_path(tmp_path / "data", "dev", vieja)).snapshot()
    assert list(resto or {}) == ["A/en-vieja.mp3"]


def test_sin_cambio_de_carpeta_la_descarga_se_anota_en_el_diario_de_siempre(
        cuentas, tmp_path):
    """Control del caso 3: la subida no mueve nada, asi que va al diario de la
    biblioteca en uso y al indice de la nube."""
    drive = cuentas.drives["a"]
    storage = _storage(cuentas, tmp_path, Token())
    storage.list()
    biblioteca = storage._folders[""]

    _bajar(storage, tmp_path, "A/normal.mp3")

    resto, _seq = IndexJournal(
        journal_path(tmp_path / "data", "dev", biblioteca)).snapshot()
    assert list(resto or {}) == ["A/normal.mp3"]
    storage.compact_index_journal()
    assert cuentas.indice("a") == {"A/normal.mp3"}
    assert all(f["parents"][0] == biblioteca for f in drive.files.values()
               if f["name"].startswith("index-"))


def test_el_audio_de_la_carpeta_vieja_se_indexa_cuando_esa_carpeta_vuelve(
        cuentas, tmp_path):
    """Lo que espera en el diario de la vieja no se pierde: vuelve con ella."""
    drive = cuentas.drives["a"]
    storage = _storage(cuentas, tmp_path, Token())
    storage.list()
    vieja = storage._folders[""]
    escribir = storage._write_own

    def recreada(*args, **kwargs):
        drive.files[vieja]["name"] = "Spitifo (papelera)"
        storage._forget_folders()
        storage._folder_id("")
        storage._write_own = escribir
        return escribir(*args, **kwargs)

    storage._write_own = recreada
    _bajar(storage, tmp_path, "A/en-vieja.mp3")
    nueva = storage._folders[""]
    storage.compact_index_journal()
    assert cuentas.indice("a") == set()

    # La carpeta vieja vuelve a ser la de la cuenta.
    drive.files[nueva]["name"] = "Spitifo (otra)"
    drive.files[vieja]["name"] = "Spitifo"
    de_vuelta = _storage(cuentas, tmp_path, Token())
    assert "A/en-vieja.mp3" in _usar(de_vuelta)
    assert "A/en-vieja.mp3" in cuentas.indice("a")


# ------------------------- X61. borrado con la carpeta recreada a mitad (caso 3, al reves)
def _recrear_antes_de_anotar(storage, drive, vieja):
    """La carpeta se recrea tras mandar a la papelera y antes de anotar, y otra
    peticion de la cuenta ya lista la nueva (pone su biblioteca en uso)."""
    escribir = storage._write_own

    def recreada(*args, **kwargs):
        drive.files[vieja]["name"] = "Spitifo (papelera)"
        storage._forget_folders()
        storage._folder_id("")  # crea la nueva
        storage._load_index(force=True)
        storage._write_own = escribir
        return escribir(*args, **kwargs)

    storage._write_own = recreada


def _papelera(drive) -> set[str]:
    return {f["name"] for f in drive.files.values()
            if f["trashed"] and not f["name"].startswith(("index-", "Spitifo"))}


def test_el_borrado_en_la_carpeta_vieja_no_marca_nada_en_la_nueva(
        cuentas, tmp_path):
    """El audio se manda a la papelera en la carpeta vieja; la carpeta se
    recrea antes de anotar la lapida. La nueva no puede marcar como borrado
    algo que nunca tuvo, y la vieja si tiene que enterarse."""
    drive = cuentas.drives["a"]
    storage = _storage(cuentas, tmp_path, Token())
    storage.list()
    vieja = storage._folders[""]
    _bajar(storage, tmp_path, "A/borrar.mp3", journal=False)
    _bajar(storage, tmp_path, "A/queda.mp3", journal=False)
    _recrear_antes_de_anotar(storage, drive, vieja)

    assert storage.delete_files(["A/borrar.mp3"]) == {}
    nueva = storage._folders[""]
    assert nueva != vieja

    # Solo se borro lo pedido.
    assert _papelera(drive) == {"borrar.mp3"}
    storage.compact_index_journal()
    storage.compact_index_journal()
    # La carpeta nueva no sabe nada de ese audio, ni vivo ni borrado.
    resto_nueva, _seq = IndexJournal(
        journal_path(tmp_path / "data", "dev", nueva)).snapshot()
    assert not resto_nueva
    for f in drive.files.values():
        if f["name"].startswith("index-") and f["parents"][0] == nueva:
            assert LibraryIndex.from_bytes(f["data"]).entries == {}
    # La vieja la conserva en su diario, como lapida, hasta que vuelva.
    resto, _seq = IndexJournal(
        journal_path(tmp_path / "data", "dev", vieja)).snapshot()
    assert list(resto or {}) == ["A/borrar.mp3"]
    assert resto["A/borrar.mp3"].deleted


def test_sin_cambio_de_carpeta_el_borrado_se_anota_en_el_diario_de_siempre(
        cuentas, tmp_path):
    """Control de X61: sin cambio de carpeta, la lapida va al diario en uso y,
    compactado, al indice de la nube."""
    drive = cuentas.drives["a"]
    storage = _storage(cuentas, tmp_path, Token())
    storage.list()
    biblioteca = storage._folders[""]
    _bajar(storage, tmp_path, "A/borrar.mp3", journal=False)
    _bajar(storage, tmp_path, "A/queda.mp3", journal=False)

    assert storage.delete_files(["A/borrar.mp3"]) == {}

    assert storage._folders[""] == biblioteca
    assert _papelera(drive) == {"borrar.mp3"}
    storage.compact_index_journal()
    storage.flush_all()
    claves = {f.key for f in storage.list()}
    assert claves == {"A/queda.mp3"}
    indices = [LibraryIndex.from_bytes(f["data"]) for f in drive.files.values()
               if f["name"].startswith("index-")
               and f["parents"][0] == biblioteca]
    assert all(i.entries["A/borrar.mp3"].deleted for i in indices)
    assert all(not i.entries["A/queda.mp3"].deleted for i in indices)


def test_la_lapida_de_la_carpeta_vieja_se_aplica_cuando_esa_carpeta_vuelve(
        cuentas, tmp_path):
    """Lo que espera en el diario de la vieja no se pierde: vuelve con ella."""
    drive = cuentas.drives["a"]
    storage = _storage(cuentas, tmp_path, Token())
    storage.list()
    vieja = storage._folders[""]
    _bajar(storage, tmp_path, "A/borrar.mp3", journal=False)
    _bajar(storage, tmp_path, "A/queda.mp3", journal=False)
    _recrear_antes_de_anotar(storage, drive, vieja)
    storage.delete_files(["A/borrar.mp3"])
    nueva = storage._folders[""]

    drive.files[nueva]["name"] = "Spitifo (otra)"
    drive.files[vieja]["name"] = "Spitifo"
    de_vuelta = _storage(cuentas, tmp_path, Token())
    assert _usar(de_vuelta) == ["A/queda.mp3"]


# ------------------------------- 2. adapter retirado que no habia leido el indice (Android)
def test_un_adapter_retirado_sin_indice_leido_anota_el_audio_que_ya_subio(
        cuentas, tmp_path):
    """Pasa en `main` (X18 caso 2: no hay arreglo que hacer aqui).

    Android: el token es del proceso. El cambio de cuenta llega entre la
    subida del audio y su anotacion, y el adapter aun no habia leido el indice:
    sin red (su token ya no sirve) tampoco puede leerlo."""
    class Pasarela(StaticTokenSource):
        """Pone la cuenta en el token que se le pidio."""

        cuenta = "a"

        def access_token(self) -> str:
            return f"tok-{self.cuenta}"

    tokens = Pasarela()
    tokens.set("tok-a", time.time() + 3600)
    viejo = _storage(cuentas, tmp_path, tokens)
    escribir = viejo._write_own

    def cambio(*args, **kwargs):
        viejo.retire()
        tokens.new_epoch()
        viejo._write_own = escribir
        return escribir(*args, **kwargs)

    viejo._write_own = cambio
    with pytest.raises(AccountChanged):
        _bajar(viejo, tmp_path, "A/subida.mp3")

    # El audio esta en la cuenta A: tiene que quedar anotado para cuando vuelva.
    assert any(f["name"] == "subida.mp3" for f in cuentas.drives["a"].files.values())
    tokens.set("tok-a", time.time() + 3600)
    de_vuelta = _storage(cuentas, tmp_path, Token("a"))
    de_vuelta.list()
    de_vuelta.compact_index_journal()
    de_vuelta.flush_all()
    assert cuentas.indice("a") == {"A/subida.mp3"}
