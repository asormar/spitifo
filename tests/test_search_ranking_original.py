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
