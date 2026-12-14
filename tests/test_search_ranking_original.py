"""Orden de busqueda: la grabacion del artista escrito va primero.

Bug (T93): buscar «rosalia despecha» abria con las versiones de KIDZ BOP,
remezclas y karaoke; la original de ROSALÍA quedaba atras. El orden ahora
sube al artista nombrado en la consulta y baja sus versiones (remezcla,
cover, karaoke, en vivo, infantil/tributo...) por debajo de todas las
originales, se nombre o no al artista.

Todo OFFLINE: listas de Track armadas a mano, sin red ni archivos. El
orden de entrada de `_despecha_tracks` imita lo que devolvia la fuente
(KIDZ BOP primero, la original ultima): es el "antes" de cada caso.
"""
from __future__ import annotations

import pytest

from backend.app.models import Track
from backend.app.sources import InternetArchiveSource


def _track(source_id: str, titulo: str, artista: str) -> Track:
    return Track(source="itunes", source_id=source_id,
                 title=titulo, artist=artista)


def _despecha_tracks() -> list[Track]:
    """El antes: KIDZ BOP, la remezcla y el karaoke delante de la original."""
    return [
        _track("kidz", "DESPECHÁ", "KIDZ BOP Kids"),
        _track("remix", "DESPECHÁ (Remix)", "ROSALÍA"),
        _track("karaoke", "DESPECHÁ (Karaoke)", "Karaoke Reyes"),
        _track("original", "DESPECHÁ", "ROSALÍA"),
    ]


def _ids(tracks: list[Track]) -> list[str]:
    return [t.source_id for t in tracks]


# ------------------------------------------------------------------ _rank
def test_typed_artist_original_ranks_first():
    """«rosalia despecha»: primero la de ROSALÍA, versiones detras.

    La remezcla empata en relevancia con la original (mismo titulo y
    artista, mas el marcador): la baja el marcador de version, no el
    azar del orden de entrada.
    """
    src = InternetArchiveSource()
    out = src._rank("rosalia despecha", _despecha_tracks())
    assert out[0].source_id == "original"
    assert _ids(out) == ["original", "remix", "kidz", "karaoke"]


def test_query_without_artist_still_puts_versions_last():
    """Sin artista escrito, las versiones no pedidas tambien bajan.

    Con una sola palabra las cuatro empatan en relevancia (1.0): la unica
    sin marcador de version (la original) va primero y el resto conserva
    el orden de entrada, estable.
    """
    src = InternetArchiveSource()
    out = src._rank("despecha", _despecha_tracks())
    assert _ids(out) == ["original", "kidz", "remix", "karaoke"]
    assert all(t.extra["relevance"] == 1.0 for t in out)


def test_other_songs_by_the_typed_artist_do_not_jump_ahead():
    """Lo que devuelve iTunes de verdad (2026-12-12) para «rosalia despecha».

    No trae la original de ROSALÍA: trae otras canciones suyas y versiones
    de «Despechá». Las otras canciones de ROSALÍA no deben adelantar a una
    «Despechá» sin marcador, y las versiones («Karaoke Version», «Dance
    Version», «Remix3000», «Instrumental») van al final.
    """
    src = InternetArchiveSource()
    tracks = [
        _track("karaoke", "DESPECHÁ (Karaoke Version Originally Performed by Rosalía)",
               "Backing Business"),
        _track("dance", "Despechá (Rosalia) (Dance Version)", "Manu Sambad"),
        _track("beso", "BESO", "ROSALÍA & Rauw Alejandro"),
        _track("club", "DESPECHÁ (Jersey Club Remix3000)", "nusar3000"),
        _track("piano", "Despechá (Instrumental)", "Piano Dreamers"),
        _track("juerga", "Despechá", "La Juerga Flamenca"),
    ]
    out = src._rank("rosalia despecha", tracks)
    ids = _ids(out)
    assert ids.index("juerga") < ids.index("beso")
    assert set(ids[-4:]) == {"karaoke", "dance", "club", "piano"}
    assert all(t.extra.get("version") for t in out if t.source_id in
               {"karaoke", "dance", "club", "piano"})


def test_query_asking_for_a_remix_does_not_push_remixes_down():
    """«despecha remix» pide la remezcla: sube primera y sin marca."""
    src = InternetArchiveSource()
    out = src._rank("despecha remix", _despecha_tracks())
    assert out[0].source_id == "remix"
    assert _ids(out).index("remix") < _ids(out).index("original")
    assert out[0].extra.get("version") is not True


