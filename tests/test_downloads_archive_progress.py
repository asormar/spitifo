"""M12 (pieza D): descargas directas con progreso y cancelacion de verdad.

Antes la cola solo sabia dar progreso de yt-dlp: una pista de Internet
Archive bajaba por `download_track` sin avisar bytes ni mirar la senal de
cancelar, asi que el item podia quedarse en «Descargando…» y, si el usuario
cancelaba, la descarga seguia hasta el final y el item renacia como done.

Todo OFFLINE: el transporte es un MockTransport, la resolucion y la bajada
de la cola son dobles controlados por eventos.
"""
from __future__ import annotations

import asyncio
import hashlib
import os
import threading
import time

import httpx
import pytest

from backend.app.models import Track


# ------------------------------------------------------------ _download_to
class _Respuesta:
    """Respuesta falsa: entrega los trozos tal cual, con gancho tras cada uno.

    No se usa MockTransport porque `aiter_bytes(65536)` acumula hasta
    llenar 64 KiB antes de entregar nada: con trozos menores el orden
    cancelar-escribir no se podria probar.
    """

    def __init__(self, chunks, total=None, al_soltar=None):
        self.headers = {"content-length": str(total)} if total else {}
        self._chunks = chunks
        self._al_soltar = al_soltar

    def raise_for_status(self):
        pass

    async def aiter_bytes(self, n):
        for i, c in enumerate(self._chunks):
            yield c
            if self._al_soltar is not None:
                self._al_soltar(i)


class _Ctx:
    def __init__(self, resp):
        self._resp = resp

    async def __aenter__(self):
        return self._resp

    async def __aexit__(self, *a):
        return False


class _ClienteFalso:
    def __init__(self, resp):
        self._resp = resp

    async def __aenter__(self):
        return self

    async def __aexit__(self, *a):
        return False

    def stream(self, method, url):
        return _Ctx(self._resp)


def _cliente(monkeypatch, respuesta) -> None:
    monkeypatch.setattr(httpx, "AsyncClient",
                        lambda *a, **kw: _ClienteFalso(respuesta))


def test_download_to_reports_progress_with_known_total(tmp_path, monkeypatch):
    from backend.app import downloader as dl

    trozos = [b"a" * 64, b"b" * 64]
    respuesta = _Respuesta(trozos, total=128)
    _cliente(monkeypatch, respuesta)
    vistos: list[tuple[int, int | None]] = []

    async def correr():
        await dl._download_to("https://archive.org/download/x/f.mp3",
                              tmp_path / "f.mp3",
                              on_progress=lambda g, t: vistos.append((g, t)))
    asyncio.run(correr())
    assert (tmp_path / "f.mp3").read_bytes() == b"a" * 64 + b"b" * 64
    assert vistos[-1] == (128, 128)
    assert all(t == 128 for _, t in vistos)


def test_download_to_unknown_total_never_invents_a_total(tmp_path, monkeypatch):
    from backend.app import downloader as dl

    respuesta = _Respuesta([b"a" * 10, b"b" * 10])
    _cliente(monkeypatch, respuesta)
    vistos: list[tuple[int, int | None]] = []

    async def correr():
        await dl._download_to("https://archive.org/download/x/f.mp3",
                              tmp_path / "f.mp3",
                              on_progress=lambda g, t: vistos.append((g, t)))
    asyncio.run(correr())
    assert vistos == [(10, None), (20, None)]


def test_download_to_cancel_cuts_the_stream_and_keeps_only_what_arrived(
        tmp_path, monkeypatch):
    from backend.app import downloader as dl

    cancel = threading.Event()

    def al_soltar(i):
        if i == 1:  # llegaron dos trozos: el usuario cancela
            cancel.set()

    respuesta = _Respuesta([b"a" * 64, b"b" * 64, b"c" * 64], total=192,
                           al_soltar=al_soltar)
    _cliente(monkeypatch, respuesta)
    vistos: list[tuple[int, int | None]] = []

    async def correr():
        await dl._download_to("https://archive.org/download/x/f.mp3",
                              tmp_path / "f.mp3", cancel=cancel,
                              on_progress=lambda g, t: vistos.append((g, t)))
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(correr())
    assert (tmp_path / "f.mp3").read_bytes() == b"a" * 64 + b"b" * 64
    assert vistos[-1] == (128, 192)


# --------------------------------------------------------- download_track
def test_download_track_cancelled_never_publishes_nor_leaves_temp(
        tmp_path, monkeypatch, storage_temporal):
    """Cancelada a media bajada: ni archivo en la biblioteca ni resto en temp."""
    from backend.app import downloader as dl

    lib, temp = tmp_path / "lib", tmp_path / "temp"
    temp.mkdir()
    monkeypatch.setattr(dl, "TEMP_DIR", temp)
    storage_temporal(lib)
    cancel = threading.Event()
    cancel.set()

    async def falso(url, dest, progress=None, cancel=None, on_progress=None):
        dest.write_bytes(b"a medias")
        if cancel is not None and cancel.is_set():
            raise asyncio.CancelledError()
        return dest

    monkeypatch.setattr(dl, "_download_to", falso)
    pista = Track(source="archive", source_id="1", title="Tema", artist="Artista",
                  audio_url="https://archive.org/download/x/f.mp3")
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(dl.download_track(pista, "original", cancel=cancel))
    assert list(temp.iterdir()) == []
    assert not (lib / "Artista").exists()


