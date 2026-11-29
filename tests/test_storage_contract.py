"""Contrato del puerto `Storage`: el mismo para TODOS los adapters.

El adapter de disco (`LocalStorage`) es el unico de hoy, pero los tests estan
parametrizados sobre el fixture `storage`: sumar un adapter a `ADAPTERS` alcanza
para que herede toda la bateria (docs/adr/0002-user-owned-storage.md, seccion 9).

Todo OFFLINE: se escribe en la subcarpeta temporal de cada adapter.
"""
from __future__ import annotations

import os
from pathlib import Path

import httpx
import pytest

from backend.app.playlists import Playlist
from backend.app.storage import InvalidKey, StoredFile, validate_key
from backend.app.storage.local import LocalStorage

#: Adapters que tiene que cumplir el contrato. Agregar uno es una linea.
ADAPTERS = ("local", "drive")


class _FakeTokens:
    """Origen de tokens de prueba: siempre el mismo, sin red."""

    def access_token(self) -> str:
        return "test-token"

    def invalidate(self) -> None:
        pass


def _drive_storage(tmp_path: Path):
    """`DriveStorage` sobre el Drive falso, con cache en `tmp_path`."""
    from fake_drive import FakeDrive
    from backend.app.cloud.cache import AudioCache
    from backend.app.cloud.drive import DriveStorage

    client = httpx.Client(transport=httpx.MockTransport(FakeDrive()))
    cache = AudioCache(tmp_path / "cache", budget_bytes=256 * 1024 * 1024)
    return DriveStorage(_FakeTokens(), client, "contract", cache=cache,
                        sleep=lambda _s: None)


def _drive_device(fake, device_id: str, clock):
    """Otro dispositivo sobre el MISMO Drive falso (el mismo `FakeDrive`)."""
    from backend.app.cloud.drive import DriveStorage

    client = httpx.Client(transport=httpx.MockTransport(fake))
    return DriveStorage(_FakeTokens(), client, device_id, clock=clock,
                        sleep=lambda _s: None)


@pytest.fixture(params=sorted(ADAPTERS))
def adapter(request, tmp_path):
    """(nombre, adapter) por parametro. La raiz local vive en `tmp_path/root`."""
    root = tmp_path / "root"
    root.mkdir()
    if request.param == "local":
        return request.param, LocalStorage(root)
    return request.param, _drive_storage(tmp_path)


@pytest.fixture
def storage(adapter):
    return adapter[1]


@pytest.fixture
def adapter_name(adapter):
    return adapter[0]


def _origen(tmp_path: Path, data: bytes) -> Path:
    """Archivo fuente para `put_file` FUERA de la raiz (para poder moverlo)."""
    src = tmp_path / f"origen-{os.urandom(4).hex()}.mp3"
    src.write_bytes(data)
    return src


def _poner(storage, tmp_path: Path, key: str, data: bytes) -> str:
    storage.put_file(key, _origen(tmp_path, data))
    return key


# ------------------------------------------------------------------- validacion
CLAVES_INVALIDAS = [
    "../x.mp3", "/abs.mp3", "a\\b.mp3", "C:/x.mp3", "a//b.mp3", "./a.mp3",
    "a/../b.mp3", "a/", "/", "", '"', "a\x00b.mp3", "a/\x01b.mp3",
    "a?b.mp3", "*", "x" * 1025,
]


@pytest.mark.parametrize("clave", CLAVES_INVALIDAS)
def test_clave_invalida_la_rechazan_todos_los_metodos(storage, tmp_path, clave):
    with pytest.raises(InvalidKey):
        storage.stat(clave)
    with pytest.raises(InvalidKey):
        list(storage.open_range(clave))
    with pytest.raises(InvalidKey):
        storage.delete(clave)
    with pytest.raises(InvalidKey):
        storage.put_file(clave, _origen(tmp_path, b"x"))