def test_version_flag_only_on_versions():
    """`extra["version"]` va solo en las versiones, nunca en la original."""
    src = InternetArchiveSource()
    out = src._rank("rosalia despecha", _despecha_tracks())
    marcados = {t.source_id for t in out if t.extra.get("version") is True}
    assert marcados == {"kidz", "remix", "karaoke"}
    original = next(t for t in out if t.source_id == "original")
    assert original.extra.get("version") is not True
    # La relevancia base de siempre sigue presente en todas.
    assert all("relevance" in t.extra for t in out)


@pytest.mark.parametrize("titulo,artista", [
    ("DESPECHÁ (Live)", "ROSALÍA"),
    ("DESPECHÁ (Sped Up)", "ROSALÍA"),
    ("DESPECHÁ (Instrumental)", "ROSALÍA"),
    ("DESPECHÁ (Cover)", "ROSALÍA"),
    ("DESPECHÁ", "ROSALÍA Tribute"),
], ids=["live", "sped-up", "instrumental", "cover", "tribute"])
def test_each_version_marker_ranks_below_the_original(titulo, artista):
    """Cada marcador de la lista baja a su pista bajo la del artista escrito."""
    src = InternetArchiveSource()
    out = src._rank("rosalia despecha", [
        _track("version", titulo, artista),
        _track("original", "DESPECHÁ", "ROSALÍA"),
    ])
    assert _ids(out) == ["original", "version"]
    assert out[-1].extra.get("version") is True
    assert out[0].extra.get("version") is not True


# ------------------------------------------------------------- catalogo
def _raw(track_id, titulo, artista):
    return {
        "wrapperType": "track", "kind": "song",
        "trackId": track_id, "collectionId": 999,
        "trackName": titulo, "artistName": artista,
        "collectionName": "Motomami", "trackTimeMillis": 200_000,
        "artworkUrl100": "http://x/100x100bb.jpg",
        "releaseDate": "2022-03-18T07:00:00Z",
        "collectionExplicitness": "notExplicit",
        "previewUrl": "http://p", "trackViewUrl": "http://t",
    }


async def _enrich_vacio(tracks, query, ysrc, limit=40):
    return {}


def test_karaoke_asked_does_not_penalise_karaoke_version():
    """«bohemian rhapsody karaoke» pide la versión karaoke: va primera.

    El título real trae «(Karaoke Version)»: pedir karaoke no puede dejar
    el castigo de la palabra «version» suelta sobre esa pista.
    """
    src = InternetArchiveSource()
    tracks = [
        _track("queen", "Bohemian Rhapsody", "Queen"),
        _track("karaoke", "Bohemian Rhapsody (Karaoke Version)", "Zoom Karaoke"),
    ]
    out = src._rank("bohemian rhapsody karaoke", tracks)
    assert out[0].source_id == "karaoke"
    assert out[0].extra.get("version") is not True


@pytest.mark.parametrize("titulo,artista", [
    ("DESPECHÁ (Hardstyle)", "HARDSTYLE MAGE"),
    ("DESPECHÁ", "Tabata Songs"),
    ("DESPECHÁ (Versión Cuna)", "Duérmete Niño"),
    ("DESPECHÁ (Lullaby)", "Sweet Little Band"),
], ids=["hardstyle", "tabata", "cuna", "lullaby"])
def test_brief_version_markers_rank_below_the_original(titulo, artista):
    """Los marcadores del brief (hardstyle, tabata, cuna...) bajan solos."""
    src = InternetArchiveSource()
    out = src._rank("rosalia despecha", [
        _track("version", titulo, artista),
        _track("original", "DESPECHÁ", "ROSALÍA"),
    ])
    assert _ids(out) == ["original", "version"]
    assert out[-1].extra.get("version") is True


def test_reversed_query_still_puts_artist_and_title_first():
    """«despecha rosalia» (orden inverso) tambien sube a la original."""
    src = InternetArchiveSource()
    out = src._rank("despecha rosalia", _despecha_tracks())
    assert out[0].source_id == "original"


