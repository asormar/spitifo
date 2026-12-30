"""`SPITIFO_STATE_DIR`: donde va el estado del usuario en Android.

Bajo `Music/` Android solo deja escribir audio, asi que guardadas, listas,
portadas elegidas, escuchas y descartes daban 500. Aqui ese rechazo se imita
haciendo fallar la creacion de carpetas y temporales dentro de la biblioteca.
"""
from __future__ import annotations

import base64
import errno
import hashlib
import os
import tempfile
import time
from pathlib import Path

import pytest
from starlette.testclient import TestClient

from backend.app import main
from backend.app.art import ART_DIR, ArtBook, ArtRecord
from backend.app.playlists import Playlist, PlaylistBook
from backend.app.saved import SavedBook, SavedSong
from backend.app.storage import get_storage, reset_storage, set_storage
from backend.app.storage.local import STATE_DIR, LocalStorage

ENV = "SPITIFO_STATE_DIR"
SONG = "A/uno.mp3"
JPG = b"\xff\xd8\xff" + bytes(64)
JPG_SMALL = b"\xff\xd8\xff" + bytes(16)
ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture
def privada(tmp_path, monkeypatch):
    base = tmp_path / "privada"
    monkeypatch.setenv(ENV, str(base))
    return base


def _solo_audio(monkeypatch, root: Path) -> None:
    """Como el telefono: dentro de `root` no se crean carpetas ni temporales."""
    root = root.resolve()
    real_mkstemp, real_mkdir = tempfile.mkstemp, os.mkdir

    def dentro(path) -> bool:
        return path is not None and Path(path).resolve().is_relative_to(root)

    def mkstemp(suffix=None, prefix=None, dir=None, text=False):
        if dentro(dir):
            raise PermissionError(errno.EPERM, "Operation not permitted")
        return real_mkstemp(suffix, prefix, dir, text)

    def mkdir(path, mode=0o777, **kwargs):
        if dentro(path) and Path(path).resolve() != root and not Path(path).exists():
            raise PermissionError(errno.EPERM, "Operation not permitted")
        return real_mkdir(path, mode, **kwargs)

    monkeypatch.setattr(tempfile, "mkstemp", mkstemp)
    monkeypatch.setattr(os, "mkdir", mkdir)


def _biblioteca(root: Path) -> Path:
    (root / "A").mkdir(parents=True, exist_ok=True)
    (root / SONG).write_bytes(b"\xff\xfb\x90\x00" + bytes(413))
    return root


def _arbol(root: Path) -> dict[str, bytes]:
    return {p.relative_to(root).as_posix(): p.read_bytes()
            for p in root.rglob("*") if p.is_file()}


def _cancion(sid: str, titulo: str, stamp: float) -> SavedSong:
    return SavedSong(id=sid, title=titulo, artist="A", album=None,
                     duration=None, artwork_url=None, source="youtube",
                     source_id=sid[3:], itunes={}, file_key=None,
                     added_at=stamp, updated_at=stamp)


ID1, ID2, ID3 = "yt:aaaaaaaaaaa", "yt:bbbbbbbbbbb", "yt:ccccccccccc"


def _guardar(storage, sid: str, titulo: str, stamp: float) -> None:
    storage.save_saved(lambda b: b.upsert(_cancion(sid, titulo, stamp)))


def _titulos(storage) -> dict[str, str]:
    return {sid: s.title for sid, s in storage.load_saved().songs.items()
            if not s.deleted}


def _evento(t: int) -> dict:
    return {"t": t, "k": SONG, "d": 200_000, "l": 100_000, "p": 100_000,
            "r": "end", "o": "play"}


def _vieja(tmp_path: Path) -> Path:
    """Biblioteca con estado ya guardado dentro (un Android que si dejaba)."""
    root = _biblioteca(tmp_path / "lib")
    antes = os.environ.pop(ENV, None)
    try:
        s = LocalStorage(root)
        _guardar(s, ID1, "Vieja", 100.0)
        s.save_playlist(lambda b: b.upsert(Playlist(
            id="p1", name="Lista", keys=[SONG], updated_at=100.0)))
        work = tmp_path / "w.jpg"
        work.write_bytes(JPG)
        s.put_file(f"{ART_DIR}/abc.jpg", work)
        s.save_art(lambda b: b.upsert(ArtRecord(
            target="artist:a", key=f"{ART_DIR}/abc.jpg",
            small_key=f"{ART_DIR}/abc.jpg", source="upload",
            updated_at=100.0)))
        s.append_listens([_evento(1_790_000_000)])
        s.dismiss_artist("Fulano")
        s.save_silence(SONG, {"bytes": 1, "lead_s": 0.0, "tail_s": 0.0, "at": 1})
    finally:
        if antes is not None:
            os.environ[ENV] = antes
    return root


