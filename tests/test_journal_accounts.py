"""El diario del indice nunca pasa de una cuenta de Drive a otra.

El diario es local y puede guardar cambios sin subir varios minutos: al
desconectar, cambiar de almacenamiento, conectar otra cuenta o arrancar con
ella, lo pendiente de una cuenta sube a ESA cuenta o espera aparte a que vuelva.
Todo OFFLINE: un `FakeDrive` por cuenta, elegido por el token de cada request.
"""
from __future__ import annotations

import time
from pathlib import Path

import httpx
import pytest
from starlette.testclient import TestClient

from backend.app.cloud import connect, drive, oauth
from backend.app.cloud.drive import DriveStorage
from backend.app.cloud.library_index import LibraryIndex
from backend.app.cloud.snapshot import SmallFileSnapshot
from backend.app.cloud.tokens import (PlainProtector, StoredTokenSource,
                                      TokenStore)
from backend.app.storage import get_storage, set_storage
from fake_drive import FakeDrive
from test_api_storage import FakeBrowser


class Cuentas:
    """Las cuentas "a" y "b": cada request va a la del token que lleva."""

    def __init__(self) -> None:
        self.drives = {"a": FakeDrive("a-"), "b": FakeDrive("b-")}
        self.caidas: set[str] = set()

    def __call__(self, request: httpx.Request) -> httpx.Response:
        cuenta = request.headers["Authorization"].rsplit("-", 1)[-1]
        if cuenta in self.caidas:
            raise httpx.ConnectError("sin red", request=request)
        return self.drives[cuenta](request)

    def indice(self, cuenta: str) -> set[str]:
        """Claves que hay en TODOS los indices subidos a la cuenta."""
        claves: set[str] = set()
        for f in list(self.drives[cuenta].files.values()):
            if f["name"].startswith("index-"):
                claves |= set(LibraryIndex.from_bytes(f["data"]).entries)
        return claves


class Token:
    """Un solo origen para todo el proceso, como en Android."""

    def __init__(self, cuenta: str = "a") -> None:
        self.cuenta = cuenta

    def access_token(self) -> str:
        return f"tok-{self.cuenta}"

    def invalidate(self) -> None:
        pass


@pytest.fixture
def cuentas() -> Cuentas:
    return Cuentas()


def _storage(cuentas: Cuentas, tmp_path: Path, token) -> DriveStorage:
    return DriveStorage(
        token, httpx.Client(transport=httpx.MockTransport(cuentas)), "dev",
        journal_dir=tmp_path / "data",
        snapshot=SmallFileSnapshot(tmp_path / "snapshot"))


def _bajar(storage, tmp_path: Path, key: str, journal: bool = True) -> None:
    src = tmp_path / "origen"
    src.write_bytes(b"audio")
    storage.put_files([(key, src)], journal=journal)


def _usar(storage) -> list[str]:
    """Lo que la app hace con un adapter: listar, bajar y compactar."""
    claves = [f.key for f in storage.list()]
    storage.compact_index_journal()
    storage.flush_all()
    return claves


# ------------------------------------------------------------ arranque
@pytest.mark.parametrize("ya_tenia_indice", [False, True],
                         ids=["cuenta-nueva", "con-indice"])
def test_arrancar_con_otra_cuenta_no_le_pasa_el_diario(
        cuentas, tmp_path, ya_tenia_indice):
    a = _storage(cuentas, tmp_path, Token("a"))
    if ya_tenia_indice:
        _bajar(a, tmp_path, "A/vieja.mp3", journal=False)
    _bajar(a, tmp_path, "A/pendiente.mp3")

    b = _storage(cuentas, tmp_path, Token("b"))
    assert _usar(b) == []
    _bajar(b, tmp_path, "B/suya.mp3")
    _usar(b)
    assert cuentas.indice("b") == {"B/suya.mp3"}

    # Lo de la primera esperaba aparte: sube cuando esa cuenta vuelve.
    de_vuelta = _storage(cuentas, tmp_path, Token("a"))
    assert "A/pendiente.mp3" in _usar(de_vuelta)
    assert "A/pendiente.mp3" in cuentas.indice("a")
    assert "B/suya.mp3" not in cuentas.indice("a")