def test_matched_catalogue_puts_the_original_first(monkeypatch):
    """El camino del catalogo (matched) tambien sube a la original.

    iTunes devuelve KIDZ BOP primero; el payload final de _search_matched
    tiene que abrir con ROSALÍA y marcar las versiones, sobreviviendo al
    sort full-first (aca todo sin video: un solo grupo, orden conservado).
    """
    import asyncio

    import backend.app.main as main

    crudos = [
        _raw(1, "DESPECHÁ", "KIDZ BOP Kids"),
        _raw(2, "DESPECHÁ (Remix)", "ROSALÍA"),
        _raw(3, "DESPECHÁ", "ROSALÍA"),
    ]

    async def _raw_search(self, q, limit=20):
        return list(crudos)

    monkeypatch.setattr(
        "backend.app.sources.ITunesSource._raw_search", _raw_search)
    monkeypatch.setattr(
        "backend.app.matcher.enrich_with_ytdlp", _enrich_vacio)

    data = asyncio.run(main._search_matched("rosalia despecha", 10))
    assert [t["source_id"] for t in data["results"]] == ["3", "2", "1"]
    por_id = {t["source_id"]: t for t in data["results"]}
    assert por_id["3"]["extra"].get("version") is not True
    assert por_id["3"]["extra"]["relevance"] == 1.0
    assert por_id["2"]["extra"].get("version") is True
    assert por_id["1"]["extra"].get("version") is True


# ------------------------------------------------- rescate y repetidos (pieza D)
def _matched(monkeypatch, crudos, *, artistas=None, pool=None, prohibir_artistas=False):
    """Corre `_search_matched` con el catalogo, los artistas y el pool dados."""
    import asyncio

    import backend.app.main as main

    async def _raw_search(self, q, limit=20):
        return list(crudos)

    async def _search_artists(self, q, limit=3):
        if prohibir_artistas:
            raise AssertionError("no debio buscar artistas: ya hay exacta")
        return list(artistas or [])

    async def _artist_songs(self, artist_id, limit=200):
        return list(pool or [])

    monkeypatch.setattr("backend.app.sources.ITunesSource._raw_search", _raw_search)
    monkeypatch.setattr("backend.app.sources.ITunesSource.search_artists", _search_artists)
    monkeypatch.setattr("backend.app.sources.ITunesSource.artist_songs", _artist_songs)
    monkeypatch.setattr("backend.app.matcher.enrich_with_ytdlp", _enrich_vacio)
    return asyncio.run(main._search_matched("rosalia despecha", 30))


def test_matched_rescues_the_original_itunes_search_does_not_return(monkeypatch):
    """G10: la busqueda de iTunes no trae a ROSALÍA ni con limit=200.

    Probado contra la API real (2026-12-14): ni term directo, ni al reves,
    ni con acentos, ni country=es, ni attribute. La original si sale del
    lookup del artista (entity=song): ahi va tercera. El rescate usa esa
    via, sin casos a medida, y la pone primera y una sola vez.
    """
    crudos = [
        _raw(1, "DESPECHÁ (Jersey Club Remix3000)", "nusar3000"),
        _raw(2, "DESPECHÁ (Hardstyle)", "HARDSTYLE MAGE & Efekt"),
        _raw(3, "DESPECHA", "Un Titico & Gatillo"),
        _raw(4, "DESPECHÁ", "Twinkle Twinkle Little Rock Star"),
        _raw(5, "BESO", "ROSALÍA & Rauw Alejandro"),
    ]
    pool = [
        _raw(50, "BESO", "ROSALÍA & Rauw Alejandro"),
        _raw(51, "LA FAMA", "ROSALÍA & The Weeknd"),
        _raw(52, "DESPECHÁ", "ROSALÍA"),           # el single, posicion 3 real
        _raw(53, "DESPECHÁ", "ROSALÍA"),           # la misma en Motomami+
        _raw(54, "DESPECHÁ RMX", "ROSALÍA & Cardi B"),
    ]
    data = _matched(monkeypatch, crudos,
                    artistas=[{"artistId": 313845115, "artistName": "ROSALÍA"}],
                    pool=pool)
    filas = [(t["title"], t["artist"]) for t in data["results"]]
    assert filas[0] == ("DESPECHÁ", "ROSALÍA")
    assert filas[0][0] == data["results"][0]["title"]
    assert data["results"][0]["source_id"] == "52"
    # La misma cancion en single y en album: una sola fila.
    assert filas.count(("DESPECHÁ", "ROSALÍA")) == 1


