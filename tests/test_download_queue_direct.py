"""La cola junta solo la misma pista directa (T107, hallazgos 7 y 8)."""
from __future__ import annotations

import pytest

from backend.app import downloads
from backend.app.models import Track


@pytest.fixture
def cola(monkeypatch):
    downloads.reset_for_tests()
    monkeypatch.setattr(downloads, "_save", lambda: None)
    monkeypatch.setattr(downloads, "_schedule", lambda _id: None)
    yield
    downloads.reset_for_tests()


def _ids(*tracks: Track) -> list[str]:
    specs = [{"source": t.source, "track": t.to_dict(), "fmt": "original",
              "media": "audio", "key_base": "Artista/Artista - Tema"}
             for t in tracks]
    return [it["id"] for it in downloads.enqueue(specs)]


def _directa(source="jamendo", source_id="", url="", **extra) -> Track:
    return Track(source=source, source_id=source_id, title="Tema",
                 artist="Artista", audio_url=url or None, extra=extra)


def test_una_directa_sin_source_id_pedida_dos_veces_es_una(cola):
    pista = _directa(url="https://example.org/a.ogg")
    a, b = _ids(pista, pista)
    assert a == b


def test_sin_source_id_dos_url_distintas_no_se_juntan(cola):
    a, b = _ids(_directa(url="https://example.org/?trackid=1"),
                _directa(url="https://example.org/?trackid=2"))
    assert a != b


@pytest.mark.parametrize("uno,otro", [
    ({"filename": "01.mp3"}, {"filename": "02.mp3"}),
    ({"filename": "disc1/01.mp3"}, {"filename": "disc2/01.mp3"}),
])
def test_dos_pistas_del_mismo_item_de_archive_se_bajan_las_dos(
        cola, uno, otro):
    a, b = _ids(_directa("archive", "concierto", **uno),
                _directa("archive", "concierto", **otro))
    assert a != b


@pytest.mark.parametrize("archivo", ["01.mp3", "disc1/01.mp3"])
def test_la_misma_pista_de_archive_desde_buscar_y_guardada_es_una(
        cola, archivo):
    url = f"https://archive.org/download/concierto/{archivo}"
    a, b = _ids(_directa("archive", "concierto", url=url),
                _directa("archive", "concierto", filename=archivo))
    assert a == b