def _preparar_directa(tmp_path, monkeypatch, storage_temporal, contenidos):
    from backend.app import downloader as dl

    lib, temp = tmp_path / "lib", tmp_path / "temp"
    temp.mkdir()
    monkeypatch.setattr(dl, "TEMP_DIR", temp)
    storage = storage_temporal(lib)

    async def falso(url, dest, cancel=None, on_progress=None):
        dest.write_bytes(contenidos[url])
        return dest

    monkeypatch.setattr(dl, "_download_to", falso)
    return dl, storage, lib


def _pista_directa(source_id="1", url="https://example.org/tono.ogg"):
    return Track(source="archive", source_id=source_id, title="Tema",
                 artist="Artista", audio_url=url)


def test_download_track_cancelled_during_save_leaves_no_file(
        tmp_path, monkeypatch, storage_temporal):
    """Cancelar mientras se guarda: se corta la publicación y no queda nada.

    Antes `on_bytes` era un no-op: el archivo se publicaba igual y la
    comprobación posterior dejaba el item «cancelled» con la canción en
    la biblioteca.
    """
    dl, storage, lib = _preparar_directa(
        tmp_path, monkeypatch, storage_temporal,
        {"https://example.org/tono.ogg": b"OggS" + b"a" * 60})
    cancel = threading.Event()
    real_put = storage.put_file

    def put_file(key, src):
        cancel.set()  # el usuario cancela mientras se está guardando
        return real_put(key, src)

    monkeypatch.setattr(storage, "put_file", put_file)
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(dl.download_track(_pista_directa(), "original",
                                      cancel=cancel))
    assert list(storage.list()) == []
    assert list(lib.rglob("*.ogg")) == []


def test_download_track_cancel_before_save_keeps_the_existing_file(
        tmp_path, monkeypatch, storage_temporal):
    """Lo que ya estaba antes de esta descarga nunca se borra al cancelar."""
    dl, storage, lib = _preparar_directa(
        tmp_path, monkeypatch, storage_temporal,
        {"https://example.org/tono.ogg": b"OggS" + b"n" * 60})
    previo = lib / "Artista" / "Artista - Tema.ogg"
    previo.parent.mkdir(parents=True)
    previo.write_bytes(b"viejo")
    cancel = threading.Event()

    async def falso(url, dest, cancel=None, on_progress=None):
        dest.write_bytes(b"OggS" + b"n" * 60)
        cancel.set()
        return dest

    monkeypatch.setattr(dl, "_download_to", falso)
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(dl.download_track(_pista_directa(), "original",
                                      cancel=cancel))
    assert previo.read_bytes() == b"viejo"


def test_download_track_cancel_after_overwriting_counts_as_published(
        tmp_path, monkeypatch, storage_temporal):
    """Si al cancelar el archivo nuevo ya había pisado al anterior, ya está
    publicado: la descarga termina bien (y enlaza quien la encola), no
    «cancelled» con la canción en la biblioteca ni borrando lo que quedó.
    """
    dl, storage, lib = _preparar_directa(
        tmp_path, monkeypatch, storage_temporal,
        {"https://example.org/tono.ogg": b"OggS" + b"n" * 60})
    previo = lib / "Artista" / "Artista - Tema.ogg"
    previo.parent.mkdir(parents=True)
    previo.write_bytes(b"v" * 64)  # la misma pista, otro contenido
    # Mismo tamaño: solo la fecha los distingue, y dos escrituras seguidas
    # pueden caer en el mismo instante del reloj.
    os.utime(previo, (1_700_000_000, 1_700_000_000))
    cancel = threading.Event()
    real_put = storage.put_file

    def put_file(key, src):
        cancel.set()
        return real_put(key, src)

    monkeypatch.setattr(storage, "put_file", put_file)
    res = asyncio.run(dl.download_track(_pista_directa(), "original",
                                        cancel=cancel))
    assert res["key"] == "Artista/Artista - Tema.ogg"
    assert previo.read_bytes() == b"OggS" + b"n" * 60


# --------------------------------------------------------------------- cola
def _spec_archive(titulo: str = "Tres") -> dict:
    t = Track(source="archive", source_id=f"item-{titulo}", title=titulo,
              artist="Banda", extra={"needs_resolve": True})
    return {"source": "archive", "track": t.to_dict(), "fmt": "original",
            "media": "audio", "query": f"{titulo} Banda",
            "key_base": f"Banda/Banda - {titulo}", "ident": {}}