def test_validate_key_devuelve_la_clave_tal_cual():
    assert validate_key("Beyoncé/Beyoncé - Halo.mp3") == "Beyoncé/Beyoncé - Halo.mp3"
    assert validate_key("a/b/c.mp3") == "a/b/c.mp3"


# --------------------------------------------------------------- put/stat/list
def test_put_luego_stat_y_list(storage, adapter_name, tmp_path):
    data = b"0123456789"
    key = _poner(storage, tmp_path, "Artista/Artista - Tema.mp3", data)

    f = storage.stat(key)
    assert isinstance(f, StoredFile)
    assert f.key == key
    assert f.size == len(data)
    assert f.mtime > 0
    if adapter_name == "local":
        assert f.etag is None  # el disco no tiene revision de proveedor
    else:
        assert f.etag  # la nube trae la revision (version) del proveedor

    listado = list(storage.list())
    assert [x.key for x in listado] == [key]
    assert listado[0].size == len(data)


def test_put_file_mueve_el_origen(storage, tmp_path):
    src = _origen(tmp_path, b"abc")
    storage.put_file("A/A - x.mp3", src)
    assert not src.exists(), "put_file tiene que MOVER, no copiar"


def test_put_sobreescribe_la_misma_clave(storage, tmp_path):
    key = _poner(storage, tmp_path, "A/A - x.mp3", b"aaaa")
    _poner(storage, tmp_path, key, b"bb")

    assert storage.stat(key).size == 2
    assert len(list(storage.list())) == 1


def test_list_ignora_lo_que_no_es_audio(storage, tmp_path):
    _poner(storage, tmp_path, "A/cancion.mp3", b"x")
    _poner(storage, tmp_path, "A/notas.txt", b"x")
    assert [f.key for f in storage.list()] == ["A/cancion.mp3"]


def test_list_ignora_ocultos(storage, tmp_path):
    _poner(storage, tmp_path, "A/cancion.mp3", b"x")
    _poner(storage, tmp_path, "A/.oculto.mp3", b"x")
    _poner(storage, tmp_path, ".carpeta/otra.mp3", b"x")
    assert [f.key for f in storage.list()] == ["A/cancion.mp3"]


def test_list_usa_extension_sin_importar_mayusculas(storage, tmp_path):
    _poner(storage, tmp_path, "A/mayus.MP3", b"x")
    assert [f.key for f in storage.list()] == ["A/mayus.MP3"]


# ------------------------------------------------- media nueva: video y jpg
def test_list_incluye_video_y_miniaturas(storage, tmp_path):
    """`list()` suma video (.mp4/.webm/.mkv) y el sidecar `.jpg`; el resto no."""
    for key in ("A/tema.mp3", "A/clip.mp4", "A/clip.jpg", "A/otro.webm",
                "A/matroska.mkv", "A/notas.txt"):
        _poner(storage, tmp_path, key, b"x")
    assert sorted(f.key for f in storage.list()) == [
        "A/clip.jpg", "A/clip.mp4", "A/matroska.mkv", "A/otro.webm",
        "A/tema.mp3"]


@pytest.mark.parametrize("ext", [".mp4", ".webm", ".mkv", ".jpg"])
def test_video_y_miniatura_round_trip(storage, tmp_path, ext):
    """put -> stat -> open_range (con rango) sobre las extensiones nuevas."""
    data = bytes(range(256)) * 3  # 768 bytes
    key = f"A/A - Clip{ext}"
    _poner(storage, tmp_path, key, data)

    assert storage.stat(key).size == len(data)
    assert b"".join(storage.open_range(key)) == data
    assert b"".join(storage.open_range(key, 10, 20)) == data[10:21]
    assert [f.key for f in storage.list()] == [key]


# ------------------------------------------------------------------ open_range
def test_open_range_completo(storage, tmp_path):
    data = bytes(range(256)) * 4  # 1 KiB
    key = _poner(storage, tmp_path, "A/x.mp3", data)
    assert b"".join(storage.open_range(key)) == data


