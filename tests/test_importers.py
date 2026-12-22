"""Lectores de «Traer tu musica de otra app» (T115), con los ejemplos del informe.

Todo OFFLINE y en memoria: los ZIP se arman con `zipfile` sobre BytesIO.
"""
from __future__ import annotations

import io
import json
import plistlib
import zipfile

import pytest

from backend.app import importers as im
from backend.app.importers import ImportFileError

# ------------------------------------------------------- ejemplos (sec. 4)
YOUR_LIBRARY = {
    "tracks": [
        {"artist": "Los Faroles Azules", "album": "Noches de Cobre",
         "track": "Luz de octubre", "uri": "spotify:track:TEST1xxxxxxxxxxxxxxxxx"},
        {"artist": "Marta Quiroga", "album": "Sal y Ceniza",
         "track": "Mar, sal y ceniza (feat. Ñandú Club)",
         "uri": "spotify:track:TEST2xxxxxxxxxxxxxxxxx"},
        {"artist": "The Paper Lanterns", "album": "Paper Skies (Deluxe)",
         "track": "Bailar sin ti - Remastered 2011",
         "uri": "spotify:track:TEST3xxxxxxxxxxxxxxxxx"},
    ],
    "albums": [{"artist": "Marta Quiroga", "album": "Sal y Ceniza",
                "uri": "spotify:album:TESTALB1xxxxxxxxxxxxxx"}],
    "shows": [], "episodes": [], "bannedTracks": [],
    "artists": [{"name": "Los Faroles Azules", "uri": "spotify:artist:A"},
                {"name": "Ñandú Club", "uri": "spotify:artist:B"}],
    "bannedArtists": [], "other": [],
}

PLAYLIST1 = {"playlists": [
    {"name": "Para la carretera", "lastModifiedDate": "2026-10-01",
     "items": [
         {"track": {"trackName": "Luz de octubre",
                    "artistName": "Los Faroles Azules",
                    "albumName": "Noches de Cobre",
                    "trackUri": "spotify:track:TEST1xxxxxxxxxxxxxxxxx"},
          "episode": None, "audiobook": None, "localTrack": None,
          "addedDate": "2026-05-02"},
         {"track": None, "episode": None, "audiobook": None,
          "localTrack": {"uri": "spotify:local:::Grabacion+casera:93",
                         "artistName": "", "albumName": "",
                         "trackName": "Grabacion casera"},
          "addedDate": "2026-05-03"}],
     "description": "Lista de prueba, con una pista local",
     "numberOfFollowers": 0},
    {"name": "Vacía", "lastModifiedDate": "2026-09-15", "items": [],
     "description": None, "numberOfFollowers": 0},
]}

STREAMING_HISTORY = [
    {"endTime": "2026-11-02 20:11", "artistName": "Los Faroles Azules",
     "trackName": "Luz de octubre", "msPlayed": 201000},
]

EXTENDED_HISTORY = [{
    "ts": "2026-11-02T20:11:04Z", "username": "usuario_de_prueba",
    "ms_played": 201000, "ip_addr": "203.0.113.7",
    "master_metadata_track_name": "Luz de octubre",
    "master_metadata_album_artist_name": "Los Faroles Azules",
    "spotify_track_uri": "spotify:track:TEST1xxxxxxxxxxxxxxxxx",
    "incognito_mode": False}]

YT_LIBRARY = (
    "Video ID,Song Title,Album Title,Artist Name 1,Artist Name 2\n"
    "aaaaaaaaaa1,Luz de octubre,Noches de Cobre,Los Faroles Azules,\n"
    'aaaaaaaaaa2,"Mar, sal y ceniza",Sal y Ceniza,Marta Quiroga,Ñandú Club\n'
    "aaaaaaaaaa3,Bailar sin ti,Paper Skies,The Paper Lanterns,\n"
    "aaaaaaaaaa4,Canción sin álbum,,Los Faroles Azules,\n")

YT_PLAYLIST = (
    "Video ID,Playlist Video Creation Timestamp\n"
    "aaaaaaaaaa1,2026-05-02T10:15:30+00:00\n"
    "aaaaaaaaaa2,2026-05-02T10:16:02+00:00\n"
    "bbbbbbbbbb9,2026-05-03T18:40:11+00:00\n")