def _dobles(monkeypatch, fake_download) -> None:
    from backend.app import downloader as dl
    from backend.app.sources import InternetArchiveSource

    async def fake_resolve(self, track, query=None):
        track.audio_url = f"https://archive.org/download/{track.source_id}/f.mp3"
        track.extra["match"] = "ok"
        track.extra["real_title"] = track.title
        return track

    monkeypatch.setattr(InternetArchiveSource, "resolve", fake_resolve)
    monkeypatch.setattr(dl, "download_track", fake_download)


def test_queue_archive_item_publishes_progress_like_ytdlp(monkeypatch):
    from backend.app import downloads

    async def fake_download(track, fmt="original", on_destination=None,
                            on_progress=None, cancel=None, on_phase=None):
        assert on_progress is not None and cancel is not None
        on_progress(40, 100)
        on_progress(100, 100)
        if on_destination:
            on_destination("local")
        return {"key": "Banda/Banda - Tres.mp3", "filename": "Banda - Tres.mp3",
                "bytes": 100, "size_mb": 0.01, "format": "MP3"}

    _dobles(monkeypatch, fake_download)
    monkeypatch.setattr(downloads, "_save", lambda: None)

    async def correr():
        (item,) = downloads.enqueue([_spec_archive()])
        assert await downloads.wait_item(item["id"], timeout=5)
        return downloads.get_item(item["id"])

    it = asyncio.run(correr())
    assert it["status"] == "done"
    assert it["progress"] == 100.0
    assert it["downloaded_bytes"] == 100
    assert it["total_bytes"] == 100
    # Los campos de resultado van tambien en la raiz del item, como en yt-dlp.
    assert it["key"] == "Banda/Banda - Tres.mp3"
    assert it["filename"] == "Banda - Tres.mp3"
    vista = downloads.job_view(it)
    assert vista["total_bytes"] == 100 and vista["downloaded_bytes"] == 100


def test_queue_archive_unknown_total_stays_unknown_midway(monkeypatch):
    from backend.app import downloads

    en_curso = asyncio.Event()
    seguir = asyncio.Event()

    async def fake_download(track, fmt="original", on_destination=None,
                            on_progress=None, cancel=None, on_phase=None):
        on_progress(80, None)
        en_curso.set()
        await seguir.wait()
        return {"key": "Banda/Banda - Tres.mp3", "filename": "Banda - Tres.mp3",
                "bytes": 100, "size_mb": 0.01, "format": "MP3"}

    _dobles(monkeypatch, fake_download)
    monkeypatch.setattr(downloads, "_save", lambda: None)

    async def correr():
        (item,) = downloads.enqueue([_spec_archive()])
        await asyncio.wait_for(en_curso.wait(), 5)
        medio = downloads.get_item(item["id"])
        seguir.set()
        assert await downloads.wait_item(item["id"], timeout=5)
        return medio, downloads.get_item(item["id"])

    medio, final = asyncio.run(correr())
    assert medio["status"] == "downloading"
    assert medio["phase"] == "downloading"
    assert medio["progress"] is None          # desconocido, nunca inventado
    assert medio["total_bytes"] is None
    assert medio["downloaded_bytes"] == 80
    assert final["status"] == "done" and final["progress"] == 100.0


def test_queue_cancel_mid_download_cuts_it_and_second_cancel_conflicts(
        monkeypatch):
    from backend.app import downloads

    async def fake_download(track, fmt="original", on_destination=None,
                            on_progress=None, cancel=None, on_phase=None):
        n = 0
        while not cancel.is_set():
            n += 10
            on_progress(n, None)
            await asyncio.sleep(0.01)
        raise asyncio.CancelledError()

    _dobles(monkeypatch, fake_download)
    monkeypatch.setattr(downloads, "_save", lambda: None)

    async def correr():
        (item,) = downloads.enqueue([_spec_archive()])
        for _ in range(200):
            it = downloads.get_item(item["id"])
            if it and it["status"] == "downloading" and it.get("downloaded_bytes"):
                break
            await asyncio.sleep(0.01)
        salida = downloads.cancel(item["id"])
        assert await downloads.wait_item(item["id"], timeout=5)
        return salida, downloads.get_item(item["id"])

    salida, it = asyncio.run(correr())
    assert salida["status"] == "cancelled"
    assert it["status"] == "cancelled"
    assert it["result"] is None
    with pytest.raises(downloads.AlreadyFinished):
        downloads.cancel(it["id"])