def test_open_range_es_inclusivo(storage, tmp_path):
    data = b"0123456789"
    key = _poner(storage, tmp_path, "A/x.mp3", data)
    assert b"".join(storage.open_range(key, 2, 5)) == b"2345"


def test_open_range_solo_inicio(storage, tmp_path):
    data = b"0123456789"
    key = _poner(storage, tmp_path, "A/x.mp3", data)
    assert b"".join(storage.open_range(key, 2)) == b"23456789"


def test_open_range_end_mas_alla_del_tamano(storage, tmp_path):
    data = b"0123456789"
    key = _poner(storage, tmp_path, "A/x.mp3", data)
    assert b"".join(storage.open_range(key, 5, 100)) == b"56789"


def test_open_range_vacio(storage, tmp_path):
    data = b"0123456789"
    key = _poner(storage, tmp_path, "A/x.mp3", data)
    # end < start no devuelve nada
    assert b"".join(storage.open_range(key, 5, 4)) == b""
    # arrancar en el final tampoco
    assert b"".join(storage.open_range(key, len(data))) == b""


def test_open_range_cruza_varios_chunks(storage, tmp_path):
    """Un archivo mas grande que CHUNK (64 KiB) se lee entero y en orden."""
    data = bytes(range(256)) * 1024  # 256 KiB
    key = _poner(storage, tmp_path, "A/grande.mp3", data)
    assert b"".join(storage.open_range(key)) == data
    assert b"".join(storage.open_range(key, 100, 70000)) == data[100:70001]


# ------------------------------------------------------------------- errores
def test_clave_inexistente_da_filenotfound(storage):
    for llamada in (
        lambda: storage.stat("A/no-existe.mp3"),
        lambda: list(storage.open_range("A/no-existe.mp3")),
        lambda: storage.delete("A/no-existe.mp3"),
    ):
        with pytest.raises(FileNotFoundError):
            llamada()


def test_delete_luego_filenotfound(storage, tmp_path):
    key = _poner(storage, tmp_path, "A/A - x.mp3", b"x")
    storage.delete(key)
    with pytest.raises(FileNotFoundError):
        storage.stat(key)
    with pytest.raises(FileNotFoundError):
        storage.delete(key)
    assert list(storage.list()) == []


# ------------------------------------------------------------------- unicode
def test_claves_unicode(storage, tmp_path):
    key = "Beyoncé/Beyoncé - Halo.mp3"
    data = b"\xff\xfb\x90\x00" + b"\x00" * 16
    f = storage.put_file(key, _origen(tmp_path, data))

    assert f.key == key
    assert storage.stat(key).size == len(data)
    assert [x.key for x in storage.list()] == [key]
    assert b"".join(storage.open_range(key)) == data


# ------------------------------------------------------------------- symlinks
def test_un_symlink_que_escapa_de_la_raiz_no_se_sirve(tmp_path):
    """Un enlace dentro de la biblioteca no puede exponer archivos de afuera."""
    fuera = tmp_path / "fuera"
    fuera.mkdir()
    (fuera / "secreto.mp3").write_bytes(b"secreto")

    root = tmp_path / "root"
    root.mkdir()
    enlace = root / "atajo"
    try:
        enlace.symlink_to(fuera, target_is_directory=True)
    except (OSError, NotImplementedError):
        pytest.skip("no se pueden crear symlinks (privilegios en Windows)")

    storage = LocalStorage(root)
    with pytest.raises(InvalidKey):
        storage.stat("atajo/secreto.mp3")
    with pytest.raises(InvalidKey):
        list(storage.open_range("atajo/secreto.mp3"))
    # `list()` tampoco lo publica: recorre pero no sigue el enlace hacia afuera
    assert [f.key for f in storage.list()] == []


