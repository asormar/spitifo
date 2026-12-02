"""Restos de un cambio de almacenamiento a mitad de una peticion (X54, X08).

Todo OFFLINE: un `FakeDrive` por cuenta y la bajada de `download_track` falsa.
"""
from __future__ import annotations

import pytest

from backend.app import downloader
from backend.app.models import Track
from backend.app.saved import SavedSong, song_id_for_track
from backend.app.storage import get_storage
from test_account_switch_leftovers import directa  # noqa: F401
from test_journal_accounts import _post, api, cuentas  # noqa: F401
from test_journal_switching import _nombres, _una_vez

_CLAVE = "Prueba/Prueba - Tono.ogg"


def _pista() -> Track:
    return Track(source="archive", source_id="olivia-1969", title="Tono",
                 artist="Prueba", audio_url="https://example.org/tono.ogg",
                 extra={"filename": "01 Tono.ogg"})


def _guardada(sid: str, track: Track) -> SavedSong:
    return SavedSong(id=sid, title=track.title, artist=track.artist,
                     album=None, duration=None, artwork_url=None,
                     source="archive", source_id=sid[len("ia:"):], itunes={},
                     file_key=None, added_at=1.0, updated_at=1.0,
                     deleted=False)


def _sembrar(storage, sid: str, track: Track) -> None:
    storage.save_saved(lambda book: book.upsert(_guardada(sid, track)))


def _clave_enlazada(storage, sid: str) -> str | None:
    return storage.load_saved().songs[sid].file_key


# ------------------------------------------ X54: la directa y «guardadas»
def test_x54_pasar_a_local_durante_la_directa_no_enlaza_la_clave_de_drive(
        directa, api, cuentas, monkeypatch):
    """La subida ya empezo en Drive A y el usuario pasa a local: el archivo
    termina en Drive, asi que el registro local no puede apuntar a el."""
    c, conectar = api
    conectar(c, "a")
    viejo = get_storage()
    viejo.list()
    pista = _pista()
    sid = song_id_for_track(pista.to_dict())
    assert sid
    _sembrar(viejo, sid, pista)
    local: list = []

    def cambiar() -> None:
        _post(c, "use", "local")
        local.append(get_storage())
        _sembrar(local[0], sid, pista)

    _una_vez(monkeypatch, viejo, "_upload", antes=cambiar)

    r = c.post("/api/download", json={"source": "archive",
                                      "track": pista.to_dict()})

    assert r.status_code == 200, r.text
    assert local and local[0] is not viejo
    assert "Prueba - Tono.ogg" in _nombres(cuentas, "a"), "quedo en Drive A"
    assert _clave_enlazada(local[0], sid) is None, "el local no apunta a Drive"
    assert _clave_enlazada(viejo, sid) == _CLAVE, "A enlaza lo suyo"


def test_x54_sin_cambio_la_directa_enlaza_el_registro_activo(
        directa, api, cuentas):
    c, conectar = api
    conectar(c, "a")
    activo = get_storage()
    activo.list()
    pista = _pista()
    sid = song_id_for_track(pista.to_dict())
    _sembrar(activo, sid, pista)

    r = c.post("/api/download", json={"source": "archive",
                                      "track": pista.to_dict()})

    assert r.status_code == 200, r.text
    assert _clave_enlazada(activo, sid) == _CLAVE



# ---------------------------- X08: el primer escaneo de la biblioteca tiene tope
import threading  # noqa: E402

from starlette.testclient import TestClient  # noqa: E402

from backend.app import main  # noqa: E402
from backend.app.storage import set_storage  # noqa: E402
from backend.app.storage.local import LocalStorage  # noqa: E402
from test_cold_start_waits import _SinFirma  # noqa: E402


@pytest.fixture
def biblioteca(tmp_path):
    root = tmp_path / "lib"
    (root / "A").mkdir(parents=True)
    (root / "A" / "a.mp3").write_bytes(b"x" * 8)
    yield root
    set_storage(None)


def _pedir(c, respuestas: list) -> threading.Thread:
    hilo = threading.Thread(
        target=lambda: respuestas.append(c.get("/api/library")))
    hilo.start()
    return hilo


@pytest.mark.parametrize("storage", ["con-instantanea", "sin-firma-barata"])
def test_x08_un_primer_escaneo_eterno_acaba_en_503_y_el_siguiente_lo_reutiliza(
        biblioteca, monkeypatch, storage):
    """Sin tope, la UI se queda en el esqueleto para siempre. El escaneo no se
    cancela: el pedido siguiente lo encuentra en marcha o ya terminado."""
    monkeypatch.setattr(main, "LIBRARY_SCAN_TIMEOUT_S", 0.3, raising=False)
    real_storage = LocalStorage(biblioteca, device_id="d1")
    set_storage(_SinFirma(real_storage) if storage == "sin-firma-barata"
                else real_storage)
    soltar = threading.Event()
    real = main.library_scan
    escaneos: list = []

    def retenido(storage):
        escaneos.append(1)
        soltar.wait(10)
        return real(storage)

    monkeypatch.setattr(main, "library_scan", retenido)
    respuestas: list = []
    try:
        with TestClient(main.create_app()) as c:
            hilo = _pedir(c, respuestas)
            hilo.join(5)
            assert respuestas, "sigue esperando al escaneo sin tope"
            assert respuestas[0].status_code == 503
            assert respuestas[0].json()["detail"] == "library_scan_slow"
            assert main.LIBRARY_PENDING_HEADER not in respuestas[0].headers

            # El segundo pedido prueba que se reutiliza el escaneo, no el tope:
            # con 0,3 s, en una maquina cargada, no le daba tiempo a publicarlo.
            monkeypatch.setattr(main, "LIBRARY_SCAN_TIMEOUT_S", 10.0)
            soltar.set()
            siguiente = c.get("/api/library")
            assert siguiente.status_code == 200
            assert siguiente.json()["count"] == 1
    finally:
        soltar.set()
    if storage == "con-instantanea":
        assert len(escaneos) == 1, "el siguiente pedido repitio el escaneo"
