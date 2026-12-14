"""X29: la cola del servidor puede bajar pistas de Internet Archive.

Antes la cola solo sabia bajar por yt-dlp; las ia: iban por la ruta directa
y quedaban fuera del grupo. El worker ahora resuelve y descarga las archive.
"""
from __future__ import annotations

import asyncio
import threading


def test_download_archive_resuelve_y_descarga(monkeypatch):
    """Una pista archive en cola se resuelve y baja por download_track."""
    from backend.app import downloads

    calls = {}

    async def fake_resolve(self, track, query=None):
        track.audio_url = "https://archive.org/download/item/file.mp3"
        track.extra["match"] = "ok"
        track.extra["real_title"] = track.title
        return track

    async def fake_download(track, fmt="original", on_destination=None, **kw):
        calls["track"] = track
        calls["fmt"] = fmt
        if on_destination:
            on_destination("local")
        return {"key": "A/file.mp3", "filename": "file.mp3", "size_mb": 1.0, "format": "MP3"}

    monkeypatch.setattr("backend.app.sources.InternetArchiveSource.resolve", fake_resolve)
    monkeypatch.setattr("backend.app.downloader.download_track", fake_download)

    item = {
        "source": "archive",
        "track": {"source": "archive", "source_id": "item/file.mp3", "title": "Tres",
                  "artist": "Banda", "extra": {"needs_resolve": True}},
        "fmt": "original",
        "query": "Tres Banda",
    }
    result, destino = asyncio.run(downloads._download_archive(item, threading.Event()))
    assert result["key"] == "A/file.mp3"
    assert result["match"] == "ok"
    assert calls["track"].audio_url == "https://archive.org/download/item/file.mp3"
    assert destino == ["local"]


def test_download_archive_respeta_cancelacion(monkeypatch):
    """Si ya se cancelo, no resuelve ni descarga."""
    from backend.app import downloads

    async def fake_resolve(self, track, query=None):
        raise AssertionError("no debe resolver")

    monkeypatch.setattr("backend.app.sources.InternetArchiveSource.resolve", fake_resolve)

    item = {
        "source": "archive",
        "track": {"source": "archive", "source_id": "item/file.mp3", "title": "Tres",
                  "artist": "Banda", "extra": {"needs_resolve": True}},
        "fmt": "original",
        "query": "Tres Banda",
    }
    cancel = threading.Event()
    cancel.set()
    try:
        asyncio.run(downloads._download_archive(item, cancel))
        assert False, "debe cancelar"
    except (asyncio.CancelledError, Exception) as e:
        assert isinstance(e, asyncio.CancelledError)