@pytest.mark.skipif(os.name != "nt", reason="el prefijo de ruta larga es de Windows")
def test_crear_la_carpeta_mientras_se_valida_no_invalida_la_clave(tmp_path,
                                                                  monkeypatch):
    r"""Dos descargas del mismo artista nuevo: si una crea la carpeta mientras la
    otra resuelve su ruta, `resolve()` la devuelve con el prefijo de ruta
    larga adelante."""
    import ntpath

    storage = LocalStorage(tmp_path / "root")
    resolver = ntpath._getfinalpathname_nonstrict

    def con_carpeta_a_mitad(path, *args, **kwargs):
        resuelta = resolver(path, *args, **kwargs)
        (storage.root / "Nuevo").mkdir(exist_ok=True)
        return resuelta

    monkeypatch.setattr(ntpath, "_getfinalpathname_nonstrict",
                        con_carpeta_a_mitad)
    key = _poner(storage, tmp_path, "Nuevo/Nuevo - T.mp3", b"x")
    assert [f.key for f in storage.list()] == [key]


def test_describe_es_la_etiqueta_de_la_raiz(tmp_path):
    root = tmp_path / "root"
    storage = LocalStorage(root)
    assert storage.describe() == str(root)


@pytest.mark.skipif(os.name == "nt", reason="Windows no deja crear un archivo con '?'")
def test_list_no_publica_nombres_que_no_son_claves_validas(tmp_path):
    """En Linux/Android un archivo puede llevar '?': no se lista, daria 404."""
    root = tmp_path / "root"
    (root / "A").mkdir(parents=True)
    (root / "A" / "que?.mp3").write_bytes(b"x")
    (root / "A" / "bien.mp3").write_bytes(b"x")
    assert [f.key for f in LocalStorage(root).list()] == ["A/bien.mp3"]


def test_stat_no_lee_la_duracion(storage, tmp_path):
    """stat corre en cada seek de /api/audio: no puede parsear el archivo."""
    key = _poner(storage, tmp_path, "A/A - T.mp3", b"no es un mp3 real")
    assert storage.stat(key).duration is None


# ------------------------------------------------------------------ etiquetas
def _mp3_etiquetado(mp3: Path, dest: Path, **tags: str) -> Path:
    """Copia del MP3 sintetico con etiquetas ID3 escritas por mutagen."""
    from mutagen.easyid3 import EasyID3
    from mutagen.id3 import ID3NoHeaderError

    dest.write_bytes(mp3.read_bytes())
    try:
        audio = EasyID3(str(dest))
    except ID3NoHeaderError:
        audio = EasyID3()
    for k, v in tags.items():
        audio[k] = v
    audio.save(str(dest))
    return dest


def test_list_trae_titulo_artista_y_album(storage, tmp_path, mp3_desde_wav):
    """Escuchar agrupa por artista y album: `list()` trae las etiquetas.

    En disco salen de la misma lectura de mutagen que la duracion; en la nube,
    del indice que se escribio al subir el archivo.
    """
    src = _mp3_etiquetado(mp3_desde_wav, tmp_path / "origen-tags.mp3",
                          title="Canción", artist="Ñandú", album="Primero")
    storage.put_file("Ñandú/Ñandú - Canción.mp3", src)

    (f,) = list(storage.list())
    assert (f.title, f.artist, f.album) == ("Canción", "Ñandú", "Primero")
    assert f.duration and f.duration > 2


def test_list_sin_etiquetas_las_deja_vacias(storage, tmp_path, mp3_desde_wav):
    """Un archivo sin etiquetas no inventa nada: la UI cae al nombre."""
    from mutagen.id3 import ID3NoHeaderError, delete

    src = tmp_path / "origen-sin-tags.mp3"
    src.write_bytes(mp3_desde_wav.read_bytes())
    # El MP3 de la sesion es compartido y otros tests le escriben etiquetas.
    try:
        delete(str(src))
    except ID3NoHeaderError:
        pass
    storage.put_file("A/A - T.mp3", src)

    (f,) = list(storage.list())
    assert not f.title and not f.artist and not f.album


# ------------------------------------------------------------------ playlists
def test_playlists_arrancan_vacias(storage):
    assert storage.load_playlists().live() == []