YT_PLAYLISTS_META = (
    "Playlist ID,Add new videos to top,Playlist Title (Original),"
    "Playlist Title (Original) Language,Playlist Create Timestamp,"
    "Playlist update timestamp,Playlist Video Order,Playlist Visibility\n"
    "PLtest0000000000000000000000000001,False,Para la carretera,es,"
    "2026-05-02T10:15:00+00:00,2026-05-03T18:40:11+00:00,Manual,Private\n")

YT_WATCH_HISTORY = [
    {"header": "YouTube Music", "title": "Watched Luz de octubre",
     "titleUrl": "https://music.youtube.com/watch?v=aaaaaaaaaa1",
     "time": "2026-11-02T20:11:04.000Z", "products": ["YouTube"]}]

APPLE_TRACKS = [
    {"Title": "Luz de octubre", "Artist": "Los Faroles Azules",
     "Album Artist": "Los Faroles Azules", "Album": "Noches de Cobre",
     "Genre": "Pop", "Track Number On Album": 1, "Is Purchased": True},
    {"Title": "Bailar sin ti", "Artist": "The Paper Lanterns",
     "Album Artist": "The Paper Lanterns", "Album": "Paper Skies",
     "Is Purchased": False},
]

APPLE_PLAY_ACTIVITY = (
    "Event Type,Event Start Timestamp,Event End Timestamp,"
    "Play Duration Milliseconds,Song Name,Artist Name\n"
    "PLAY_END,2026-11-02T20:07:43.120Z,2026-11-02T20:11:04.120Z,201000,"
    "Luz de octubre,Los Faroles Azules\n")

APPLE_DAILY = ("Track Description,Play Count\n"
               "Los Faroles Azules - Luz de octubre,3\n")

SOUNDIIZ = (
    "\ufefftitle,artist,album,isrc,platform,trackId,duration,addedDate,addedBy,url\n"
    '"Luz de octubre","Los Faroles Azules","Noches de Cobre",ESTEST2600001,'
    'deezer,1000001,201s,"2026-05-02 10:15",,https://example.invalid/track/1000001\n'
    '"Mar, sal y ceniza (feat. Ñandú Club)","Marta Quiroga, Ñandú Club",'
    '"Sal y Ceniza",ESTEST2600002,deezer,1000002,214s,"2026-05-02 10:16",,'
    "https://example.invalid/track/1000002\n"
    '"Sin ISRC","The Paper Lanterns","Paper Skies",,deezer,1000003,187s,'
    '"2026-05-03 18:40",,https://example.invalid/track/1000003\n')

SOUNDIIZ_ALBUMS = ("title,artist,upc,platform,albumId,nbtracks,releasedDate,addedDate,url\n"
                   "Sal y Ceniza,Marta Quiroga,0000000000001,deezer,1,10,2025,2026,x\n")
SOUNDIIZ_ARTISTS = ("name,platform,artistId,nbFans,url\n"
                    "Los Faroles Azules,deezer,1,100,x\n")

M3U = ("#EXTM3U\n#EXTINF:201,Los Faroles Azules - Luz de octubre\n"
       "C:\\Musica\\luz.mp3\n#EXTINF:-1,Marta Quiroga - Mar, sal y ceniza\n"
       "http://example.invalid/2.mp3\n../otra/The Paper Lanterns - Bailar sin ti.flac\n")


def _zip(files: dict[str, bytes | str], *, extra=None) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for name, data in files.items():
            zf.writestr(name, data.encode("utf-8") if isinstance(data, str) else data)
        if extra:
            extra(zf)
    return buf.getvalue()


def _j(obj) -> bytes:
    return json.dumps(obj, ensure_ascii=False).encode("utf-8")


