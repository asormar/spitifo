"""X44: un adapter retirado con una subida chica en vuelo y el adapter nuevo
escribiendo el mismo archivo por primera vez no deben crear DOS archivos con
el mismo nombre por dispositivo en Drive.

El indice (`index-<device>.json`) ya estaba protegido: su subida va bajo el
`upload_lock` del journal COMPARTIDO entre adapters viejos y nuevos, y quien
espera ese turno vuelve a listar antes de crear
(`test_journal_switching.test_una_subida_abandonada_no_pisa_la_del_adapter_nuevo`).
Este test lleva el mismo escenario al resto de `SMALL_PREFIXES`: playlists,
library, art, listens (mes y agregado), artistinfo, discover y fileinfo.

Escenario, el mas realista tras un cambio de cuenta/almacenamiento
(`main._leaving_storage` -> `retire` -> adapter nuevo): el adapter viejo ya
entro a CREAR su archivo chico y la subida esta en vuelo (aca: frenada antes
de llegar a FakeDrive); se lo retira con `wait=0` (su candado del indice esta
libre, asi que `retire` no espera esta subida); el adapter nuevo arranca (su
`warm_small_files` de arranque lista y NO ve el archivo en vuelo) y escribe el
mismo archivo por primera vez. Al soltarse la subida vieja, en Drive tiene que
quedar UN solo archivo con ese nombre y la lectura mergeada tiene que ver los
dos cambios.
"""
from __future__ import annotations

import hashlib
import threading

import httpx
import pytest

from backend.app.art import ArtRecord, art_keys
from backend.app.artistinfo import MATCH_RULE
from backend.app.cloud.drive import DriveStorage
from backend.app.fileinfo import clean_record
from backend.app.playlists import Playlist
from backend.app.saved import SavedSong
from fake_drive import FakeDrive

T0 = 1_772_000_000  # 2026-02-27
FILEINFO_T0 = 1_760_000_000  # 2025-10-09


class _Tok:
    def access_token(self) -> str:
        return "tok"

    def invalidate(self) -> None:
        pass


def _adapter(fake: FakeDrive, tmp_path, sub: str = "data") -> DriveStorage:
    return DriveStorage(
        _Tok(), httpx.Client(transport=httpx.MockTransport(fake)), "dev",
        sleep=lambda _s: None, journal_dir=tmp_path / sub)


def _nombres(fake: FakeDrive, name: str) -> list[dict]:
    return [f for f in fake.files.values()
            if f["name"] == name and not f["trashed"]]


def _song(sid: str, title: str, source_id: str, at: float = 10.0) -> SavedSong:
    return SavedSong(id=sid, title=title, artist="Artista", album=None,
                     duration=None, artwork_url=None, source="youtube",
                     source_id=source_id, itunes={}, file_key=None,
                     added_at=at, updated_at=at)


def _art(target: str, at: float) -> ArtRecord:
    digest = hashlib.sha256(target.encode()).hexdigest()
    big_key, small_key = art_keys(digest)
    return ArtRecord(target=target, key=big_key, small_key=small_key,
                     source="upload", updated_at=at)


def _evento(t: int, key: str) -> dict:
    return {"t": t, "k": key, "d": 200_000, "l": 100_000, "p": 100_000,
            "r": "end", "o": "play"}


def _ficha(name: str, at: float) -> dict:
    return {"name": name, "mbid": f"m-{name}", "genres": [["rock", 1]],
            "similar": [], "fetched_at": at, "status": "ok",
            "rule": MATCH_RULE}


def _fileinfo(at: float = FILEINFO_T0) -> dict:
    return clean_record({"verdict": "match", "at": at, "bytes": 1000,
                         "meta": "itunes", "file": "youtube"})


