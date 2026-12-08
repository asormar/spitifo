"""El dispositivo que se quedo con la carpeta `Spitifo` perdedora guardada (X43).

Todo OFFLINE: Drive es `FakeDrive` y cada `_storage` es un proceso nuevo.
"""
from __future__ import annotations

import copy
import json
import logging
import threading

import httpx
import pytest

from backend.app.cloud.drive import FOLDER_MIME, DriveStorage
from backend.app.cloud.index_journal import has_journal_lines
from backend.app.cloud.snapshot import SmallFileSnapshot
from fake_drive import FakeDrive
from test_journal_accounts import Token


def _storage(handler, tmp_path) -> DriveStorage:
    """Un arranque de la app: misma copia local y mismo diario que el anterior."""
    return DriveStorage(
        Token(), httpx.Client(transport=httpx.MockTransport(handler)), "movil",
        sleep=lambda _s: None, journal_dir=tmp_path / "datos",
        snapshot=SmallFileSnapshot(tmp_path / "snap"))


def _put(storage, tmp_path, key, **kw) -> None:
    src = tmp_path / "src.mp3"
    src.write_bytes(b"audio")
    storage.put_files([(key, src)], **kw)


def _saved_root(tmp_path) -> str:
    state = json.loads((tmp_path / "snap" / "state.json").read_text("utf-8"))
    return state["folders"][""]


def _root_of(fake, name) -> str:
    """La carpeta de la raiz bajo la que quedo el archivo `name`."""
    parent = next(f for f in fake.files.values()
                  if f["name"] == name)["parents"][0]
    while fake.files[parent]["parents"] != ["root"]:
        parent = fake.files[parent]["parents"][0]
    return parent


def _other_folder(fake, created: float, con: str | None = None) -> str:
    folder = fake._add("Spitifo", ["root"], FOLDER_MIME)
    fake.files[folder]["createdTime"] = created
    if con:
        fake._add(con, [folder], "audio/mpeg", b"x")
    return folder


def _lookups(fake) -> int:
    return sum(q.startswith("name='Spitifo'") for q in fake.list_queries)


def _split(tmp_path):
    """El telefono guardo `loser`; luego aparece `winner`, mas vieja y con datos."""
    fake = FakeDrive()
    _put(_storage(fake, tmp_path), tmp_path, "Artista/viejo.mp3")
    loser = _saved_root(tmp_path)
    winner = _other_folder(fake, 1000.0, "pc.mp3")
    return fake, loser, winner


def _inside(fake, folder) -> dict:
    """Foto de `folder` y de todo lo que cuelga de ella."""
    ids, grew = {folder}, True
    while grew:
        more = {i for i, f in fake.files.items() if f["parents"][0] in ids}
        grew = not more <= ids
        ids |= more
    return {i: copy.deepcopy(fake.files[i]) for i in ids}


@pytest.mark.parametrize("first", ["listar", "descargar", "subcarpeta", "lista"])
def test_al_arrancar_pasa_a_la_carpeta_buena_antes_de_usar_la_guardada(
        tmp_path, caplog, first):
    fake, loser, winner = _split(tmp_path)
    before = _inside(fake, loser)

    app = _storage(fake, tmp_path)
    with caplog.at_level(logging.WARNING):
        if first == "listar":
            app.list()
        elif first == "subcarpeta":
            # El id de `Artista` tambien venia del disco, y era de la perdedora.
            assert app._folder_id("Artista") != next(
                i for i, f in before.items() if f["name"] == "Artista")
        elif first == "lista":
            app.save_playlist(lambda book: None)
        _put(app, tmp_path, "Artista/nuevo.mp3")

    assert _root_of(fake, "nuevo.mp3") == winner
    assert _saved_root(tmp_path) == winner
    assert _inside(fake, loser) == before  # ni se mueve, ni se borra, ni se pisa
    assert any(loser in r.getMessage() and winner in r.getMessage()
               and "desde ahora" in r.getMessage() for r in caplog.records)