def test_arrancar_con_la_misma_cuenta_sube_lo_que_quedo(cuentas, tmp_path):
    _bajar(_storage(cuentas, tmp_path, Token()), tmp_path, "A/x.mp3")

    reiniciado = _storage(cuentas, tmp_path, Token())
    assert reiniciado.journal_due(leftover=True)
    reiniciado.compact_index_journal()

    assert cuentas.indice("a") == {"A/x.mp3"}
    assert not reiniciado.journal_due(leftover=True)


def test_un_diario_de_la_version_anterior_no_se_pierde(cuentas, tmp_path):
    """Antes habia un solo `index-journal-<device>.jsonl`, sin biblioteca."""
    a = _storage(cuentas, tmp_path, Token())
    _bajar(a, tmp_path, "A/x.mp3")
    (escrito,) = (tmp_path / "data").glob("index-journal-*.jsonl")
    escrito.rename(tmp_path / "data" / "index-journal-dev.jsonl")

    reiniciado = _storage(cuentas, tmp_path, Token())
    assert reiniciado.journal_due(leftover=True)
    reiniciado.compact_index_journal()

    assert cuentas.indice("a") == {"A/x.mp3"}


# ------------------------------------------ el token cambia bajo el adapter
@pytest.mark.parametrize("ya_tenia_indice", [False, True],
                         ids=["cuenta-nueva", "con-indice"])
def test_si_el_token_pasa_a_otra_cuenta_el_mismo_adapter_no_sube_lo_ajeno(
        cuentas, tmp_path, ya_tenia_indice):
    """Android: el token es del proceso y puede cambiar sin rearmar nada."""
    token = Token("a")
    storage = _storage(cuentas, tmp_path, token)
    if ya_tenia_indice:
        _bajar(storage, tmp_path, "A/vieja.mp3", journal=False)
    _bajar(storage, tmp_path, "A/pendiente.mp3")

    token.cuenta = "b"
    for paso in (storage.flush_all, storage.list, storage.flush_all):
        try:
            paso()
        except (httpx.HTTPError, RuntimeError):
            pass  # puede fallar, pero no subir nada ajeno

    assert cuentas.indice("b") == set()
    token.cuenta = "a"
    _usar(_storage(cuentas, tmp_path, token))
    assert "A/pendiente.mp3" in cuentas.indice("a")


def test_un_adapter_retirado_no_vuelve_a_subir_el_indice(cuentas, tmp_path):
    """Una descarga en curso sigue con el adapter viejo despues del cambio."""
    viejo = _storage(cuentas, tmp_path, Token("a"))
    viejo.list()
    viejo.retire()
    _bajar(viejo, tmp_path, "A/rezagada.mp3")
    viejo.compact_index_journal()
    viejo.flush_all()
    assert cuentas.indice("a") == set()

    _usar(_storage(cuentas, tmp_path, Token("a")))
    assert cuentas.indice("a") == {"A/rezagada.mp3"}


# ------------------------------------------------------------------- API
def test_lo_que_un_adapter_retirado_no_sube_queda_en_el_diario(
        cuentas, tmp_path):
    """Una escritura sin diario (una portada) en curso durante el cambio."""
    viejo = _storage(cuentas, tmp_path, Token("a"))
    viejo.list()
    viejo.retire()
    _bajar(viejo, tmp_path, "A/portada.jpg", journal=False)
    assert cuentas.indice("a") == set()

    _usar(_storage(cuentas, tmp_path, Token("a")))
    assert cuentas.indice("a") == {"A/portada.jpg"}


