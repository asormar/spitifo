"""Juntar dos carpetas `Spitifo` de Drive en una (T60): mover, nunca copiar ni
borrar.

Todo OFFLINE: Drive es `FakeDrive` y cada `_storage` es un proceso nuevo.
"""
from __future__ import annotations

import json
import threading

import httpx
import pytest
from starlette.testclient import TestClient

from backend.app import main
from backend.app.art import ArtRecord
from backend.app.cloud.drive import FOLDER_MIME, DriveStorage
from backend.app.cloud.index_journal import has_journal_lines
from backend.app.cloud.snapshot import SmallFileSnapshot
from backend.app.playlists import Playlist
from backend.app.saved import SavedSong
from fake_drive import FakeDrive
from test_journal_accounts import Token

ROOT_SEARCH = "name='Spitifo'"
SMALL_NAMES = ("index-", "playlists-", "library-", "art-", "listens-",
               "listenagg-", "artistinfo-", "discover-", "fileinfo-")
NOW = 1_800_000_000


def _storage(handler, tmp_path, device="pc", place=None) -> DriveStorage:
    """Un arranque de la app. `place` separa dos instalaciones con el mismo id
    de dispositivo (lo guardado en disco)."""
    home = tmp_path / (place or device)
    return DriveStorage(
        Token(), httpx.Client(transport=httpx.MockTransport(handler)), device,
        sleep=lambda _s: None, journal_dir=home / "datos",
        snapshot=SmallFileSnapshot(home / "snap"))


def _put(storage, tmp_path, key, data=b"audio", **kw) -> None:
    src = tmp_path / "src.bin"
    src.write_bytes(data)
    storage.put_files([(key, src)], **kw)


def _playlist(storage, pid, keys, at=NOW, **kw) -> None:
    storage.save_playlist(lambda b: b.upsert(
        Playlist(id=pid, name=pid, keys=keys, updated_at=at, **kw)))


def _song(sid, at=NOW, deleted=False) -> SavedSong:
    return SavedSong(
        id=sid, title=sid, artist="A", album=None, duration=1.0,
        artwork_url=None, source="youtube", source_id=sid[3:], itunes={},
        file_key=None, added_at=at, updated_at=at, deleted=deleted)


def _save(storage, sid, **kw) -> None:
    storage.save_saved(lambda b: b.upsert(_song(sid, **kw)))


def _art(storage, tmp_path, target, name) -> None:
    key = f".art/{name}.jpg"
    _put(storage, tmp_path, key, name.encode())
    storage.save_art(lambda b: b.upsert(ArtRecord(
        target=target, key=key, small_key=key, source="upload",
        updated_at=NOW)))


def _history(storage, tag: str, key: str, at: int = NOW) -> None:
    """Escuchas, ficha de artista, descarte y veredicto: un archivo de cada
    prefijo."""
    storage.append_listens([{"t": at, "k": key, "d": 1000, "l": 1000,
                             "p": 1000, "r": "end", "o": "play"}], now=at)
    storage.flush_listens(now=at)
    storage.save_artistinfo({tag: {"name": tag, "status": "unknown",
                                   "fetched_at": at}})
    storage.dismiss_artist(f"no {tag}", now=at)
    storage.save_fileinfo(key, {"verdict": "match", "at": at, "bytes": 5,
                                "meta": "youtube", "file": "youtube"})


def _fill(storage, tmp_path, tag: str, sid: str) -> None:
    key = f"{tag}/{tag} - uno.mp3"
    _put(storage, tmp_path, key, tag.encode())
    _put(storage, tmp_path, f"{tag}/{tag} - uno.jpg", b"jpg" + tag.encode())
    _put(storage, tmp_path, f"Comun/{tag}.mp3", tag.encode())
    _playlist(storage, f"lista-{tag}", [key])
    _save(storage, sid)
    _art(storage, tmp_path, f"artist:{tag}", f"img-{tag}")
    _history(storage, tag, key)


def _two_folders(fake, first, second) -> tuple[str, str]:
    """Corre `first` contra una carpeta y `second` contra otra, como dos
    dispositivos que crearon `Spitifo` a la vez. La de `first` queda como la
    mas vieja: la que gana."""
    first()
    winner = _spitifos(fake)[0]
    fake.files[winner]["createdTime"] = 1000.0
    fake.files[winner]["trashed"] = True  # el segundo no la ve
    second()
    loser = next(i for i in _spitifos(fake) if i != winner)
    fake.files[winner]["trashed"] = False
    fake.files[loser]["createdTime"] = 2000.0
    return winner, loser