def test_download_track_publishes_converting_and_uploading_phases(
        tmp_path, monkeypatch, storage_temporal):
    """Una directa con conversión y subida no se queda en «downloading» 100%.

    Publica las mismas fases que yt-dlp (`converting` al convertir,
    `uploading` con su porcentaje al guardar), sin textos nuevos.
    """
    dl, storage, lib = _preparar_directa(
        tmp_path, monkeypatch, storage_temporal,
        {"https://example.org/tono.flac": b"fLaC" + b"\x00" * 60})
    monkeypatch.setattr(dl, "_ffmpeg_ok", lambda: True)

    def convertir(src, dst):
        dst.write_bytes(b"ID3\x03\x00\x00\x00" + b"\x00" * 60)
        return dst

    monkeypatch.setattr(dl, "_ffmpeg_convert", convertir)
    fases: list[tuple] = []
    pista = _pista_directa(url="https://example.org/tono.flac")
    res = asyncio.run(dl.download_track(
        pista, "mp3", on_phase=lambda f, p=None: fases.append((f, p))))
    assert res["key"].endswith(".mp3")
    assert (lib / res["key"]).exists()
    assert fases[0] == ("converting", 100.0)
    subidas = [p for f, p in fases if f == "uploading"]
    assert subidas and subidas[0] == 0.0 and subidas[-1] == 100.0


def test_queue_direct_item_publishes_processing_phases(
        monkeypatch, tmp_path, storage_temporal):
    """El item en cola pasa por processing/converting y processing/uploading."""
    from backend.app import downloads
    from backend.app import downloader as dl
    from backend.app.sources import InternetArchiveSource

    _preparar_directa(
        tmp_path, monkeypatch, storage_temporal,
        {"https://archive.org/download/item-Tres/f.flac": b"fLaC" + b"\x00" * 60})

    async def fake_resolve(self, track, query=None):
        track.audio_url = "https://archive.org/download/item-Tres/f.flac"
        track.extra["match"] = "ok"
        track.extra["real_title"] = track.title
        return track

    monkeypatch.setattr(InternetArchiveSource, "resolve", fake_resolve)
    monkeypatch.setattr(dl, "_ffmpeg_ok", lambda: True)
    monkeypatch.setattr(
        dl, "_ffmpeg_convert",
        lambda src, dst: dst.write_bytes(b"ID3\x03\x00\x00\x00" + b"\x00" * 60)
        or dst)
    publicados: list[tuple] = []
    real_update = downloads._update

    def espia(item_id, *args, **kw):
        if kw.get("phase"):
            publicados.append((kw.get("status"), kw.get("phase")))
        return real_update(item_id, *args, **kw)

    monkeypatch.setattr(downloads, "_update", espia)
    monkeypatch.setattr(downloads, "_save", lambda: None)
    spec = _spec_archive()
    spec["fmt"] = "mp3"

    async def correr():
        (item,) = downloads.enqueue([spec])
        assert await downloads.wait_item(item["id"], timeout=5)
        return downloads.get_item(item["id"])

    it = asyncio.run(correr())
    assert it["status"] == "done"
    assert ("processing", "converting") in publicados, publicados
    assert ("processing", "uploading") in publicados, publicados
    assert publicados.index(("processing", "converting")) < publicados.index(
        ("processing", "uploading"))


def test_queue_cancel_after_publish_finishes_done_and_links(monkeypatch):
    """Cancelar justo al terminar, con el archivo ya publicado: done y enlace.

    Hasta el hallazgo 2 esto cerraba «cancelled» con la canción ya en la
    biblioteca y sin enlazar: la descarga había publicado y el chequeo de
    cancelación posterior lo tiraba todo por la borda.
    """
    import backend.app.main as main_mod
    from backend.app import downloads

    enlazados: list[str] = []

    def link(track, key, storage=None):
        enlazados.append(key)
        return True

    monkeypatch.setattr(main_mod, "link_saved_download", link)

    async def fake_download(track, fmt="original", on_destination=None,
                            on_progress=None, cancel=None, on_phase=None):
        for iid, it in list(downloads._QUEUE.items()):
            if (it.get("track") or {}).get("title") == "Tres":
                downloads._CANCELS[iid].set()
        return {"key": "Banda/Banda - Tres.mp3", "filename": "Banda - Tres.mp3",
                "bytes": 100, "size_mb": 0.01, "format": "MP3"}

    _dobles(monkeypatch, fake_download)
    monkeypatch.setattr(downloads, "_save", lambda: None)

    async def correr():
        (item,) = downloads.enqueue([_spec_archive()])
        await downloads.wait_item(item["id"], timeout=5)
        return downloads.get_item(item["id"])

    it = asyncio.run(correr())
    assert it["status"] == "done"
    assert it["result"] is not None
    assert enlazados == ["Banda/Banda - Tres.mp3"]