def _todo(storage) -> tuple:
    art = storage.load_art().records["artist:a"]
    return (_titulos(storage),
            sorted(storage.load_playlists().playlists),
            b"".join(storage.open_range(art.key)),
            storage.load_listens_summary(now=1_790_000_100),
            sorted(storage.load_discover().dismissed))


# ------------------------------------------------------------ el fallo y el fin
def test_android_guarda_y_relee_todo_tras_reiniciar(
        tmp_path, privada, monkeypatch):
    root = _biblioteca(tmp_path / "lib")
    _solo_audio(monkeypatch, root)
    pedido = {"t": int(time.time()), **{k: v for k, v in _evento(0).items()
                                        if k != "t"}}

    def arranque():
        set_storage(LocalStorage(root))
        return TestClient(main.create_app(), raise_server_exceptions=False)

    try:
        with arranque() as c:
            assert c.put("/api/saved", json={"songs": [
                {"id": ID1, "title": "Uno", "artist": "A", "source": "youtube",
                 "source_id": ID1[3:]}]}).status_code == 200
            assert c.put("/api/playlists/p1", json={
                "name": "Lista", "keys": [SONG]}).status_code == 200
            r = c.post("/api/art/upload", json={
                "target": "artist:a",
                "image": base64.b64encode(JPG).decode(),
                "small": base64.b64encode(JPG_SMALL).decode()})
            assert r.status_code == 200
            key = r.json()["key"]
            assert c.post("/api/listens",
                          json={"events": [pedido]}).status_code == 200
            assert c.post("/api/discover/dismiss",
                          json={"name": "Fulano"}).status_code == 200
            device = get_storage().device_id
        with arranque() as c:
            assert [s["id"] for s in c.get("/api/saved").json()["songs"]] == [ID1]
            assert "Lista" in c.get("/api/playlists").text
            assert c.get("/api/art").json()
            assert c.get("/api/audio", params={"key": key}).content == JPG
            assert c.get("/api/listens/summary").json()["recent"]
            assert get_storage().load_discover().dismissed
            assert get_storage().device_id == device
    finally:
        set_storage(None)
    assert sorted(_arbol(root)) == [SONG]


def test_sin_la_variable_las_rutas_son_las_de_siempre(tmp_path, monkeypatch):
    monkeypatch.delenv(ENV, raising=False)
    root = _vieja(tmp_path)
    s = LocalStorage(root)
    assert s.state == root / STATE_DIR
    rutas = set(_arbol(root))
    assert f"{ART_DIR}/abc.jpg" in rutas
    for nombre in ("library.json", "playlists.json", "art.json", "device-id"):
        assert f"{STATE_DIR}/{nombre}" in rutas
    assert not any(".migrated" in r for r in rutas)


# ------------------------------------------------------------------- traspaso
def test_trae_el_estado_viejo_sin_tocar_el_original(
        tmp_path, monkeypatch):
    root = _vieja(tmp_path)
    monkeypatch.delenv(ENV, raising=False)
    esperado = _todo(LocalStorage(root))
    viejo_id = LocalStorage(root).device_id
    original = _arbol(root)
    monkeypatch.setenv(ENV, str(tmp_path / "privada"))
    _solo_audio(monkeypatch, root)
    s = LocalStorage(root)
    assert _todo(s) == esperado
    assert s.device_id == viejo_id
    assert s.load_silence()
    assert _arbol(root) == original


def test_se_copia_una_sola_vez(tmp_path, privada):
    root = _vieja(tmp_path)
    s = LocalStorage(root)
    _guardar(s, ID1, "Nueva", 200.0)
    (s.state / "art.json").unlink()
    s2 = LocalStorage(root)
    assert _titulos(s2) == {ID1: "Nueva"}
    assert not (s2.state / "art.json").exists()