def test_rescue_skips_artist_songs_when_artist_covers_the_whole_query(monkeypatch):
    """Buscar solo un artista no paga su lookup de 200 canciones.

    Sin palabras de título, `exact_artist_title` jamás puede dar cierto
    (el resto queda vacío): si las palabras distintivas del artista ya
    cubren toda la consulta, el rescate sale antes de pedir canciones.
    Con «despecha rosalia» el artista no cubre la consulta y el rescate
    sigue funcionando como siempre.
    """
    import asyncio

    from backend.app.sources import ITunesSource

    llamadas: list = []

    async def correr(consulta, nombre_artista, pool):
        fuente = ITunesSource()
        llamadas.clear()

        async def _artistas(q, limit=3):
            return [{"artistId": 7, "artistName": nombre_artista}]

        async def _canciones(artist_id, limit=200):
            llamadas.append(artist_id)
            return list(pool)

        fuente.search_artists = _artistas
        fuente.artist_songs = _canciones
        return await fuente.exact_rescue_raws(consulta, [])

    for consulta, artista in (("linkin park", "Linkin Park"),
                              ("pink floyd", "Pink Floyd"),
                              ("taylor swift", "Taylor Swift")):
        assert asyncio.run(correr(consulta, artista, [])) == []
        assert llamadas == [], consulta
    rescatados = asyncio.run(correr(
        "despecha rosalia", "ROSALÍA",
        [_raw(52, "DESPECHÁ", "ROSALÍA")]))
    assert [r["trackId"] for r in rescatados] == [52]
    assert llamadas == [7]


def test_no_rescue_search_when_an_exact_match_is_already_there(monkeypatch):
    """Si la primera pagina ya trae artista+titulo exactos, no se gasta
    ni una llamada mas en el rescate."""
    crudos = [
        _raw(1, "DESPECHÁ (Hardstyle)", "HARDSTYLE MAGE & Efekt"),
        _raw(3, "DESPECHÁ", "ROSALÍA"),
    ]
    data = _matched(monkeypatch, crudos, prohibir_artistas=True)
    assert data["results"][0]["source_id"] == "3"


def test_a_slow_rescue_does_not_hold_the_search(monkeypatch):
    import asyncio

    import backend.app.main as main

    async def _lento(self, q, raws):
        await asyncio.sleep(60)

    monkeypatch.setattr(main, "RESCUE_TIMEOUT_S", 0.01)
    monkeypatch.setattr("backend.app.sources.ITunesSource.exact_rescue_raws", _lento)
    data = _matched(monkeypatch, [_raw(1, "DESPECHÁ (Hardstyle)", "HARDSTYLE MAGE & Efekt")])
    assert [t["source_id"] for t in data["results"]] == ["1"]


def test_matched_dedupes_repeated_songs_but_keeps_versions(monkeypatch):
    """M2-9: la misma cancion exacta tres veces seguidas en iTunes.

    «jorge drexler miedo» traia tres filas identicas de Pablo Alborán
    (distinto trackId, misma duracion). Una sola fila por cancion; el
    directo, el de estudio y el remix NO se juntan.
    """
    import asyncio

    import backend.app.main as main

    directo = "Cuando te alejas (feat. Jorge Drexler) [En directo]"
    crudos = [
        _raw(1, directo, "Pablo Alborán"),
        _raw(2, "Ley de Gravedad (feat. Jorge Drexler)", "Ojos de Brujo"),
        _raw(3, directo, "Pablo Alborán"),
        _raw(4, "Cuando te alejas (feat. Jorge Drexler)", "Pablo Alborán"),
        _raw(5, directo, "Pablo Alborán"),
        _raw(6, "Ley de Gravedad (feat. Jorge Drexler)", "Ojos de Brujo"),
        _raw(7, directo.replace("[En directo]", "(Remix)"), "Pablo Alborán"),
    ]
    for r in crudos:
        r["trackTimeMillis"] = 199_000

    async def _raw_search(self, q, limit=20):
        return list(crudos)

    async def _sin_artistas(self, q, limit=3):
        return []

    async def _sin_canciones(self, artist_id, limit=200):
        return []

    monkeypatch.setattr("backend.app.sources.ITunesSource._raw_search", _raw_search)
    monkeypatch.setattr("backend.app.sources.ITunesSource.search_artists",
                        _sin_artistas)
    monkeypatch.setattr("backend.app.sources.ITunesSource.artist_songs",
                        _sin_canciones)
    monkeypatch.setattr("backend.app.matcher.enrich_with_ytdlp", _enrich_vacio)
    data = asyncio.run(main._search_matched("jorge drexler miedo", 30))
    filas = [(t["title"], t["artist"]) for t in data["results"]]
    assert filas.count((directo, "Pablo Alborán")) == 1
    assert filas.count(("Ley de Gravedad (feat. Jorge Drexler)", "Ojos de Brujo")) == 1
    assert ("Cuando te alejas (feat. Jorge Drexler)", "Pablo Alborán") in filas
    assert (directo.replace("[En directo]", "(Remix)"), "Pablo Alborán") in filas