def test_guardar_y_leer_una_playlist(storage):
    storage.save_playlist(lambda b: b.upsert(
        Playlist(id="p1", name="Viaje", keys=["A/a.mp3"], updated_at=1.0)))

    (guardada,) = storage.load_playlists().live()
    assert (guardada.id, guardada.name, guardada.keys) == (
        "p1", "Viaje", ["A/a.mp3"])


def test_dos_guardados_conservan_las_dos_playlists(storage):
    storage.save_playlist(lambda b: b.upsert(Playlist("p1", "Una", [], 1.0)))
    storage.save_playlist(lambda b: b.upsert(Playlist("p2", "Otra", [], 2.0)))

    book = storage.load_playlists()
    assert set(book.playlists) == {"p1", "p2"}
    assert [p.name for p in book.live()] == ["Otra", "Una"]


def test_remove_saca_la_playlist_de_live(storage):
    storage.save_playlist(lambda b: b.upsert(
        Playlist("p1", "Viaje", ["A/a.mp3"], 1.0)))

    book = storage.save_playlist(lambda b: b.remove("p1", 2.0))

    assert book.live() == []
    assert book.playlists["p1"].deleted is True
    assert book.playlists["p1"].name == "Viaje"
    assert storage.load_playlists().live() == []


def test_playlists_locales_viven_en_una_carpeta_oculta(tmp_path):
    """`.spitifo/` no puede aparecer como biblioteca en `list()`."""
    root = tmp_path / "root"
    storage = LocalStorage(root)
    storage.save_playlist(lambda b: b.upsert(
        Playlist("p1", "Viaje", ["A/a.mp3"], 1.0)))

    assert (root / ".spitifo" / "playlists.json").is_file()
    assert list(storage.list()) == []


def test_playlists_locales_ilegibles_no_se_pisan(tmp_path):
    root = tmp_path / "root"
    storage = LocalStorage(root)
    path = root / ".spitifo" / "playlists.json"
    path.parent.mkdir(parents=True)
    path.write_bytes(b"{roto")

    # Leer devuelve un libro vacio, pero guardar NO pisa lo que no entendio.
    assert storage.load_playlists().live() == []
    with pytest.raises(RuntimeError):
        storage.save_playlist(lambda b: b.upsert(Playlist("p1", "X", [], 1.0)))
    assert path.read_bytes() == b"{roto"


def test_dos_dispositivos_mezclan_sus_playlists(tmp_path):
    """Cada equipo escribe su archivo; la vista es el merge de todos."""
    from backend.app.cloud.base import INDEX_TTL
    from fake_drive import FakeDrive

    fake = FakeDrive()
    now = [1000.0]
    a = _drive_device(fake, "A", lambda: now[0])
    b = _drive_device(fake, "B", lambda: now[0])

    a.save_playlist(lambda bk: bk.upsert(
        Playlist("p1", "De A", ["A/a.mp3"], 10.0)))
    now[0] += INDEX_TTL + 1
    assert [p.name for p in b.load_playlists().live()] == ["De A"]

    b.save_playlist(lambda bk: bk.upsert(Playlist("p2", "De B", [], 15.0)))
    now[0] += INDEX_TTL + 1
    assert {p.id for p in a.load_playlists().live()} == {"p1", "p2"}

    # Misma id: gana el `updated_at` mas nuevo.
    a.save_playlist(lambda bk: bk.upsert(
        Playlist("p1", "De A nueva", [], 20.0)))
    now[0] += INDEX_TTL + 1
    merged = b.load_playlists()
    assert merged.playlists["p1"].name == "De A nueva"
    assert {p.id for p in merged.live()} == {"p1", "p2"}

    nombres = sorted(f["name"] for f in fake.files.values()
                     if f["name"].startswith("playlists-"))
    assert nombres == ["playlists-A.json", "playlists-B.json"]


# ------------------------------------------------------------------- put_files
CLAVES_DESCARGA = ("A/A - x.m4a", "A/A - x.jpg", "A/A - x.s.jpg")