def _spitifos(fake) -> list[str]:
    return [i for i, f in fake.files.items()
            if f["name"] == "Spitifo" and f["parents"] == ["root"]
            and not f["trashed"]]


def _split(tmp_path):
    fake = FakeDrive()
    winner, loser = _two_folders(
        fake,
        lambda: _fill(_storage(fake, tmp_path, "pc"), tmp_path, "pc",
                      "yt:aaaaaaaaaaa"),
        lambda: _fill(_storage(fake, tmp_path, "movil"), tmp_path, "movil",
                      "yt:bbbbbbbbbbb"))
    return fake, winner, loser


def _below(fake, folder) -> set[str]:
    ids, grew = {folder}, True
    while grew:
        more = {i for i, f in fake.files.items() if f["parents"][0] in ids}
        grew = not more <= ids
        ids |= more
    return ids - {folder}


def _files_below(fake, folder) -> set[str]:
    return {i for i in _below(fake, folder)
            if fake.files[i]["mimeType"] != FOLDER_MIME
            and not fake.files[i]["trashed"]}


def _trashed(fake) -> set[str]:
    return {i for i, f in fake.files.items() if f["trashed"]}


def _names(fake, folder) -> list[str]:
    return sorted(fake.files[i]["name"] for i, f in fake.files.items()
                  if f["parents"] == [folder] and not f["trashed"]
                  and f["name"].startswith(SMALL_NAMES))


def _view(storage) -> dict:
    """Todo lo que un dispositivo ve de la biblioteca."""
    return {
        "keys": {e.key for e in storage._load_index(force=True).live()},
        "lists": {p.id: p.keys
                  for p in storage.load_playlists(force=True).live()},
        "saved": {s.id for s in storage.load_saved(force=True).live()},
        "art": {r.target for r in storage.load_art(force=True).live()},
        "plays": {k: v["plays"] for k, v in
                  storage.load_listens_summary(now=NOW)["tracks"].items()},
        "artists": set(storage.load_artistinfo()),
        "dismissed": storage.load_discover().dismissed_set(),
    }


def _union(a: dict, b: dict) -> dict:
    out = {}
    for name, value in a.items():
        if name == "plays":
            out[name] = {k: value.get(k, 0) + b[name].get(k, 0)
                         for k in set(value) | set(b[name])}
        elif isinstance(value, dict):
            out[name] = {**value, **b[name]}
        else:
            out[name] = value | b[name]
    return out


def _view_of(fake, tmp_path, folder, other) -> dict:
    """La vista de una sola carpeta, con la otra escondida."""
    fake.files[other]["trashed"] = True
    try:
        return _view(_storage(fake, tmp_path, "miron",
                              place=f"mirar-{folder}"))
    finally:
        fake.files[other]["trashed"] = False


# ------------------------------------------------------------------ detectar
def test_sin_division_no_hay_aviso_ni_una_llamada_de_mas(tmp_path):
    fake = FakeDrive()
    _fill(_storage(fake, tmp_path), tmp_path, "pc", "yt:aaaaaaaaaaa")
    app = _storage(fake, tmp_path)
    app.quota()
    fake.reset_calls()

    assert app.merge_status() is None
    app.resume_merge()

    assert fake.calls == []


def test_la_division_cuenta_lo_que_solo_esta_en_la_otra(tmp_path):
    fake, winner, loser = _split(tmp_path)
    app = _storage(fake, tmp_path, "pc")
    app.list()
    before = _trashed(fake)

    status = app.merge_status()

    assert status["state"] == "split"
    assert status["losers"] == [loser]
    # `movil - uno` y `Comun/movil`: las portadas no son canciones.
    assert (status["songs"], status["playlists"], status["saved"]) == (2, 1, 1)
    assert _trashed(fake) == before


def test_una_carpeta_de_sobra_sin_nada_que_ver_no_da_aviso(tmp_path):
    fake = FakeDrive()
    _fill(_storage(fake, tmp_path), tmp_path, "pc", "yt:aaaaaaaaaaa")
    spare = fake._add("Spitifo", ["root"], FOLDER_MIME)
    fake.files[spare]["createdTime"] = 9e9
    app = _storage(fake, tmp_path)
    app.list()

    assert app.merge_status() is None