@pytest.fixture
def api(monkeypatch, tmp_path, cuentas):
    """La app con su `_new_connect_flow` de verdad: solo navegador y red dobles."""
    monkeypatch.setenv("SPITIFO_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("SPITIFO_LIBRARY", str(tmp_path / "library"))
    monkeypatch.setenv("SPITIFO_GOOGLE_CLIENT_ID", "gid")
    monkeypatch.setenv("SPITIFO_GOOGLE_CLIENT_SECRET", "gsecret")
    monkeypatch.delenv("SPITIFO_STORAGE", raising=False)
    monkeypatch.delenv("SPITIFO_PLATFORM", raising=False)
    monkeypatch.setattr(oauth, "BUNDLED_CONFIG", tmp_path / "nada.json")

    elegida = ["a"]  # con que cuenta contesta el proximo sign-in

    def firmar(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={
            "access_token": f"at-{elegida[0]}",
            "refresh_token": f"rt-{elegida[0]}", "expires_in": 3600})

    class Flujo(connect.ConnectFlow):
        def __init__(self, store, **kw) -> None:
            super().__init__(
                store, browser=FakeBrowser(),
                client_factory=lambda: httpx.Client(
                    transport=httpx.MockTransport(firmar), timeout=5.0), **kw)

    def adapter() -> DriveStorage:
        provider = oauth.google_provider()
        client = httpx.Client(transport=httpx.MockTransport(cuentas))
        store = TokenStore(tmp_path / "data" / "tokens", PlainProtector())
        return DriveStorage(
            StoredTokenSource(provider, store, provider.name, client),
            client, "dev", sleep=lambda _s: None,
            snapshot=SmallFileSnapshot(tmp_path / "snapshot"))

    monkeypatch.setattr(connect, "ConnectFlow", Flujo)
    monkeypatch.setattr("backend.app.cloud.tokens.default_protector",
                        PlainProtector)
    monkeypatch.setattr(drive, "drive_storage_from_env", adapter)

    from backend.app import main as main_mod
    monkeypatch.setattr(main_mod, "_connect_flow", None)
    set_storage(None)

    def conectar(c: TestClient, cuenta: str) -> None:
        elegida[0] = cuenta
        assert c.post("/api/storage/connect",
                      json={"provider": "google"}).status_code == 202
        limite = time.monotonic() + 30.0
        # Se mira el flujo y no `GET /api/storage`: ese lee los tokens, y en
        # Windows no se puede reemplazar un archivo abierto.
        while (flujo := main_mod._connect_flow.status())["state"] != "connected":
            assert flujo["state"] == "pending", flujo
            assert time.monotonic() < limite, "nunca quedo conectado"
            time.sleep(0.02)

    try:
        with TestClient(main_mod.create_app()) as c:
            yield c, conectar
    finally:
        set_storage(None)
        main_mod._connect_flow = None


def _post(c: TestClient, ruta: str, provider: str = "google") -> None:
    assert c.post(f"/api/storage/{ruta}",
                  json={"provider": provider}).status_code == 200


def _otra_cuenta_limpia(c, conectar, cuentas, tmp_path) -> None:
    conectar(c, "b")
    _bajar(get_storage(), tmp_path, "B/suya.mp3")
    assert _usar(get_storage()) == ["B/suya.mp3"]
    assert cuentas.indice("b") == {"B/suya.mp3"}


def test_desconectar_sube_lo_pendiente_antes_de_soltar_la_cuenta(
        api, cuentas, tmp_path):
    c, conectar = api
    conectar(c, "a")
    _bajar(get_storage(), tmp_path, "A/x.mp3")

    _post(c, "disconnect")
    assert cuentas.indice("a") == {"A/x.mp3"}

    _otra_cuenta_limpia(c, conectar, cuentas, tmp_path)


def test_conectar_otra_cuenta_sin_desconectar_sube_antes_lo_pendiente(
        api, cuentas, tmp_path):
    c, conectar = api
    conectar(c, "a")
    _bajar(get_storage(), tmp_path, "A/x.mp3")

    _otra_cuenta_limpia(c, conectar, cuentas, tmp_path)
    assert cuentas.indice("a") == {"A/x.mp3"}


def test_pasar_a_local_sube_lo_pendiente(api, cuentas, tmp_path):
    c, conectar = api
    conectar(c, "a")
    _bajar(get_storage(), tmp_path, "A/x.mp3")

    _post(c, "use", "local")
    assert cuentas.indice("a") == {"A/x.mp3"}
    _post(c, "use", "google")
    assert [f.key for f in get_storage().list()] == ["A/x.mp3"]


@pytest.mark.parametrize("salida", ["disconnect", "local", "otra-cuenta"])
def test_si_la_subida_falla_lo_pendiente_espera_a_su_cuenta(
        api, cuentas, tmp_path, salida):
    c, conectar = api
    conectar(c, "a")
    _bajar(get_storage(), tmp_path, "A/x.mp3")

    cuentas.caidas.add("a")
    if salida == "disconnect":
        _post(c, "disconnect")
    elif salida == "local":
        _post(c, "use", "local")
        _post(c, "disconnect")
    _otra_cuenta_limpia(c, conectar, cuentas, tmp_path)
    assert cuentas.indice("a") == set()

    cuentas.caidas.clear()
    conectar(c, "a")
    assert _usar(get_storage()) == ["A/x.mp3"]
    assert cuentas.indice("a") == {"A/x.mp3"}
    assert cuentas.indice("b") == {"B/suya.mp3"}