def _lote(tmp_path: Path) -> list[tuple[str, Path]]:
    """Una descarga: el audio y sus dos portadas, cada una con su tamano."""
    return [(key, _origen(tmp_path, b"d" * (10 + i)))
            for i, key in enumerate(CLAVES_DESCARGA)]


def test_put_files_guarda_todo_en_orden_y_mueve_los_origenes(storage, tmp_path):
    lote = _lote(tmp_path)

    guardados = storage.put_files(lote)

    assert [s.key for s in guardados] == list(CLAVES_DESCARGA)
    assert [s.size for s in guardados] == [10, 11, 12]
    assert all(not src.exists() for _key, src in lote), "tiene que MOVER"
    assert sorted(f.key for f in storage.list()) == sorted(CLAVES_DESCARGA)


def test_put_files_con_una_clave_invalida_no_sube_nada(storage, tmp_path):
    lote = _lote(tmp_path) + [("../fuera.jpg", _origen(tmp_path, b"x"))]

    with pytest.raises(InvalidKey):
        storage.put_files(lote)
    assert list(storage.list()) == []
    assert all(src.exists() for _key, src in lote)


def test_drive_put_files_escribe_el_indice_una_sola_vez(tmp_path):
    from backend.app.cloud.cache import AudioCache
    from fake_drive import FakeDrive

    fake = FakeDrive()
    storage = _drive_device(fake, "A", lambda: 1000.0)
    storage.cache = AudioCache(tmp_path / "cache", budget_bytes=1 << 20)
    storage.put_file("B/otra.mp3", _origen(tmp_path, b"z"))
    (indice,) = [f for f in fake.files.values() if f["name"] == "index-A.json"]
    antes = indice["version"]

    storage.put_files(_lote(tmp_path))

    assert indice["version"] == antes + 1, "audio + 2 portadas = UNA escritura"
    assert {f["name"] for f in fake.files.values()} >= {
        "A - x.m4a", "A - x.jpg", "A - x.s.jpg"}


def test_drive_las_portadas_no_se_pinean_y_otro_dispositivo_ve_las_tres(tmp_path):
    from backend.app.cloud.cache import AudioCache
    from fake_drive import FakeDrive

    fake = FakeDrive()
    uno = _drive_device(fake, "A", lambda: 1000.0)
    uno.cache = AudioCache(tmp_path / "cache", budget_bytes=1 << 20)
    uno.put_files(_lote(tmp_path))

    # Solo el audio quedo bajado y pineado en la cache de audio.
    pineadas = [k for k, ent in uno.cache._index.items() if ent["pinned"]]
    assert len(pineadas) == 1 and len(uno.cache._index) == 1

    otro = _drive_device(fake, "B", lambda: 1000.0)
    assert sorted(f.key for f in otro.list()) == sorted(CLAVES_DESCARGA)


def test_drive_si_falla_una_portada_se_indexa_lo_que_ya_subio(tmp_path):
    """Las subidas de `put_files` van en paralelo (P-drive-io-6): un fallo en
    UNA clave no frena a las demas, que se intentan y se indexan igual (como
    ya hacen `_read_many` y `_trash_keys`). Se dispara por CLAVE, no por el
    N-esimo llamado: con subidas concurrentes el orden de llegada no esta
    garantizado."""
    from fake_drive import FakeDrive

    fake = FakeDrive()
    storage = _drive_device(fake, "A", lambda: 1000.0)
    real = storage._upload
    falla_portada = CLAVES_DESCARGA[1]

    def a_medias(key, *args, **kwargs):
        if key == falla_portada:
            raise OSError("se cayo la red")
        return real(key, *args, **kwargs)

    storage._upload = a_medias
    with pytest.raises(OSError):
        storage.put_files(_lote(tmp_path))

    assert sorted(f.key for f in storage.list()) == sorted(
        [CLAVES_DESCARGA[0], CLAVES_DESCARGA[2]])