def test_una_carpeta_de_sobra_solo_con_historial_da_aviso_sin_cifras(tmp_path):
    fake = FakeDrive()
    _fill(_storage(fake, tmp_path), tmp_path, "pc", "yt:aaaaaaaaaaa")
    spare = fake._add("Spitifo", ["root"], FOLDER_MIME)
    fake.files[spare]["createdTime"] = 9e9
    fake._add("listens-old-2026-11.json", [spare], "application/json", b"{}")
    app = _storage(fake, tmp_path)
    app.list()

    status = app.merge_status()
    assert status["state"] == "split"
    assert status["losers"] == [spare]
    assert (status["songs"], status["playlists"], status["saved"]) == (0, 0, 0)


# ------------------------------------------------------------------- juntar
def test_juntar_deja_una_carpeta_con_todo_lo_de_las_dos(tmp_path):
    fake, winner, loser = _split(tmp_path)
    expected = _union(_view_of(fake, tmp_path, winner, loser),
                      _view_of(fake, tmp_path, loser, winner))
    files = _files_below(fake, winner) | _files_below(fake, loser)
    data = {i: fake.data_of(i) for i in files}
    app = _storage(fake, tmp_path, "pc")
    app.list()

    status = app.merge_folders()

    assert status["state"] == "done"
    assert (status["songs"], status["playlists"], status["saved"]) == (2, 1, 1)
    assert status["repeated"] == 0
    # Cada archivo de las dos sigue en el arbol de la ganadora, sin copias.
    assert _files_below(fake, winner) == files
    assert {i: fake.data_of(i) for i in files} == data
    assert fake.multipart_uploads and _spitifos(fake) == [winner]
    assert fake.files[loser]["trashed"]
    assert _files_below(fake, loser) == set()
    # Nada a la papelera salvo la carpeta vieja.
    assert _trashed(fake) == {loser}
    assert _view(app) == expected
    assert _view(_storage(fake, tmp_path, "movil")) == expected
    # `Comun` estaba en las dos: una sola carpeta con los dos temas.
    assert sum(f["name"] == "Comun" and f["parents"] == [winner]
               for f in fake.files.values()) == 1


def test_el_audio_de_la_otra_se_reproduce_sin_reiniciar(tmp_path):
    fake, _winner, _loser = _split(tmp_path)
    app = _storage(fake, tmp_path, "pc")
    app.list()
    app.quota()

    app.merge_folders()

    assert "movil/movil - uno.mp3" in {f.key for f in app.list()}
    assert b"".join(app.open_range("movil/movil - uno.mp3")) == b"movil"
    assert app.quota()["app"] == sum(f.size for f in app.list())
    assert app.load_fileinfo().keys() == {"pc/pc - uno.mp3",
                                          "movil/movil - uno.mp3"}


@pytest.fixture
def both_wrote(tmp_path):
    """El mismo dispositivo escribio en las dos carpetas: cada prefijo tiene un
    archivo con el mismo nombre en cada una."""
    fake = FakeDrive()

    def write(place, tag, sid):
        _fill(_storage(fake, tmp_path, "movil", place), tmp_path, tag, sid)
        _history(_storage(fake, tmp_path, "movil", place), "ambas",
                 "Igual/tema.mp3")

    winner, loser = _two_folders(
        fake, lambda: write("antes", "uno", "yt:aaaaaaaaaaa"),
        lambda: write("despues", "dos", "yt:bbbbbbbbbbb"))
    return fake, winner, loser


def test_archivos_chicos_con_el_mismo_nombre_se_juntan(tmp_path, both_wrote):
    fake, winner, loser = both_wrote
    assert _names(fake, winner) == _names(fake, loser)
    assert {n.split("-")[0] + "-" for n in _names(fake, winner)} == set(
        SMALL_NAMES)
    expected = _union(_view_of(fake, tmp_path, winner, loser),
                      _view_of(fake, tmp_path, loser, winner))
    assert expected["plays"]["Igual/tema.mp3"] == 2
    files = _files_below(fake, winner) | _files_below(fake, loser)

    app = _storage(fake, tmp_path, "movil", "antes")
    app.list()
    app.merge_folders()

    names = _names(fake, winner)
    assert len(names) == len(set(names))
    assert _files_below(fake, winner) == files
    assert _view(app) == expected
    assert _view(_storage(fake, tmp_path, "otro")) == expected
    assert app.load_fileinfo().keys() == {
        "uno/uno - uno.mp3", "dos/dos - uno.mp3", "Igual/tema.mp3"}