# Cada caso: (id, nombres que no deben duplicarse, escritura del adapter viejo,
# escritura del adapter nuevo, chequeo sobre un adapter verificador nuevo).
CASOS = [
    pytest.param(
        "playlists",
        ["playlists-dev.json"],
        lambda s: s.save_playlist(
            lambda b: b.upsert(Playlist("vieja", "Vieja", [], 10.0))),
        lambda s: s.save_playlist(
            lambda b: b.upsert(Playlist("nueva", "Nueva", [], 20.0))),
        lambda s: {p.id for p in s.load_playlists(force=True).live()},
        {"vieja", "nueva"},
        id="playlists"),
    pytest.param(
        "library",
        ["library-dev.json"],
        lambda s: s.save_saved(
            lambda b: b.upsert(_song("yt:dQw4w9WgXcQ", "Vieja", "dQw4w9WgXcQ"))),
        lambda s: s.save_saved(
            lambda b: b.upsert(_song("yt:aqz-KE-bpKQ", "Nueva", "aqz-KE-bpKQ"))),
        lambda s: {song.id for song in s.load_saved(force=True).live()},
        {"yt:dQw4w9WgXcQ", "yt:aqz-KE-bpKQ"},
        id="library"),
    pytest.param(
        "art",
        ["art-dev.json"],
        lambda s: s.save_art(
            lambda b: b.upsert(_art("album:viejo", 10.0))),
        lambda s: s.save_art(
            lambda b: b.upsert(_art("album:nuevo", 20.0))),
        lambda s: {r.target for r in s.load_art(force=True).live()},
        {"album:viejo", "album:nuevo"},
        id="art"),
    pytest.param(
        "listens",
        ["listens-dev-2026-02.json", "listenagg-dev.json"],
        lambda s: (s.append_listens([_evento(T0, "A/vieja.mp3")], now=T0),
                   s.flush_listens(now=T0)),
        lambda s: (s.append_listens([_evento(T0 + 10, "A/nueva.mp3")],
                                    now=T0 + 10),
                   s.flush_listens(now=T0 + 10)),
        lambda s: {k for k, m in
                   s.load_listens_summary(now=T0 + 100)["tracks"].items()
                   if m["plays"] == 1},
        {"A/vieja.mp3", "A/nueva.mp3"},
        id="listens"),
    pytest.param(
        "artistinfo",
        ["artistinfo-dev.json"],
        lambda s: s.save_artistinfo({"vieja": _ficha("Vieja", 10.0)}),
        lambda s: s.save_artistinfo({"nueva": _ficha("Nueva", 20.0)}),
        lambda s: s.load_artistinfo(),
        {"vieja", "nueva"},
        id="artistinfo"),
    pytest.param(
        "discover",
        ["discover-dev.json"],
        lambda s: s.dismiss_artist("Vieja", now=1000.0),
        lambda s: s.dismiss_artist("Nueva", now=2000.0),
        lambda s: s.load_discover().dismissed_set(),
        {"vieja", "nueva"},
        id="discover"),
    pytest.param(
        "fileinfo",
        ["fileinfo-dev-2025-10.json"],
        lambda s: s.save_fileinfo("vieja.mp3", _fileinfo()),
        lambda s: s.save_fileinfo("nueva.mp3", _fileinfo()),
        lambda s: s.load_fileinfo(),
        {"vieja.mp3", "nueva.mp3"},
        id="fileinfo"),
]


@pytest.mark.parametrize("caso,names,escribir_viejo,escribir_nuevo,leer,esperado",
                         CASOS)
def test_retirado_en_vuelo_y_nuevo_no_crean_dos_archivos_con_el_mismo_nombre(
        tmp_path, caso, names, escribir_viejo, escribir_nuevo, leer, esperado):
    fake = FakeDrive()
    viejo = _adapter(fake, tmp_path)

    dentro, soltar = threading.Event(), threading.Event()
    crear_real = viejo._create_file

    def crear_lenta(name, data):
        if name in names:
            dentro.set()
            assert soltar.wait(10)
        return crear_real(name, data)

    viejo._create_file = crear_lenta
    errores: dict[str, BaseException] = {}

    def correr(clave, fn, storage):
        try:
            fn(storage)
        except BaseException as exc:  # se reporta en el assert final
            errores[clave] = exc

    hilo_viejo = threading.Thread(
        target=correr, args=("viejo", escribir_viejo, viejo), daemon=True)
    hilo_viejo.start()
    assert dentro.wait(10), "la subida del adapter viejo nunca entro a crear"

    # El cambio retira al viejo sin esperarlo (no esta subiendo el indice) y
    # arma el nuevo, cuyo arranque lista la carpeta: el archivo en vuelo no
    # existe todavia para el.
    viejo.retire(wait=0)
    nuevo = _adapter(fake, tmp_path)
    nuevo.warm_small_files()

    hilo_nuevo = threading.Thread(
        target=correr, args=("nuevo", escribir_nuevo, nuevo), daemon=True)
    hilo_nuevo.start()
    hilo_nuevo.join(0.15)  # antes del arreglo el nuevo termina aca; despues, espera
    soltar.set()
    hilo_viejo.join(10)
    hilo_nuevo.join(10)
    assert not hilo_viejo.is_alive() and not hilo_nuevo.is_alive()
    assert errores == {}

    for name in names:
        assert len(_nombres(fake, name)) == 1, name

    verificador = _adapter(fake, tmp_path, "verificador")
    assert set(leer(verificador)) == esperado