# ------------------------------------------------------------- dedupe unitario
def test_dedupe_tracks_merges_remaster_but_not_live_or_far_durations():
    from backend.app.sources import dedupe_tracks

    def t(i, titulo, dur):
        return Track(source="itunes", source_id=i, title=titulo,
                     artist="The Beatles", duration_s=dur)

    out = dedupe_tracks([
        t("a", "Yesterday", 125),
        t("b", "Yesterday (Remastered 2009)", 125),   # misma grabacion
        t("c", "Yesterday (Live)", 130),               # otro directo: queda
        t("d", "Yesterday", 200),                      # otra duracion: queda
    ])
    assert [x.source_id for x in out] == ["a", "c", "d"]


def test_dedupe_no_esconde_versiones_con_marca_aunque_digan_remastered():
    """Una marca de versión dentro del grupo manda sobre la palabra de edición.

    «Song (Instrumental Remastered)» no es la misma grabación que «Song»
    aunque dure lo mismo: la firma conserva el grupo. La edición pura
    («Remastered 2009», «Deluxe Anniversary») sí se recorta, en paréntesis
    y en corchetes; tras un guion la versión tampoco se junta con la base.
    """
    from backend.app.sources import dedupe_tracks, song_signature

    base = song_signature("Yesterday", "The Beatles")[0]
    versiones = [
        "Yesterday (Instrumental Remastered)",
        "Yesterday (Live / Remastered)",
        "Yesterday (Special Remix)",
        "Yesterday (Anniversary Acoustic)",
        "Yesterday [Instrumental Remastered]",
        "Yesterday [Live / Remastered]",
        "Yesterday [Special Remix]",
        "Yesterday [Anniversary Acoustic]",
        "Yesterday - Instrumental Remastered",
    ]
    for titulo in versiones:
        assert song_signature(titulo, "The Beatles")[0] != base, titulo
        firma_titulo = titulo
        tracks = [
            Track(source="itunes", source_id="a", title="Yesterday",
                  artist="The Beatles", duration_s=125),
            Track(source="itunes", source_id="b", title=firma_titulo,
                  artist="The Beatles", duration_s=125),
        ]
        assert [t.source_id for t in dedupe_tracks(tracks)] == ["a", "b"], titulo
    # Sin marca de versión, la edición sí es la misma canción.
    for titulo in ("Yesterday (Remastered 2009)",
                   "Yesterday [Deluxe Anniversary Edition]"):
        assert song_signature(titulo, "The Beatles")[0] == base, titulo


def test_dedupe_tracks_keeps_different_sources_by_default():
    from backend.app.sources import dedupe_tracks

    a = Track(source="archive", source_id="1", title="Tema", artist="Artista",
              duration_s=100)
    b = Track(source="youtube", source_id="2", title="Tema", artist="Artista",
              duration_s=100)
    assert len(dedupe_tracks([a, b])) == 2
    assert len(dedupe_tracks([a, b], same_source_only=False)) == 1


@pytest.mark.parametrize("cola, misma", [
    ("(2015 Remastered Version)", True), ("(Deluxe Version)", True),
    ("[Remastered Version]", True), ("(Remastered Piano Version)", False),
    ("(Live Version / Remastered)", False), ("(Acoustic Version) [Remastered]", False),
])
def test_signature_version_word_next_to_an_edition(cola, misma):
    from backend.app.sources import song_signature
    base = song_signature("Take On Me", "a-ha")
    assert (song_signature(f"Take On Me {cola}", "a-ha") == base) is misma