def test_queue_cancel_during_save_local_leaves_no_file(
        monkeypatch, tmp_path, storage_temporal):
    """Cola + almacenamiento local: cancelar al guardar no deja el archivo.

    Es el escenario reproducido del hallazgo 2: estado «cancelled» y el
    .mp3 en la biblioteca, sin enlace ni refresco.
    """
    from backend.app import downloads
    from backend.app import downloader as dl
    from backend.app.sources import InternetArchiveSource

    dl_mod, storage, lib = _preparar_directa(
        tmp_path, monkeypatch, storage_temporal,
        {"https://archive.org/download/item-Tres/f.ogg": b"OggS" + b"a" * 60})
    assert dl_mod is dl

    async def fake_resolve(self, track, query=None):
        track.audio_url = "https://archive.org/download/item-Tres/f.ogg"
        track.extra["match"] = "ok"
        track.extra["real_title"] = track.title
        return track

    monkeypatch.setattr(InternetArchiveSource, "resolve", fake_resolve)
    monkeypatch.setattr(downloads, "_save", lambda: None)
    real_put = storage.put_file

    def put_file(key, src):
        for ev in list(downloads._CANCELS.values()):
            ev.set()
        return real_put(key, src)

    monkeypatch.setattr(storage, "put_file", put_file)

    async def correr():
        (item,) = downloads.enqueue([_spec_archive()])
        assert await downloads.wait_item(item["id"], timeout=5)
        return downloads.get_item(item["id"])

    it = asyncio.run(correr())
    assert it["status"] == "cancelled"
    assert it["result"] is None
    assert list(storage.list()) == []
    assert list(lib.rglob("*.ogg")) == []


def _spec_archive_id(source_id: str, titulo: str = "Tema") -> dict:
    t = Track(source="archive", source_id=source_id, title=titulo,
              artist="Banda", extra={"needs_resolve": True})
    return {"source": "archive", "track": t.to_dict(), "fmt": "original",
            "media": "audio", "query": titulo,
            "key_base": f"Banda/Banda - {titulo}", "ident": {}}


def test_queue_two_direct_tracks_same_title_and_artist_both_download(monkeypatch):
    """Dos pistas directas con igual título/artista son dos descargas.

    En un concierto de Archive todas las pistas comparten título (la
    búsqueda) y artista vacío: la dedupe por clave de salida se las comía
    y la segunda ni se bajaba. La identidad de una directa es
    source + source_id.
    """
    from backend.app import downloads

    bajadas: list[str] = []

    async def fake_download(track, fmt="original", on_destination=None,
                            on_progress=None, cancel=None, on_phase=None):
        bajadas.append(track.source_id)
        return {"key": f"Banda/Banda - {track.source_id}.mp3",
                "filename": f"Banda - {track.source_id}.mp3",
                "bytes": 10, "size_mb": 0.01, "format": "MP3"}

    _dobles(monkeypatch, fake_download)
    monkeypatch.setattr(downloads, "_save", lambda: None)

    async def correr():
        items = downloads.enqueue([_spec_archive_id("concierto/01.mp3"),
                                   _spec_archive_id("concierto/02.mp3")])
        for it in items:
            assert await downloads.wait_item(it["id"], timeout=5)
        return items, [downloads.get_item(it["id"]) for it in items]

    items, finales = asyncio.run(correr())
    assert items[0]["id"] != items[1]["id"]
    assert sorted(bajadas) == ["concierto/01.mp3", "concierto/02.mp3"]
    assert [it["status"] for it in finales] == ["done", "done"]


def test_queue_same_direct_track_twice_is_not_duplicated(monkeypatch):
    """La misma pista directa pedida dos veces sigue siendo una sola."""
    from backend.app import downloads

    bajadas: list[str] = []

    async def fake_download(track, fmt="original", on_destination=None,
                            on_progress=None, cancel=None, on_phase=None):
        bajadas.append(track.source_id)
        return {"key": "Banda/Banda - Tema.mp3", "bytes": 10,
                "size_mb": 0.01, "format": "MP3"}

    _dobles(monkeypatch, fake_download)
    monkeypatch.setattr(downloads, "_save", lambda: None)

    async def correr():
        items = downloads.enqueue([_spec_archive_id("concierto/01.mp3"),
                                   _spec_archive_id("concierto/01.mp3")])
        assert items[0]["id"] == items[1]["id"]
        assert await downloads.wait_item(items[0]["id"], timeout=5)

    asyncio.run(correr())
    assert bajadas == ["concierto/01.mp3"]