def test_despues_de_juntar_el_dispositivo_sigue_escribiendo_en_el_suyo(
        tmp_path, both_wrote):
    """Lo movido no es de nadie: ni escuchar ni guardar lo pisa ni lo cuenta
    dos veces."""
    fake, winner, _loser = both_wrote
    app = _storage(fake, tmp_path, "movil", "antes")
    app.list()
    app.merge_folders()
    plays = _view(app)["plays"]
    moved = {i: fake.data_of(i) for i, f in fake.files.items() if "~" in f["name"]}

    _history(app, "luego", "uno/uno - uno.mp3", at=NOW + 60)
    _save(app, "yt:ccccccccccc", at=NOW + 60)
    _playlist(app, "nueva", [], at=NOW + 60)
    _put(app, tmp_path, "uno/otro.mp3")

    assert {i: fake.data_of(i) for i in moved} == moved
    after = _view(app)
    assert after["plays"] == {**plays, "uno/uno - uno.mp3":
                              plays["uno/uno - uno.mp3"] + 1}
    assert after["saved"] >= {"yt:aaaaaaaaaaa", "yt:bbbbbbbbbbb",
                              "yt:ccccccccccc"}
    assert set(after["lists"]) == {"lista-uno", "lista-dos", "nueva"}


def test_canciones_repetidas_se_cuentan_y_no_se_borran(tmp_path):
    fake = FakeDrive()

    def write(device, data):
        app = _storage(fake, tmp_path, device)
        _put(app, tmp_path, "A/mismo.mp3", data)
        _put(app, tmp_path, "A/mismo.jpg", b"jpg")
        _put(app, tmp_path, f"A/{device}.mp3")

    winner, loser = _two_folders(fake, lambda: write("pc", b"uno"),
                                 lambda: write("movil", b"dos"))
    files = _files_below(fake, winner) | _files_below(fake, loser)
    app = _storage(fake, tmp_path, "pc")
    app.list()

    status = app.merge_folders()

    assert (status["songs"], status["repeated"]) == (1, 1)
    assert _files_below(fake, winner) == files
    assert sum(f["name"] == "mismo.mp3" and not f["trashed"]
               for f in fake.files.values()) == 2


def test_un_borrado_en_una_carpeta_no_esconde_lo_que_esta_en_la_otra(tmp_path):
    """Lo que hoy se ve en cualquiera de las dos se sigue viendo."""
    fake = FakeDrive()

    def winner_side():
        app = _storage(fake, tmp_path, "pc")
        _put(app, tmp_path, "A/aqui.mp3")
        _put(app, tmp_path, "A/alli.mp3")
        app.delete("A/alli.mp3")
        _save(app, "yt:aaaaaaaaaaa", at=NOW)
        _save(app, "yt:bbbbbbbbbbb", at=NOW + 50, deleted=True)
        _playlist(app, "mezcla", ["A/aqui.mp3"], at=NOW)

    def loser_side():
        app = _storage(fake, tmp_path, "movil")
        _put(app, tmp_path, "A/alli.mp3")
        _put(app, tmp_path, "A/aqui.mp3")
        app.delete("A/aqui.mp3")
        _save(app, "yt:aaaaaaaaaaa", at=NOW + 50, deleted=True)
        _save(app, "yt:bbbbbbbbbbb", at=NOW)
        _playlist(app, "mezcla", [], at=NOW + 50, deleted=True)

    _two_folders(fake, winner_side, loser_side)
    app = _storage(fake, tmp_path, "pc")
    app.list()

    app.merge_folders()

    for seen in (_view(app), _view(_storage(fake, tmp_path, "otro"))):
        assert seen["keys"] == {"A/aqui.mp3", "A/alli.mp3"}
        assert seen["saved"] == {"yt:aaaaaaaaaaa", "yt:bbbbbbbbbbb"}
        assert seen["lists"] == {"mezcla": ["A/aqui.mp3"]}