class _Kill(BaseException):
    pass


@pytest.mark.parametrize("tras", [0, 1, 3, 5, 7])
def test_una_copia_cortada_se_completa_en_el_siguiente_arranque(
        tmp_path, monkeypatch, tras):
    root = _vieja(tmp_path)
    monkeypatch.delenv(ENV, raising=False)
    esperado = _todo(LocalStorage(root))
    monkeypatch.setenv(ENV, str(tmp_path / "privada"))
    real, hechas = os.replace, []

    def cortar(a, b):
        if len(hechas) == tras:
            raise _Kill
        hechas.append(b)
        real(a, b)

    monkeypatch.setattr(os, "replace", cortar)
    with pytest.raises(_Kill):
        LocalStorage(root)
    monkeypatch.setattr(os, "replace", real)
    s = LocalStorage(root)
    assert _todo(s) == esperado
    assert not list((tmp_path / "privada").rglob("*.tmp"))


def test_lo_privado_mas_nuevo_no_se_pisa(tmp_path, privada, monkeypatch):
    root = _vieja(tmp_path)
    monkeypatch.delenv(ENV)
    _guardar(LocalStorage(root), ID2, "Solo vieja", 100.0)
    monkeypatch.setenv(ENV, str(privada))
    from backend.app.storage.local import _private_dir
    destino = _private_dir(ENV, root)
    destino.mkdir(parents=True)
    libro = SavedBook()
    libro.upsert(_cancion(ID1, "Privada nueva", 300.0))
    (destino / "library.json").write_bytes(libro.to_bytes())
    listas = PlaylistBook()
    listas.upsert(Playlist(id="p1", name="Privada", keys=[], updated_at=300.0))
    (destino / "playlists.json").write_bytes(listas.to_bytes())
    s = LocalStorage(root)
    assert _titulos(s) == {ID1: "Privada nueva", ID2: "Solo vieja"}
    assert s.load_playlists().playlists["p1"].name == "Privada"


def test_un_borrado_privado_no_revive_con_la_copia_vieja(
        tmp_path, privada, monkeypatch):
    root = _vieja(tmp_path)
    from backend.app.storage.local import _private_dir
    destino = _private_dir(ENV, root)
    destino.mkdir(parents=True)
    libro = ArtBook()
    libro.remove("artist:a", 300.0)
    (destino / "art.json").write_bytes(libro.to_bytes())
    assert LocalStorage(root).load_art().records["artist:a"].deleted


def _ilegible(monkeypatch, root: Path, *nombres: str):
    real = Path.read_bytes

    def leer(self):
        if self.name in nombres and self.is_relative_to(root):
            raise PermissionError(errno.EACCES, "denied")
        return real(self)

    monkeypatch.setattr(Path, "read_bytes", leer)
    return lambda: monkeypatch.setattr(Path, "read_bytes", real)


def test_carpeta_vieja_legible_a_medias(tmp_path, monkeypatch):
    root = _vieja(tmp_path)
    monkeypatch.delenv(ENV, raising=False)
    viejo_id = LocalStorage(root).device_id
    escuchas = LocalStorage(root).load_listens_summary(now=1_790_000_100)["tracks"][SONG]
    original = _arbol(root)
    monkeypatch.setenv(ENV, str(tmp_path / "privada"))
    nombres = ("library.json",
               *(p.name for p in (root / STATE_DIR).glob("discover-*")))
    arreglar = _ilegible(monkeypatch, root, *nombres)
    s = LocalStorage(root)
    assert sorted(s.load_playlists().playlists) == ["p1"]
    assert _titulos(s) == {}
    # La app sigue guardando, con un id nuevo para no chocar con lo pendiente.
    _guardar(s, ID3, "De ahora", 500.0)
    s.dismiss_artist("Mengano")
    s.append_listens([_evento(1_790_000_050)])
    assert s.device_id != viejo_id
    arreglar()
    s2 = LocalStorage(root)
    assert _titulos(s2) == {ID1: "Vieja", ID3: "De ahora"}
    assert sorted(s2.load_discover().dismissed) == ["fulano", "mengano"]
    total = s2.load_listens_summary(now=1_790_000_100)["tracks"][SONG]
    assert total["plays"] == escuchas["plays"] + 1
    assert _arbol(root) == original