def test_duplicados_ya_existentes_se_mergean_al_leer_sin_borrarlos(tmp_path):
    """Si en Drive YA hay dos `playlists-dev.json` (de antes del arreglo), el
    lector los mergea (lo mas reciente gana por playlist, como siempre) y la
    proxima escritura parte de ese merge: ninguno de los dos se borra."""
    from backend.app.playlists import PlaylistBook

    fake = FakeDrive()
    sembrador = _adapter(fake, tmp_path)
    sembrador.save_playlist(
        lambda b: b.upsert(Playlist("p1", "Una", [], 10.0)))
    duplicado = PlaylistBook(playlists={
        "p2": Playlist("p2", "Dos", [], 20.0)})
    sembrador._create_file("playlists-dev.json", duplicado.to_bytes())
    assert len(_nombres(fake, "playlists-dev.json")) == 2

    lector = _adapter(fake, tmp_path, "lector")
    assert {p.id for p in lector.load_playlists(force=True).live()} == {
        "p1", "p2"}

    lector.save_playlist(
        lambda b: b.upsert(Playlist("p3", "Tres", [], 30.0)))
    # Siguen los dos archivos, ninguno borrado, y uno de ellos (el que la
    # escritura reemplazo) ya trae el merge entero mas lo nuevo.
    assert len(_nombres(fake, "playlists-dev.json")) == 2
    libros = [PlaylistBook.from_bytes(f["data"])
              for f in _nombres(fake, "playlists-dev.json")]
    assert any({p.id for p in libro.live()} == {"p1", "p2", "p3"}
               for libro in libros)
    verificador = _adapter(fake, tmp_path, "verificador")
    assert {p.id for p in verificador.load_playlists(force=True).live()} == {
        "p1", "p2", "p3"}


@pytest.mark.parametrize("caso,names,escribir_viejo,escribir_nuevo,leer,esperado",
                         CASOS[:3])
def test_libro_en_memoria_no_pisa_lo_que_escribio_otro_adapter(
        tmp_path, caso, names, escribir_viejo, escribir_nuevo, leer, esperado):
    """Visto con Drive real (2026-12-09): el archivo propio YA existe y los dos
    adapters lo tienen leido en memoria (dentro del TTL). El nuevo escribe; el
    retirado, al soltarse su escritura, partia de su copia vieja y borraba lo
    del nuevo. Tiene que releer antes de escribir encima."""
    fake = FakeDrive()
    sembrador = _adapter(fake, tmp_path, "sembrador")
    escribir_viejo(sembrador)  # el archivo propio ya existe
    viejo = _adapter(fake, tmp_path, "viejo")
    nuevo = _adapter(fake, tmp_path, "nuevo")
    leer(viejo)
    leer(nuevo)
    # Ahora cada uno escribe lo suyo, el nuevo primero.
    escribir_nuevo(nuevo)
    escribir_viejo_otro = {
        "playlists": lambda s: s.save_playlist(
            lambda b: b.upsert(Playlist("tarde", "Tarde", [], 30.0))),
        "library": lambda s: s.save_saved(
            lambda b: b.upsert(_song("yt:9bZkp7q19f0", "Tarde", "9bZkp7q19f0"))),
        "art": lambda s: s.save_art(
            lambda b: b.upsert(_art("album:tarde", 30.0))),
    }[caso]
    escribir_viejo_otro(viejo)
    tarde = {"playlists": "tarde", "library": "yt:9bZkp7q19f0",
             "art": "album:tarde"}[caso]
    for name in names:
        assert len(_nombres(fake, name)) == 1, name
    verificador = _adapter(fake, tmp_path, "verificador")
    assert leer(verificador) == esperado | {tarde}
