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