class _Cut:
    """Drive que se cae despues de `moves` movimientos."""

    def __init__(self, fake, moves: int) -> None:
        self.fake, self.left = fake, moves
        self.down = False

    def __call__(self, request):
        moving = (request.method == "PATCH"
                  and "addParents" in request.url.params)
        if moving and not self.left:
            self.down = True
        if self.down:
            raise httpx.ConnectError("sin red", request=request)
        if moving:
            self.left -= 1
        return self.fake(request)


@pytest.mark.parametrize("moves", [0, 1, 3, 7, 11])
@pytest.mark.parametrize("restart", [False, True])
def test_un_corte_a_mitad_se_reanuda_y_acaba_igual(tmp_path, moves, restart):
    fake, winner, loser = _split(tmp_path)
    expected = _union(_view_of(fake, tmp_path, winner, loser),
                      _view_of(fake, tmp_path, loser, winner))
    files = _files_below(fake, winner) | _files_below(fake, loser)
    net = _Cut(fake, moves)
    app = _storage(net, tmp_path, "pc")
    app.list()

    status = app.merge_folders()

    assert (status["state"], status["error"]) == ("error", "offline")
    assert not fake.files[loser]["trashed"]
    assert status["total"] - status["moved"] == len(_files_below(fake, loser))
    net.down, net.left = False, 10_000
    if restart:
        app = _storage(net, tmp_path, "pc")
        app.list()
    status = app.merge_folders()

    assert status["state"] == "done"
    assert (status["songs"], status["playlists"], status["saved"]) == (2, 1, 1)
    assert _files_below(fake, winner) == files
    assert _trashed(fake) == {loser}
    assert _view(app) == expected


def test_al_seguir_se_respeta_lo_borrado_despues_del_corte(tmp_path):
    fake = FakeDrive()

    def write(device):
        app = _storage(fake, tmp_path, device)
        _put(app, tmp_path, f"A/{device}.mp3")
        _save(app, "yt:aaaaaaaaaaa")

    _two_folders(fake, lambda: write("pc"), lambda: write("movil"))
    net = _Cut(fake, 0)
    app = _storage(net, tmp_path, "pc")
    app.list()
    app.merge_folders()
    net.down, net.left = False, 10_000
    _save(app, "yt:aaaaaaaaaaa", at=NOW + 60, deleted=True)

    assert app.merge_folders()["state"] == "done"

    assert _view(app)["saved"] == set()


def test_si_se_cierra_a_mitad_sigue_solo_la_proxima_vez(tmp_path):
    fake, winner, loser = _split(tmp_path)
    files = _files_below(fake, winner) | _files_below(fake, loser)
    net = _Cut(fake, 3)
    app = _storage(net, tmp_path, "pc")
    app.list()
    app.merge_folders()

    again = _storage(fake, tmp_path, "pc")
    again.list()
    again.resume_merge()
    again.wait_merge(10)

    assert again.merge_status()["state"] == "done"
    assert _files_below(fake, winner) == files
    assert fake.files[loser]["trashed"]


def test_repetir_uno_hecho_no_duplica_ni_falla(tmp_path):
    fake, winner, loser = _split(tmp_path)
    app = _storage(fake, tmp_path, "pc")
    app.list()
    app.merge_folders()
    snapshot = {i: (f["name"], f["parents"], f["trashed"])
                for i, f in fake.files.items()}

    app.merge_folders()
    other = _storage(fake, tmp_path, "movil")
    other.list()
    other.merge_folders()

    assert {i: (f["name"], f["parents"], f["trashed"])
            for i, f in fake.files.items()} == snapshot
    assert other.merge_status() is None


def test_dos_dispositivos_juntando_a_la_vez(tmp_path):
    """El segundo junta entero en medio de los movimientos del primero."""
    for at in (1, 2, 4, 6, 9):
        home = tmp_path / str(at)
        home.mkdir()
        fake, winner, loser = _split(home)
        files = _files_below(fake, winner) | _files_below(fake, loser)
        second = _storage(fake, home, "movil")
        second.list()
        moves = [0]

        def first_net(request):
            if (request.method == "PATCH"
                    and "addParents" in request.url.params):
                moves[0] += 1
                if moves[0] == at:
                    assert second.merge_folders()["state"] == "done"
            return fake(request)

        first = _storage(first_net, home, "pc")
        first.list()

        assert first.merge_folders()["state"] == "done", at
        assert _files_below(fake, winner) == files, at
        assert _trashed(fake) == {loser}, at
        names = _names(fake, winner)
        assert len(names) == len(set(names)), at