# ------------------------------------------------------------------ Spotify
def test_spotify_zip_trae_me_gusta_listas_albumes_y_artistas():
    data = _zip({
        "Spotify Account Data/YourLibrary.json": _j(YOUR_LIBRARY),
        "Spotify Account Data/Playlist1.json": _j(PLAYLIST1),
        "Spotify Account Data/StreamingHistory_music_0.json": _j(STREAMING_HISTORY),
        "Spotify Account Data/Read Me First.pdf": b"%PDF",
    })
    got = im.check_service(im.parse_upload("my_spotify_data.zip", data), "spotify")
    assert [t.title for t in got.likes] == [
        "Luz de octubre", "Mar, sal y ceniza (feat. Ñandú Club)",
        "Bailar sin ti - Remastered 2011"]
    assert got.albums == [("Marta Quiroga", "Sal y Ceniza")]
    assert got.artists == ["Los Faroles Azules", "Ñandú Club"]
    names = [p.name for p in got.playlists]
    assert names == ["Para la carretera", "Vacía"]
    assert [t.title for t in got.playlists[0].tracks] == ["Luz de octubre"]
    assert got.playlists[0].description == "Lista de prueba, con una pista local"
    assert got.local == 1
    assert got.history is True


def test_spotify_json_suelto():
    got = im.parse_upload("YourLibrary.json", _j(YOUR_LIBRARY))
    assert len(got.likes) == 3 and got.detected == {"spotify"}


def test_spotify_zip_solo_con_historial_es_incompleto():
    data = _zip({"MyData/Streaming_History_Audio_2025-2026_0.json": _j(EXTENDED_HISTORY)})
    with pytest.raises(ImportFileError) as e:
        im.check_service(im.parse_upload("x.zip", data), "spotify")
    assert e.value.code == "incompleto"


def test_el_historial_nunca_se_importa():
    data = _zip({"a/StreamingHistory_music_0.json": _j(STREAMING_HISTORY),
                 "a/YourLibrary.json": _j({"tracks": [], "artists": []})})
    got = im.parse_upload("x.zip", data)
    assert got.likes == [] and got.history


# ------------------------------------------------------------ YouTube Music
def test_takeout_por_cabeceras_y_no_por_nombre():
    data = _zip({
        "Takeout/YouTube y YouTube Music/música/canciones.csv": YT_LIBRARY,
        "Takeout/YouTube y YouTube Music/listas/Para la carretera-vídeos.csv": YT_PLAYLIST,
        "Takeout/YouTube y YouTube Music/listas/listas.csv": YT_PLAYLISTS_META,
        "Takeout/YouTube y YouTube Music/historial/watch-history.json": _j(YT_WATCH_HISTORY),
    })
    got = im.check_service(im.parse_upload("takeout-1.zip", data), "youtube")
    assert len(got.likes) == 4
    mar = got.likes[1]
    assert (mar.title, mar.artist, mar.album, mar.video_id) == (
        "Mar, sal y ceniza", "Marta Quiroga", "Sal y Ceniza", "aaaaaaaaaa2")
    assert got.likes[3].album == ""
    assert [p.name for p in got.playlists] == ["Para la carretera"]
    assert [t.video_id for t in got.playlists[0].tracks] == [
        "aaaaaaaaaa1", "aaaaaaaaaa2", "bbbbbbbbbb9"]
    assert got.history


def test_takeout_sin_musica_es_incompleto():
    data = _zip({"Takeout/YouTube/history/watch-history.json": _j(YT_WATCH_HISTORY)})
    with pytest.raises(ImportFileError) as e:
        im.check_service(im.parse_upload("takeout.zip", data), "youtube")
    assert e.value.code == "incompleto"


# ------------------------------------------------------------------ Apple
def test_apple_privacy_zip_anidado():
    inner = _zip({
        "Apple_Media_Services/Apple Music Activity/Apple Music Library Tracks.json":
            _j(APPLE_TRACKS),
        "Apple_Media_Services/Apple Music Activity/Apple Music Play Activity.csv":
            APPLE_PLAY_ACTIVITY,
        "Apple_Media_Services/Apple Music Activity/Apple Music - Play History Daily Tracks.csv":
            APPLE_DAILY,
    })
    outer = _zip({"Apple Media Services Information Part 1 of 2/Apple_Media_Services.zip": inner})
    got = im.check_service(im.parse_upload("apple.zip", outer), "apple")
    assert [t.title for t in got.likes] == ["Luz de octubre", "Bailar sin ti"]
    assert got.history