@pytest.mark.parametrize("nombre", ["library.json", "playlists.json",
                                    "art.json"])
def test_un_libro_viejo_roto_no_bloquea_guardar(tmp_path, privada, nombre):
    root = _vieja(tmp_path)
    (root / STATE_DIR / nombre).write_bytes(b"{roto")
    s = LocalStorage(root)
    _guardar(s, ID3, "De ahora", 500.0)
    s.save_playlist(lambda b: b.upsert(Playlist(
        id="p2", name="Otra", keys=[], updated_at=500.0)))
    s.save_art(lambda b: b.remove("artist:b", 500.0))
    assert (root / STATE_DIR / nombre).read_bytes() == b"{roto"


def test_carpeta_vieja_que_no_se_puede_recorrer(tmp_path, privada, monkeypatch):
    root = _biblioteca(tmp_path / "lib")
    (root / STATE_DIR).write_bytes(b"")  # no es una carpeta: scandir falla
    s = LocalStorage(root)
    _guardar(s, ID1, "Uno", 1.0)
    assert _titulos(LocalStorage(root)) == {ID1: "Uno"}


def test_disco_lleno_al_copiar(tmp_path, privada, monkeypatch):
    root = _vieja(tmp_path)
    real = os.fsync

    def lleno(fd):
        raise OSError(errno.ENOSPC, "No space left on device")

    monkeypatch.setattr(os, "fsync", lleno)
    s = LocalStorage(root)
    assert _titulos(s) == {}
    assert not [p for p in privada.rglob("*") if p.is_file()]
    monkeypatch.setattr(os, "fsync", real)
    assert _titulos(LocalStorage(root)) == {ID1: "Vieja"}


def test_disco_lleno_al_guardar_se_dice(tmp_path, privada, monkeypatch):
    s = LocalStorage(_biblioteca(tmp_path / "lib"))
    _guardar(s, ID1, "Uno", 1.0)
    real = os.replace

    def lleno(a, b):
        raise OSError(errno.ENOSPC, "No space left on device")

    monkeypatch.setattr(os, "replace", lleno)
    with pytest.raises(OSError):
        _guardar(s, ID2, "Dos", 2.0)
    monkeypatch.setattr(os, "replace", real)
    assert _titulos(s) == {ID1: "Uno"}
    assert _titulos(LocalStorage(s.root)) == {ID1: "Uno"}


# ---------------------------------------------------------- varias bibliotecas
def test_dos_bibliotecas_no_mezclan_estado(tmp_path, privada):
    a = LocalStorage(_biblioteca(tmp_path / "a"))
    b = LocalStorage(_biblioteca(tmp_path / "b"))
    _guardar(a, ID1, "De A", 1.0)
    work = tmp_path / "w.jpg"
    work.write_bytes(JPG)
    a.put_file(f"{ART_DIR}/abc.jpg", work)
    assert _titulos(b) == {}
    with pytest.raises(FileNotFoundError):
        b.stat(f"{ART_DIR}/abc.jpg")
    assert a.device_id != b.device_id
    assert a.state != b.state


def test_volver_de_drive_encuentra_lo_local(tmp_path, privada, monkeypatch):
    root = _biblioteca(tmp_path / "lib")
    monkeypatch.setenv("SPITIFO_LIBRARY", str(root))
    monkeypatch.delenv("SPITIFO_STORAGE", raising=False)
    set_storage(None)
    try:
        _guardar(get_storage(), ID1, "Local", 1.0)
        set_storage(object())  # el adapter de otra cuenta
        reset_storage()
        assert _titulos(get_storage()) == {ID1: "Local"}
    finally:
        set_storage(None)


def test_android_pasa_la_variable_en_files_dir():
    kotlin = (ROOT / "android" / "app" / "src" / "main" / "kotlin" / "dev"
              / "spitifo" / "Backend.kt").read_text("utf-8")
    assert (f'"{ENV}",\n                File(app.filesDir, "library-state")'
            in kotlin.replace("\r\n", "\n"))