def test_dos_juntados_a_la_vez_en_el_mismo_dispositivo(tmp_path):
    fake, winner, loser = _split(tmp_path)
    held, release = threading.Event(), threading.Event()

    def net(request):
        if "addParents" in request.url.params and not held.is_set():
            held.set()
            release.wait(10)
        return fake(request)

    app = _storage(net, tmp_path, "pc")
    app.list()
    app.start_merge()
    assert held.wait(10)

    status = app.start_merge()
    assert status["state"] == "running"
    assert status["total"] >= 1
    assert app.merge_status()["state"] == "running"
    release.set()
    app.wait_merge(10)

    assert app.merge_status()["state"] == "done"
    moved = [file_id for file_id, _to in fake.moves]
    assert len(moved) == len(set(moved))
    app.dismiss_merge()
    assert app.merge_status() is None


def test_la_vieja_no_va_a_la_papelera_si_le_queda_algo(tmp_path):
    fake, _winner, loser = _split(tmp_path)

    def late(request):
        """Cada vez que se mueve algo, llega otro archivo a la vieja."""
        if "addParents" in request.url.params:
            fake._add("tarde.mp3", [loser], "audio/mpeg", b"x")
        return fake(request)

    app = _storage(late, tmp_path, "pc")
    app.list()

    status = app.merge_folders()

    assert status["state"] == "error"
    assert status["error"] == "other"
    assert not fake.files[loser]["trashed"]


def test_cambiar_de_cuenta_corta_el_juntado(tmp_path):
    fake, _winner, loser = _split(tmp_path)

    def leaving(request):
        if "addParents" in request.url.params:
            app.retire(wait=0)
        return fake(request)

    app = _storage(leaving, tmp_path, "pc")
    app.list()

    assert app.merge_folders()["state"] == "error"
    assert len(fake.moves) <= 1
    assert not fake.files[loser]["trashed"]


# --------------------------------------------------------------------- diario
def _pending(tmp_path):
    """El movil tiene en la perdedora una descarga anotada solo en su diario."""
    fake = FakeDrive()

    def loser_side():
        _put(_storage(fake, tmp_path, "movil"), tmp_path, "A/subido.mp3")
        _put(_storage(fake, tmp_path, "movil"), tmp_path, "A/pendiente.mp3",
             journal=True)

    winner, loser = _two_folders(
        fake,
        lambda: _put(_storage(fake, tmp_path, "pc"), tmp_path, "A/pc.mp3"),
        loser_side)
    return fake, winner, loser


ALL = ["A/pc.mp3", "A/pendiente.mp3", "A/subido.mp3"]


def test_quien_junta_sube_su_diario_pendiente_a_la_nueva(tmp_path):
    fake, _winner, loser = _pending(tmp_path)
    app = _storage(fake, tmp_path, "movil")
    app.list()
    assert app.merge_status()["songs"] == 2

    app.merge_folders()

    assert [f.key for f in app.list()] == ALL
    assert [f.key for f in _storage(fake, tmp_path, "otro").list()] == ALL
    assert not has_journal_lines(tmp_path / "movil" / "datos", "movil", loser)


@pytest.mark.parametrize("seen_split_before", [False, True])
def test_en_los_demas_el_diario_sube_al_arrancar(tmp_path, seen_split_before):
    fake, _winner, loser = _pending(tmp_path)
    if seen_split_before:
        _storage(fake, tmp_path, "movil").list()  # ya se paso a la buena
    app = _storage(fake, tmp_path, "pc")
    app.list()
    app.merge_folders()

    movil = _storage(fake, tmp_path, "movil")
    assert [f.key for f in movil.list()] == ALL
    movil.compact_index_journal()

    assert [f.key for f in _storage(fake, tmp_path, "otro").list()] == ALL
    assert not has_journal_lines(tmp_path / "movil" / "datos", "movil", loser)


def test_el_diario_de_una_carpeta_borrada_sigue_esperando(tmp_path):
    """Sin juntar: su audio esta en la papelera, no en la biblioteca."""
    fake, _winner, loser = _pending(tmp_path)
    _storage(fake, tmp_path, "movil").list()
    fake.files[loser]["trashed"] = True

    movil = _storage(fake, tmp_path, "movil")

    assert [f.key for f in movil.list()] == ["A/pc.mp3"]
    assert has_journal_lines(tmp_path / "movil" / "datos", "movil", loser)