def test_apple_library_xml_con_listas_propias():
    plist = {
        "Major Version": 1,
        "Tracks": {
            "100": {"Track ID": 100, "Name": "Luz de octubre",
                    "Artist": "Los Faroles Azules", "Album": "Noches de Cobre",
                    "Total Time": 201000, "Loved": True},
            "101": {"Track ID": 101, "Name": "Bailar sin ti",
                    "Artist": "The Paper Lanterns", "Total Time": 187000},
            "102": {"Track ID": 102, "Name": "Episodio 1", "Podcast": True},
        },
        "Playlists": [
            {"Name": "Biblioteca", "Master": True,
             "Playlist Items": [{"Track ID": 100}, {"Track ID": 101}]},
            {"Name": "Música", "Distinguished Kind": 4, "Playlist Items": []},
            {"Name": "Inteligente", "Smart Info": b"x", "Playlist Items": []},
            {"Name": "Domingo lento", "Playlist Items": [{"Track ID": 101},
                                                        {"Track ID": 100}]},
        ],
    }
    got = im.check_service(im.parse_upload("Library.xml", plistlib.dumps(plist)), "apple")
    assert [t.title for t in got.likes] == ["Luz de octubre", "Bailar sin ti"]
    assert got.likes[0].duration == 201.0
    assert [p.name for p in got.playlists] == ["Domingo lento"]
    assert [t.title for t in got.playlists[0].tracks] == ["Bailar sin ti", "Luz de octubre"]
    assert got.podcasts == 1


# ----------------------------------------------------------------- Otra app
def test_soundiiz_con_bom_isrc_y_duracion():
    got = im.check_service(im.parse_upload("Mis listas.csv", SOUNDIIZ.encode("utf-8")), "other")
    assert [t.title for t in got.likes] == [
        "Luz de octubre", "Mar, sal y ceniza (feat. Ñandú Club)", "Sin ISRC"]
    assert got.likes[0].isrc == "ESTEST2600001"
    assert got.likes[0].duration == 201.0
    assert got.likes[2].isrc == ""


def test_soundiiz_albumes_y_artistas():
    al = im.parse_upload("albums.csv", SOUNDIIZ_ALBUMS.encode())
    assert al.albums == [("Marta Quiroga", "Sal y Ceniza")] and not al.likes
    ar = im.parse_upload("artists.csv", SOUNDIIZ_ARTISTS.encode())
    assert ar.artists == ["Los Faroles Azules"]


def test_csv_en_otro_idioma_orden_y_separador():
    texto = ("Álbum;Duración;Artista;Título;Lista\n"
             "Noches de Cobre;3:21;Los Faroles Azules;Luz de octubre;Coche\n"
             "Sal y Ceniza;;Marta Quiroga;\"Mar; sal\";Coche\n"
             "Paper Skies;;The Paper Lanterns;Bailar sin ti;\n")
    got = im.parse_upload("export.csv", texto.encode("latin-1"))
    assert [p.name for p in got.playlists] == ["Coche"]
    assert [t.title for t in got.playlists[0].tracks] == ["Luz de octubre", "Mar; sal"]
    assert got.playlists[0].tracks[0].duration == 201.0
    assert [t.title for t in got.likes] == ["Bailar sin ti"]


def test_m3u_con_extinf_y_sin_el():
    got = im.check_service(im.parse_upload("Domingo.m3u8", M3U.encode()), "other")
    lst = got.playlists[0]
    assert lst.name == "Domingo"
    assert [(t.artist, t.title, t.duration) for t in lst.tracks] == [
        ("Los Faroles Azules", "Luz de octubre", 201.0),
        ("Marta Quiroga", "Mar, sal y ceniza", None),
        ("The Paper Lanterns", "Bailar sin ti", None)]


# ----------------------------------------------------------------- errores
def test_archivo_de_otro_servicio():
    with pytest.raises(ImportFileError) as e:
        im.check_service(im.parse_upload("takeout.zip", _zip({"a.csv": YT_LIBRARY})), "spotify")
    assert (e.value.code, e.value.detected) == ("otro", "youtube")
    with pytest.raises(ImportFileError) as e:
        im.check_service(im.parse_upload("x.json", _j(YOUR_LIBRARY)), "other")
    assert (e.value.code, e.value.detected) == ("otro", "spotify")