def test_si_la_guardada_es_la_buena_se_queda(tmp_path):
    fake = FakeDrive()
    _put(_storage(fake, tmp_path), tmp_path, "Artista/viejo.mp3")
    good = _saved_root(tmp_path)
    _other_folder(fake, 9e9)  # mas nueva y vacia

    app = _storage(fake, tmp_path)
    assert [f.key for f in app.list()] == ["Artista/viejo.mp3"]
    assert _saved_root(tmp_path) == good


def test_si_la_guardada_ya_no_esta_en_la_raiz_no_se_cambia(tmp_path):
    """El usuario la movio dentro de otra carpeta: sus datos siguen en ella."""
    fake = FakeDrive()
    _put(_storage(fake, tmp_path), tmp_path, "Artista/viejo.mp3")
    mine = _saved_root(tmp_path)
    music = fake._add("Musica", ["root"], FOLDER_MIME)
    fake.files[mine]["parents"] = [music]
    _other_folder(fake, 1000.0, "otra.mp3")

    app = _storage(fake, tmp_path)
    assert [f.key for f in app.list()] == ["Artista/viejo.mp3"]
    assert _saved_root(tmp_path) == mine


def test_con_una_sola_carpeta_se_comprueba_una_vez_por_sesion(tmp_path):
    fake = FakeDrive()
    _put(_storage(fake, tmp_path), tmp_path, "Artista/uno.mp3")

    app = _storage(fake, tmp_path)
    fake.reset_calls()
    app.list()
    # La busqueda de `Spitifo` y el listado de indices.
    assert fake.calls == [("GET", "/drive/v3/files")] * 2
    assert _lookups(fake) == 1

    app.warm_small_files()
    app.load_saved(force=True)
    app.save_playlist(lambda book: None)
    _put(app, tmp_path, "Artista/dos.mp3")
    app.list()
    assert _lookups(fake) == 1


def test_sin_carpeta_guardada_no_se_busca_dos_veces(tmp_path):
    fake = FakeDrive()
    _other_folder(fake, 1000.0)
    app = _storage(fake, tmp_path)
    fake.reset_calls()

    app.list()

    assert _lookups(fake) == 1
    assert len(fake.calls) == 2


def test_si_la_comprobacion_falla_se_repite_y_no_se_usa_la_guardada(tmp_path):
    fake, _loser, winner = _split(tmp_path)
    offline = [True]

    def network(request):
        if offline:
            raise httpx.ConnectError("sin red", request=request)
        return fake(request)

    app = _storage(network, tmp_path)
    with pytest.raises(httpx.ConnectError):
        app._folder_id("Artista")
    offline.clear()
    _put(app, tmp_path, "Artista/nuevo.mp3")

    assert _root_of(fake, "nuevo.mp3") == winner


def test_lo_pendiente_de_la_vieja_no_pasa_al_indice_de_la_buena(tmp_path):
    """Una descarga anotada solo en el diario: su audio esta en la perdedora."""
    fake = FakeDrive()
    _put(_storage(fake, tmp_path), tmp_path, "A/subido.mp3")
    loser = _saved_root(tmp_path)
    _put(_storage(fake, tmp_path), tmp_path, "A/pendiente.mp3", journal=True)
    winner = _other_folder(fake, 1000.0, "pc.mp3")

    app = _storage(fake, tmp_path)
    app.list()
    app.compact_index_journal()
    _put(app, tmp_path, "A/nuevo.mp3")

    assert [f.key for f in app.list()] == ["A/nuevo.mp3"]
    assert _saved_root(tmp_path) == winner
    assert has_journal_lines(tmp_path / "datos", "movil", loser)


def test_otro_hilo_no_usa_la_guardada_mientras_se_comprueba(tmp_path):
    fake, _loser, winner = _split(tmp_path)
    searching, release = threading.Event(), threading.Event()

    def hold(q):
        if q.startswith("name='Spitifo'"):
            searching.set()
            release.wait(10)

    fake.on_list = hold
    app = _storage(fake, tmp_path)
    got: list[str] = []
    threads = [threading.Thread(target=lambda: got.append(app._folder_id("")))
               for _ in range(2)]
    threads[0].start()
    assert searching.wait(10)
    threads[1].start()
    threads[1].join(0.2)
    early = list(got)
    release.set()
    for t in threads:
        t.join(10)

    assert early == []
    assert got == [winner, winner]