def test_download_track_distinct_direct_tracks_same_name_do_not_overwrite(
        tmp_path, monkeypatch, storage_temporal):
    """Mismo nombre de archivo y distinta pista: no se pisan.

    Si la clave ya la ocupó otra grabación (otro tamaño), la segunda
    directa entra con un sufijo estable de su source_id y las dos quedan
    en la biblioteca. Volver a bajar la misma sí sobrescribe la suya.
    """
    from backend.app import downloader as dl

    lib, temp = tmp_path / "lib", tmp_path / "temp"
    temp.mkdir()
    monkeypatch.setattr(dl, "TEMP_DIR", temp)
    storage_temporal(lib)
    contenidos = {"https://example.org/uno.ogg": b"OggS" + b"a" * 60,
                  "https://example.org/dos.ogg": b"OggS" + b"b" * 120}

    async def falso(url, dest):
        dest.write_bytes(contenidos[url])
        return dest

    monkeypatch.setattr(dl, "_download_to", falso)

    def pista(source_id, url):
        return Track(source="archive", source_id=source_id, title="Tema",
                     artist="Artista", audio_url=url)

    uno = asyncio.run(dl.download_track(
        pista("uno", "https://example.org/uno.ogg"), "original"))
    dos = asyncio.run(dl.download_track(
        pista("dos", "https://example.org/dos.ogg"), "original"))
    assert uno["key"] != dos["key"]
    assert (lib / uno["key"]).read_bytes() == contenidos["https://example.org/uno.ogg"]
    assert (lib / dos["key"]).read_bytes() == contenidos["https://example.org/dos.ogg"]
    # La misma pista otra vez sobrescribe la suya, sin crear otra copia.
    otra_vez = asyncio.run(dl.download_track(
        pista("uno", "https://example.org/uno.ogg"), "original"))
    assert otra_vez["key"] == uno["key"]
    assert len(list((lib / "Artista").iterdir())) == 2


def test_download_track_misma_identidad_con_otras_etiquetas_sobrescribe(
        tmp_path, monkeypatch, storage_temporal):
    """Hallazgo 2a: misma pista desde Buscar y desde su guardada, una copia.

    Cambian las etiquetas (anio y album) y con ellas el tamano del archivo;
    por tamano parecia otra grabacion y quedaba «Tema [sufijo].ogg». La
    identidad guardada (fuente, id y archivo) es la misma: sobrescribe.
    """
    contenidos = {"https://example.org/buscar.ogg": b"OggS" + b"a" * 60,
                  "https://example.org/guardada.ogg": b"OggS" + b"b" * 180}
    dl, storage, lib = _preparar_directa(
        tmp_path, monkeypatch, storage_temporal, contenidos)
    buscada = Track(
        source="archive", source_id="gd1977", title="Tema", artist="Artista",
        album="Disco", year="1977",
        audio_url="https://example.org/buscar.ogg",
        extra={"filename": "01.ogg", "match": "match",
               "title_source": "tags"})
    guardada = Track(
        source="archive", source_id="gd1977", title="Tema", artist="Artista",
        audio_url="https://example.org/guardada.ogg",
        extra={"filename": "01.ogg"})

    uno = asyncio.run(dl.download_track(buscada, "original"))
    dos = asyncio.run(dl.download_track(guardada, "original"))

    assert dos["key"] == uno["key"]
    assert (lib / uno["key"]).read_bytes() == contenidos[
        "https://example.org/guardada.ogg"]
    assert len(list((lib / "Artista").iterdir())) == 1
    registro = storage.load_fileinfo()[uno["key"]]
    assert (registro["src_id"], registro["src_file"]) == ("gd1977", "01.ogg")


def test_download_track_distinta_identidad_igual_tamano_no_pisa(
        tmp_path, monkeypatch, storage_temporal):
    """Hallazgo 2b: dos grabaciones con el MISMO tamano tampoco se pisan.

    Por tamano, la segunda sobrescribia a la primera perdiendola. Ahora la
    identidad guardada manda: distinta identidad, sufijo estable.
    """
    contenidos = {"https://example.org/a.ogg": b"OggS" + b"a" * 60,
                  "https://example.org/b.ogg": b"OggS" + b"b" * 60}
    dl, storage, lib = _preparar_directa(
        tmp_path, monkeypatch, storage_temporal, contenidos)

    def pista(source_id, filename, url):
        return Track(source="archive", source_id=source_id, title="Tema",
                     artist="Artista", audio_url=url,
                     extra={"filename": filename})

    uno = asyncio.run(dl.download_track(
        pista("ident-a", "a.ogg", "https://example.org/a.ogg"), "original"))
    dos = asyncio.run(dl.download_track(
        pista("ident-b", "b.ogg", "https://example.org/b.ogg"), "original"))

    sufijo = hashlib.sha1(b"archive/ident-b/b.ogg").hexdigest()[:6]
    assert dos["key"] == f"Artista/Artista - Tema [{sufijo}].ogg"
    assert (lib / uno["key"]).read_bytes() == contenidos[
        "https://example.org/a.ogg"]
    assert (lib / dos["key"]).read_bytes() == contenidos[
        "https://example.org/b.ogg"]
    assert len(list((lib / "Artista").iterdir())) == 2