@pytest.mark.parametrize("data", [b"PK\x03\x04roto", b"{no es json", b"   ", b""])
def test_archivo_danado(data):
    with pytest.raises(ImportFileError) as e:
        im.parse_upload("x.zip" if data.startswith(b"PK") else "x.json", data)
    assert e.value.code in ("danado", "desconocido")


def test_zip_slip_y_rutas_absolutas_se_saltan():
    data = _zip({"../../evil/YourLibrary.json": _j(YOUR_LIBRARY),
                 "/abs/Playlist1.json": _j(PLAYLIST1),
                 "C:/win/Playlist2.json": _j(PLAYLIST1)})
    got = im.parse_upload("x.zip", data)
    assert got.empty()


def test_zip_bomb_se_corta(monkeypatch):
    monkeypatch.setattr(im, "MAX_ENTRY_BYTES", 1024 * 1024)
    data = _zip({"YourLibrary.json": b" " * (3 * 1024 * 1024)})
    with pytest.raises(ImportFileError) as e:
        im.parse_upload("x.zip", data)
    assert e.value.code == "grande"


def test_demasiadas_entradas(monkeypatch):
    monkeypatch.setattr(im, "MAX_ENTRIES", 5)
    data = _zip({f"f{i}.txt": "x" for i in range(10)})
    with pytest.raises(ImportFileError) as e:
        im.parse_upload("x.zip", data)
    assert e.value.code == "grande"


def test_zip_anidado_tiene_profundidad_maxima(monkeypatch):
    monkeypatch.setattr(im, "MAX_DEPTH", 2)
    data = _zip({"YourLibrary.json": _j(YOUR_LIBRARY)})
    for _ in range(3):
        data = _zip({"in.zip": data})
    with pytest.raises(ImportFileError) as e:
        im.parse_upload("x.zip", data)
    assert e.value.code == "grande"


def test_enlace_simbolico_se_salta():
    def add_link(zf):
        info = zipfile.ZipInfo("YourLibrary.json")
        info.external_attr = (0o120777 << 16)
        zf.writestr(info, _j(YOUR_LIBRARY))
    got = im.parse_upload("x.zip", _zip({}, extra=add_link))
    assert got.empty()


def test_lee_desde_una_ruta(tmp_path):
    p = tmp_path / "subida"
    p.write_bytes(_zip({"YourLibrary.json": _j(YOUR_LIBRARY)}))
    assert len(im.parse_upload("my_spotify_data.zip", p).likes) == 3


# ------------------------------------------------------------ normalizar
def test_normalizacion_para_casar_y_deduplicar():
    assert im.clean_title("Bailar sin ti - Remastered 2011") == "Bailar sin ti"
    assert im.clean_title("Mar, sal y ceniza (feat. Ñandú Club)") == "Mar, sal y ceniza"
    assert im.clean_title("Tema [Explicit]") == "Tema"
    assert im.clean_title("Tema (Deluxe Edition)") == "Tema"
    assert im.main_artist("Marta Quiroga, Ñandú Club") == "Marta Quiroga"
    assert im.main_artist("Los Faroles Azules - Topic") == "Los Faroles Azules"
    assert im.norm_artist("Ñandú & Club") == "nandu"
    a = im.Track("Mar, sal y ceniza (feat. Ñandú Club)", "Marta Quiroga")
    b = im.Track("Mar, sal y ceniza", "Marta Quiroga, Ñandú Club")
    assert im.track_key(a) == im.track_key(b)
    assert im.similarity("mar sal y ceniza", "mar sal y ceniza en vivo") < 0.9


def test_el_id_es_estable_y_depende_del_servicio():
    t = im.Track("Luz de octubre", "Los Faroles Azules", "Noches de Cobre")
    h = im.import_song_hash("spotify", t)
    assert h == im.import_song_hash("spotify", im.Track("Luz de Octubre ", "los faroles azules", "Noches de Cobre"))
    assert h != im.import_song_hash("apple", t)
    assert len(h) == 20 and all(c in "0123456789abcdef" for c in h)
    v = im.Track("", "", video_id="aaaaaaaaaa1")
    assert im.import_song_hash("youtube", v) == im.import_song_hash(
        "youtube", im.Track("Luz", "X", video_id="aaaaaaaaaa1"))