# --------------------------------------------------------------------- caches
def _loser_subfolders(fake, loser) -> set[str]:
    return {loser} | {i for i in _below(fake, loser)
                      if fake.files[i]["mimeType"] == FOLDER_MIME}


def _cached_folders(tmp_path, device) -> set[str]:
    state = tmp_path / device / "snap" / "state.json"
    return set(json.loads(state.read_text("utf-8"))["folders"].values())


def test_se_olvidan_los_ids_de_carpeta_de_la_vieja(tmp_path):
    fake, winner, loser = _split(tmp_path)
    old = _loser_subfolders(fake, loser)
    app = _storage(fake, tmp_path, "pc")
    app.list()
    app._folder_id("Comun")
    # Como si quedara un id cacheado de la perdedora.
    app._folders["Otra"] = loser
    app._persist_folders()

    app.merge_folders()

    assert loser not in app._folders.values()
    assert not _cached_folders(tmp_path, "pc") & {loser}
    _put(app, tmp_path, "movil/nuevo.mp3")
    new = next(i for i, f in fake.files.items() if f["name"] == "nuevo.mp3")
    assert new in _files_below(fake, winner)
    assert old  # habia subcarpetas que olvidar


@pytest.mark.parametrize("first", ["listar", "descargar"])
def test_quien_tenia_la_vieja_guardada_se_pasa_al_arrancar(tmp_path, first):
    """No se habia enterado de la division y ya esta juntada."""
    fake, winner, loser = _split(tmp_path)
    app = _storage(fake, tmp_path, "pc")
    app.list()
    app.merge_folders()

    movil = _storage(fake, tmp_path, "movil")
    if first == "listar":
        movil.list()
    _put(movil, tmp_path, "movil/nuevo.mp3")

    new = next(i for i, f in fake.files.items() if f["name"] == "nuevo.mp3")
    assert new in _files_below(fake, winner)
    assert loser not in _cached_folders(tmp_path, "movil")


def test_una_app_abierta_en_la_vieja_se_pasa_al_releer(tmp_path):
    fake = FakeDrive()
    state = {}

    def loser_side():
        state["movil"] = _storage(fake, tmp_path, "movil")
        _put(state["movil"], tmp_path, "A/movil.mp3")

    first = _storage(fake, tmp_path, "pc")
    winner, _loser = _two_folders(
        fake, lambda: _put(first, tmp_path, "A/pc.mp3"), loser_side)
    app = _storage(fake, tmp_path, "pc")
    app.list()
    app.merge_folders()

    movil = state["movil"]
    movil._load_index(force=True)

    assert [f.key for f in movil.list()] == ["A/movil.mp3", "A/pc.mp3"]
    assert movil._folder_id("") == winner


# ------------------------------------------------------------------------ API
@pytest.fixture
def api(monkeypatch):
    def serve(storage):
        monkeypatch.setattr(main, "get_storage", lambda: storage)
        return TestClient(main.app)

    return serve


def test_la_api_informa_la_division_y_la_junta(tmp_path, api):
    fake, _winner, loser = _split(tmp_path)
    app = _storage(fake, tmp_path, "pc")
    client = api(app)

    info = client.get("/api/storage").json()
    assert info["merge"]["state"] == "split"
    assert info["merge"]["songs"] == 2

    started = client.post("/api/storage/merge")
    assert started.status_code == 202
    app.wait_merge(10)
    assert client.get("/api/storage").json()["merge"]["state"] == "done"
    assert fake.files[loser]["trashed"]
    assert client.post("/api/storage/merge/dismiss").status_code == 200
    assert "merge" not in client.get("/api/storage").json()


def test_la_api_sin_division_no_cambia(tmp_path, api):
    fake = FakeDrive()
    _fill(_storage(fake, tmp_path), tmp_path, "pc", "yt:aaaaaaaaaaa")
    client = api(_storage(fake, tmp_path))
    assert "merge" not in client.get("/api/storage").json()
    assert client.post("/api/storage/merge/dismiss").status_code == 200
    assert fake.moves == []


def test_la_api_sin_drive_no_junta(api):
    client = api(object.__new__(type("Local", (), {})))
    assert client.post("/api/storage/merge").status_code == 409