def test_download_track_mismo_item_distinto_archivo_no_pisa(
        tmp_path, monkeypatch, storage_temporal):
    """El sufijo incluye el archivo: mismo item, otro archivo, otra pista.

    Sin el archivo en la identidad, las dos pistas de un disco guardado
    (mismo source_id) compartirian sufijo y una pisaria a la otra.
    """
    contenidos = {"https://example.org/01.ogg": b"OggS" + b"a" * 60,
                  "https://example.org/02.ogg": b"OggS" + b"b" * 120}
    dl, storage, lib = _preparar_directa(
        tmp_path, monkeypatch, storage_temporal, contenidos)

    def pista(filename):
        return Track(source="archive", source_id="gd1977", title="Tema",
                     artist="Artista",
                     audio_url=f"https://example.org/{filename}",
                     extra={"filename": filename})

    uno = asyncio.run(dl.download_track(pista("01.ogg"), "original"))
    dos = asyncio.run(dl.download_track(pista("02.ogg"), "original"))

    sufijo = hashlib.sha1(b"archive/gd1977/02.ogg").hexdigest()[:6]
    assert dos["key"] == f"Artista/Artista - Tema [{sufijo}].ogg"
    assert (lib / uno["key"]).read_bytes() == contenidos[
        "https://example.org/01.ogg"]
    assert (lib / dos["key"]).read_bytes() == contenidos[
        "https://example.org/02.ogg"]


def test_download_track_sin_registro_manda_el_tamano_como_antes(
        tmp_path, monkeypatch, storage_temporal):
    """Archivo viejo sin registro: igual tamano sobrescribe, otro aparta."""
    contenido_nuevo = b"OggS" + b"n" * 60
    dl, storage, lib = _preparar_directa(
        tmp_path, monkeypatch, storage_temporal,
        {"https://example.org/tono.ogg": contenido_nuevo})
    carpeta = lib / "Artista"
    carpeta.mkdir(parents=True)
    (carpeta / "Artista - Tema.ogg").write_bytes(b"v" * len(contenido_nuevo))

    res = asyncio.run(dl.download_track(
        _pista_directa("1", "https://example.org/tono.ogg"), "original"))

    assert res["key"] == "Artista/Artista - Tema.ogg"
    assert (lib / res["key"]).read_bytes() == contenido_nuevo
    assert len(list(carpeta.iterdir())) == 1


def test_download_track_sin_registro_distinto_tamano_aparta(
        tmp_path, monkeypatch, storage_temporal):
    """Archivo viejo sin registro y otro tamano: no se pisa, va con sufijo."""
    dl, storage, lib = _preparar_directa(
        tmp_path, monkeypatch, storage_temporal,
        {"https://example.org/tono.ogg": b"OggS" + b"n" * 120})
    carpeta = lib / "Artista"
    carpeta.mkdir(parents=True)
    viejo = carpeta / "Artista - Tema.ogg"
    viejo.write_bytes(b"v" * 64)

    res = asyncio.run(dl.download_track(
        _pista_directa("1", "https://example.org/tono.ogg"), "original"))

    assert res["key"] != "Artista/Artista - Tema.ogg"
    assert "[" in res["filename"]
    assert viejo.read_bytes() == b"v" * 64
    assert (lib / res["key"]).exists()


def test_stat_previo_no_bloquea_el_loop(tmp_path, monkeypatch,
                                         storage_temporal):
    """Hallazgo 3: mirar lo que ocupa la clave es espera de storage.

    Con el stat en el event loop, un Drive releyendo el indice congelaba
    audio y progreso hasta que contestaba la red. Ahora va a
    `run_storage`: mientras el stat duerme en su hilo, el loop sigue.
    """
    dl, storage, lib = _preparar_directa(
        tmp_path, monkeypatch, storage_temporal,
        {"https://example.org/tono.ogg": b"OggS" + b"a" * 60})
    real_stat = storage.stat
    entro = threading.Event()

    def stat_lento(key, allow_force=True):
        entro.set()
        time.sleep(0.5)
        return real_stat(key, allow_force=allow_force)

    monkeypatch.setattr(storage, "stat", stat_lento)

    async def correr():
        tarea = asyncio.create_task(dl.download_track(
            _pista_directa(), "original"))
        while not entro.is_set():
            await asyncio.sleep(0.01)
        ticks = 0

        async def contar():
            nonlocal ticks
            while not tarea.done():
                ticks += 1
                await asyncio.sleep(0.02)

        contador = asyncio.create_task(contar())
        resultado = await tarea
        await contador
        return resultado, ticks

    res, ticks = asyncio.run(correr())
    assert ticks >= 5, f"el loop se paro en el stat (ticks={ticks})"
    assert (lib / res["key"]).exists()


def test_cancelar_en_la_subida_y_reintentar_enseguida_sin_sufijo(
        tmp_path, monkeypatch, storage_temporal):
    """Hallazgo 4: reintentar la MISMA pista espera la reserva, no aparta.

    Cancelada a media subida, la primera descarga aun tenia la clave; el
    reintento se creia otra pista y guardaba «Tema [sufijo].ogg». Ahora
    espera a que la vieja se libere y publica con el nombre limpio.
    """
    contenido = b"OggS" + b"a" * 60
    dl, storage, lib = _preparar_directa(
        tmp_path, monkeypatch, storage_temporal,
        {"https://example.org/tono.ogg": contenido})
    real_put = storage.put_file
    llamadas = [0]
    primera_adentro = threading.Event()
    soltar_primera = threading.Event()

    def put_file(key, src):
        llamadas[0] += 1
        if llamadas[0] == 1:
            primera_adentro.set()
            assert soltar_primera.wait(5)
        return real_put(key, src)

    monkeypatch.setattr(storage, "put_file", put_file)
    cancel_primero = threading.Event()

    async def correr():
        primero = asyncio.create_task(dl.download_track(
            _pista_directa(), "original", cancel=cancel_primero))
        while not primera_adentro.is_set():
            await asyncio.sleep(0.01)
        segundo = asyncio.create_task(dl.download_track(
            _pista_directa(), "original"))
        await asyncio.sleep(0.3)  # el segundo llega a esperar la reserva
        cancel_primero.set()
        soltar_primera.set()
        return await asyncio.gather(primero, segundo,
                                    return_exceptions=True)

    primero_res, segundo_res = asyncio.run(correr())
    assert isinstance(primero_res, asyncio.CancelledError)
    assert segundo_res["key"] == "Artista/Artista - Tema.ogg"
    assert (lib / segundo_res["key"]).read_bytes() == contenido
    assert [p.name for p in (lib / "Artista").iterdir()] == [
        "Artista - Tema.ogg"]


def test_queue_two_archive_downloads_run_at_once_with_own_progress(monkeypatch):
    from backend.app import downloads

    simultaneas = [0, 0]

    async def fake_download(track, fmt="original", on_destination=None,
                            on_progress=None, cancel=None, on_phase=None):
        simultaneas[0] += 1
        simultaneas[1] = max(simultaneas[1], simultaneas[0])
        try:
            total = 100 if track.title == "Una" else 200
            on_progress(total // 2, total)
            await asyncio.sleep(0.05)
            on_progress(total, total)
            return {"key": f"Banda/Banda - {track.title}.mp3",
                    "filename": f"Banda - {track.title}.mp3",
                    "bytes": total, "size_mb": 0.01, "format": "MP3"}
        finally:
            simultaneas[0] -= 1

    _dobles(monkeypatch, fake_download)
    monkeypatch.setattr(downloads, "_save", lambda: None)

    async def correr():
        items = downloads.enqueue([_spec_archive("Una"), _spec_archive("Dos")])
        for it in items:
            assert await downloads.wait_item(it["id"], timeout=5)
        return [downloads.get_item(it["id"]) for it in items]

    uno, dos = asyncio.run(correr())
    assert simultaneas[1] == 2
    assert uno["total_bytes"] == 100 and dos["total_bytes"] == 200
    assert uno["status"] == dos["status"] == "done"


def test_two_direct_tracks_same_name_at_once_do_not_overwrite(
        tmp_path, monkeypatch, storage_temporal):
    """La cola baja dos a la vez: con la primera aun guardandose, la segunda
    no ve su archivo y, sin reservar la clave, la pisaba."""
    dl, storage, lib = _preparar_directa(
        tmp_path, monkeypatch, storage_temporal,
        {"https://example.org/uno.ogg": b"OggS" + b"a" * 60,
         "https://example.org/dos.ogg": b"OggS" + b"b" * 120})
    real_put = storage.put_file
    juntas = threading.Barrier(2, timeout=5)

    def put_file(key, src):
        juntas.wait()  # las dos han elegido nombre antes de que una termine
        return real_put(key, src)

    monkeypatch.setattr(storage, "put_file", put_file)

    async def correr():
        return await asyncio.gather(*(
            dl.download_track(_pista_directa(n, f"https://example.org/{n}.ogg"))
            for n in ("uno", "dos")))

    uno, dos = asyncio.run(correr())
    assert uno["key"] != dos["key"]
    assert (lib / uno["key"]).stat().st_size == 64
    assert (lib / dos["key"]).stat().st_size == 124


def test_queue_saved_tracks_of_one_record_both_download(monkeypatch):
    """Dos guardadas del mismo disco llegan con el mismo `source_id` (el archivo
    va en `extra.filename`): las distingue el título, y se bajan las dos."""
    from backend.app import downloads

    bajadas: list[str] = []

    async def fake_download(track, fmt="original", on_destination=None,
                            on_progress=None, cancel=None, on_phase=None):
        bajadas.append(track.title)
        return {"key": f"Banda/Banda - {track.title}.mp3", "bytes": 10,
                "size_mb": 0.01, "format": "MP3"}

    _dobles(monkeypatch, fake_download)
    monkeypatch.setattr(downloads, "_save", lambda: None)

    async def correr():
        items = downloads.enqueue([_spec_archive_id("gd1977", "Song A"),
                                   _spec_archive_id("gd1977", "Song B")])
        assert items[0]["id"] != items[1]["id"]
        for it in items:
            assert await downloads.wait_item(it["id"], timeout=5)

    asyncio.run(correr())
    assert sorted(bajadas) == ["Song A", "Song B"]
