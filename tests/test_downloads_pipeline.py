"""Correcciones del pipeline de descargas (round4-perf, phase 8).

Todo OFFLINE: `FakeDrive`, storage local temporal y yt-dlp doble. Cubre:

- fases de red / CPU separadas (P-downloads-pipeline-1);
- fase «uploading» con progreso propio (P-downloads-pipeline-3);
- «processing» solo tras el ultimo archivo y subida avisada por bloques (R37);
- formato original/mp3 y coste de la conversion (P-downloads-pipeline-4);
- portadas que no retrasan el `done` (P-downloads-pipeline-5);
- veredicto en el mismo lote de subida (P-downloads-pipeline-6);
- journal append-only, compactacion y recuperacion tras corte;
- compuerta de Wi-Fi / roaming (R2).
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import threading
import time
import types
import sys
from pathlib import Path

import httpx
import pytest

from backend.app import downloads
from backend.app.cloud.drive import DriveStorage
from backend.app.cloud.index_journal import (COMPACT_AGE_S, COMPACT_ENTRIES,
                                             IndexJournal, journal_path)
from backend.app.cloud.library_index import LibraryIndex
from backend.app.models import Track
from backend.app.ytdlp_source import (COVER_WAIT_S, is_transcode,
                                      media_opts, postprocessor_opts)
from fake_drive import FakeDrive


class _FakeTokens:
    def access_token(self) -> str:
        return "test-token"


def _storage(fake: FakeDrive, tmp_path: Path, device: str = "A") -> DriveStorage:
    client = httpx.Client(transport=httpx.MockTransport(fake))
    return DriveStorage(_FakeTokens(), client, device,
                        journal_dir=tmp_path / "data")


def _origen(tmp_path: Path, key: str, data: bytes) -> Path:
    src = tmp_path / f"origen-{key.replace('/', '_')}"
    src.write_bytes(data)
    return src


def _indices(fake: FakeDrive) -> list[dict]:
    return [f for f in fake.files.values() if f["name"].startswith("index-")]


# -------------------------------------------------------------- fases / cpu
def test_fase_de_red_y_cpu_estan_separadas():
    assert downloads.MAX_NETWORK == 4
    assert downloads.MAX_TRANSCODE == 2
    assert is_transcode("mp3", "audio") is True
    assert is_transcode("m4a", "audio") is False
    assert is_transcode("original", "audio") is False
    # videos/both no recodifican audio aunque el fmt diga mp3
    assert is_transcode("mp3", "both") is False


def test_original_y_m4a_no_recodifican_mp3_si():
    assert postprocessor_opts("original")[0]["preferredcodec"] == "best"
    assert postprocessor_opts("m4a")[0]["preferredcodec"] == "m4a"
    assert media_opts("audio", "m4a")["format"].startswith("bestaudio[ext=m4a]")
    # mp3 sigue disponible, pero es una eleccion explicita y costosa
    assert postprocessor_opts("mp3")[0]["preferredcodec"] == "mp3"


# ------------------------------------------------------------------ journal
def test_journal_es_append_only_y_lineas_rotas_se_ignoran(tmp_path):
    jp = journal_path(tmp_path / "data", "A")
    journal = IndexJournal(jp, clock=lambda: 1000.0)
    e = LibraryIndex()
    from backend.app.cloud.library_index import IndexEntry
    entry = IndexEntry(key="A/x.mp3", remote_id="r1", revision="1",
                       title="x", artist="a", album="b", duration=1.0,
                       size=10, format="mp3", updated_at=1.0)
    journal.append([entry])
    raw = jp.read_bytes()
    assert raw.endswith(b"\n")
    (obj,) = [json.loads(line) for line in raw.splitlines()]
    assert obj["k"] == "A/x.mp3" and obj["e"]["remote_id"] == "r1"
    # Simula un corte a mitad de la siguiente linea: no debe romper la lectura.
    with open(jp, "ab") as f:
        f.write(b'{"v":1,"n":2,"k":"A/y')
    assert set(journal.load()) == {"A/x.mp3"}
    journal.drop_applied(1)
    assert journal.load() == {}


def test_una_descarga_no_resube_el_indice_y_la_compactacion_lo_hace_una_vez(tmp_path):
    fake = FakeDrive()
    storage = _storage(fake, tmp_path)
    src = _origen(tmp_path, "A/x.mp3", b"0123456789")

    storage.put_files([("A/x.mp3", src)], journal=True)
    assert _indices(fake) == [], "el indice no se reescribe por cada descarga"
    assert storage.journal_stats()["pending"] == 1
    assert "A/x.mp3" in {f.key for f in storage.list()}, "en memoria ya se ve"

    storage.compact_index_journal()
    indices = _indices(fake)
    assert len(indices) == 1
    assert "A/x.mp3" in LibraryIndex.from_bytes(
        fake.data_of(next(iter(
            fid for fid, f in fake.files.items()
            if f["name"] == "index-A.json")))).entries
    assert storage.journal_stats()["pending"] == 0


def test_reinicio_ve_todo_lo_ya_subido_sin_que_se_cerrara_la_tanda(tmp_path):
    """Corte a mitad de un grupo: el journal local basta para recuperar las
    pistas cuyo archivo ya esta completo en la nube."""
    fake = FakeDrive()
    primero = _storage(fake, tmp_path)
    for i in range(3):
        key = f"A/t{i}.mp3"
        primero.put_files([(key, _origen(tmp_path, key, bytes([i] * 10)))],
                          journal=True)
    assert _indices(fake) == []

    # Proceso nuevo, MISMO dir de datos y dispositivo: nada se perdio.
    reiniciado = _storage(fake, tmp_path)
    assert {f.key for f in reiniciado.list()} == {
        f"A/t{i}.mp3" for i in range(3)}
    reiniciado.compact_index_journal()
    assert len(_indices(fake)) == 1


def test_dos_grupos_terminando_juntos_no_pierden_cambios(tmp_path):
    fake = FakeDrive()
    storage = _storage(fake, tmp_path)
    barrera = threading.Barrier(2)

    def subir(i: int) -> None:
        key = f"A/g{i}.mp3"
        barrera.wait()
        storage.put_files([(key, _origen(tmp_path, key, bytes([i] * 8)))],
                          journal=True)

    hilos = [threading.Thread(target=subir, args=(i,)) for i in range(2)]
    for h in hilos:
        h.start()
    for h in hilos:
        h.join()

    storage.compact_index_journal()
    indice = LibraryIndex.from_bytes(fake.data_of(next(iter(
        fid for fid, f in fake.files.items() if f["name"] == "index-A.json"))))
    assert {"A/g0.mp3", "A/g1.mp3"} <= set(indice.entries)
    assert storage.journal_stats()["pending"] == 0


def test_batch_index_writes_con_journal_sube_el_indice_una_sola_vez(tmp_path):
    """Las pistas de un grupo comparten tanda: una subida del indice al final."""
    fake = FakeDrive()
    storage = _storage(fake, tmp_path)
    with storage.batch_index_writes():
        for i in range(3):
            key = f"A/b{i}.mp3"
            storage.put_files([(key, _origen(tmp_path, key, b"x" * (i + 1)))],
                              journal=True)
        assert _indices(fake) == []
    assert len(_indices(fake)) == 1


# ------------------------------------------------------------- fase de subida
class _YtDlpDoble:
    titulo = "Numb - Linkin Park"

    def __init__(self, opts):
        self.opts = opts

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def extract_info(self, url, download=True):
        destino = Path(self.opts["paths"]["home"]) / (
            self.opts["outtmpl"].replace("%(ext)s", "m4a"))
        destino.write_bytes(b"ID3\x03\x00\x00\x00" + b"\x00" * 200)
        return {"filepath": destino, "title": self.titulo,
                "uploader": "Linkin Park", "duration": 187, "id": "abc"}


@pytest.fixture
def ytdlp(monkeypatch, tmp_path, storage_temporal):
    modulo = types.ModuleType("yt_dlp")
    modulo.YoutubeDL = _YtDlpDoble
    monkeypatch.setitem(sys.modules, "yt_dlp", modulo)
    from backend.app import downloader as dl
    from backend.app import ytdlp_source as ys
    temp = tmp_path / "temp"
    temp.mkdir()
    monkeypatch.setattr(dl, "TEMP_DIR", temp)
    ys._LOCKS_POR_RUTA.clear()
    yield storage_temporal(tmp_path / "lib")
    ys._LOCKS_POR_RUTA.clear()


def _numb() -> Track:
    return Track(source="ytdlp", source_id="abc", title="Numb",
                 artist="Linkin Park", album="Meteora",
                 extra={"webpage_url": "https://www.youtube.com/watch?v=abc"})


def test_la_fase_de_subida_publica_progreso_propio(ytdlp, monkeypatch):
    """Mientras se sube el archivo, el job no dice 100 %: dice `uploading`
    con un porcentaje que avanza con los bytes."""
    from backend.app import ytdlp_source as ys
    visto = {}

    original = ytdlp.put_file

    def espia(key, src):
        job = ys.get_job(job_id) or {}
        visto["fase"] = job.get("phase")
        visto["progreso"] = job.get("progress")
        return original(key, src)

    # `put_file` no es el que usa la descarga, así que espiamos `put_files`.
    original_files = ytdlp.put_files

    def espia_files(items, **kw):
        cb = kw.get("on_bytes")
        if cb:
            cb(1, 2)
        job = ys.get_job(job_id) or {}
        visto["fase"] = job.get("phase")
        visto["progreso"] = job.get("progress")
        kw["journal"] = False
        return original_files(items, **kw)

    monkeypatch.setattr(ytdlp, "put_files", espia_files)
    job_id = ys.new_job("Numb")
    resultado = asyncio.run(ys.YtDlpSource().download(
        _numb(), "original", job_id=job_id))

    assert visto["fase"] == "uploading"
    assert visto["progreso"] == 50.0
    assert resultado["key"].endswith(".m4a")


def test_la_cola_ve_la_subida_aunque_llegue_antes_de_un_segundo(ytdlp, monkeypatch):
    """Convertir y empezar a subir caben en menos de 1 s: el item de la cola
    tiene que pasar a `uploading` igual (P-downloads-pipeline-3)."""
    from backend.app import ytdlp_source as ys
    downloads.reset_for_tests()
    monkeypatch.setattr(downloads, "_save", lambda: None)
    job_id = ys.new_job("Numb")
    downloads._QUEUE[job_id] = {"id": job_id, "status": "downloading",
                                "phase": "preparing", "progress": 0.0}
    cb = downloads._progress_cb(job_id)
    visto = {}
    original_files = ytdlp.put_files

    def espia(items, **kw):
        visto.update(downloads.get_item(job_id))
        kw["journal"] = False
        return original_files(items, **kw)

    monkeypatch.setattr(ytdlp, "put_files", espia)
    ys.JOBS[job_id].update(status="processing", phase="converting",
                           progress=100.0)
    cb()  # ultimo aviso de yt-dlp, justo antes de subir
    try:
        asyncio.run(ys.YtDlpSource().download(
            _numb(), "original", job_id=job_id, on_progress=cb))
        assert visto, "no llego a subir"
        assert (visto["status"], visto["phase"], visto["progress"]) == (
            "processing", "uploading", 0.0)
    finally:
        downloads.reset_for_tests()
        ys.JOBS.pop(job_id, None)


def test_el_veredicto_entra_en_el_mismo_lote_que_el_audio(ytdlp, monkeypatch):
    """No hay un segundo PUT serial del shard justo despues de subir el audio."""
    from backend.app import ytdlp_source as ys
    dentro = []
    original_files = ytdlp.put_files

    def espia(items, **kw):
        assert kw.get("fileinfo") is not None, "el veredicto va en el lote"
        dentro.append(True)
        kw["journal"] = False
        return original_files(items, **kw)

    monkeypatch.setattr(ytdlp, "put_files", espia)
    asyncio.run(ys.YtDlpSource().download(_numb(), "original"))
    assert dentro == [True]


def _directa_numb(monkeypatch, contenido: bytes) -> Track:
    """Una directa de Archive con el mismo nombre que `_numb()` (hallazgo 7)."""
    from backend.app import downloader as dl

    async def falso(url, dest, cancel=None, on_progress=None):
        dest.write_bytes(contenido)
        return dest

    monkeypatch.setattr(dl, "_download_to", falso)
    return Track(source="archive", source_id="gd1977", title="Numb",
                 artist="Linkin Park",
                 audio_url="https://example.org/01.m4a",
                 extra={"filename": "01.m4a"})


def test_ytdlp_no_pisa_una_directa_de_igual_nombre(ytdlp, monkeypatch,
                                                  tmp_path):
    """Hallazgo 7: Archive primero y YouTube despues, mismo titulo y artista.

    yt-dlp escribia en la misma clave sin mirar: la segunda pisaba a la
    primera. Ahora pasa por la misma eleccion: identidad distinta (el
    registro de la directa dice archive), sufijo estable, las dos quedan.
    """
    from backend.app import downloader as dl
    from backend.app import ytdlp_source as ys

    contenido = b"directa-de-archive" + b"x" * 50
    directa = asyncio.run(dl.download_track(
        _directa_numb(monkeypatch, contenido), "original"))
    assert directa["key"] == f"{_BASE}.m4a"

    yt = asyncio.run(ys.YtDlpSource().download(_numb(), "original"))

    sufijo = hashlib.sha1(
        b"youtube/abc/Linkin Park - Numb.m4a").hexdigest()[:6]
    assert yt["key"] == f"{_BASE} [{sufijo}].m4a"
    lib = tmp_path / "lib"
    assert (lib / directa["key"]).read_bytes() == contenido
    assert (lib / yt["key"]).exists()
    assert (lib / yt["key"]).read_bytes() != contenido


def test_directa_no_pisa_una_de_ytdlp_de_igual_nombre(ytdlp, monkeypatch,
                                                     tmp_path):
    """El orden inverso: primero YouTube, despues la directa de Archive.

    La directa tampoco puede pisar lo que ocupa otra identidad (youtube),
    aunque el tamano del archivo de yt-dlp sea el que sea.
    """
    from backend.app import downloader as dl
    from backend.app import ytdlp_source as ys

    yt = asyncio.run(ys.YtDlpSource().download(_numb(), "original"))
    assert yt["key"] == f"{_BASE}.m4a"
    contenido_yt = (tmp_path / "lib" / yt["key"]).read_bytes()

    contenido = b"directa-de-archive" + b"x" * 50
    directa = asyncio.run(dl.download_track(
        _directa_numb(monkeypatch, contenido), "original"))

    sufijo = hashlib.sha1(b"archive/gd1977/01.m4a").hexdigest()[:6]
    assert directa["key"] == f"{_BASE} [{sufijo}].m4a"
    lib = tmp_path / "lib"
    assert (lib / yt["key"]).read_bytes() == contenido_yt
    assert (lib / directa["key"]).read_bytes() == contenido


def test_ytdlp_no_pisa_un_registro_viejo_de_archive(ytdlp, monkeypatch,
                                                    tmp_path):
    """Una directa vieja (registro sin la identidad nueva) tampoco se pisa.

    El registro anterior a este cambio no trae `src_id`/`src_file`, pero su
    fuente de archivo (`archive`) ya dice que no es este video de YouTube.
    """
    from backend.app.fileinfo import clean_record
    from backend.app.ytdlp_source import YtDlpSource

    key = f"{_BASE}.m4a"
    contenido_viejo = b"directa-vieja"
    registro = clean_record({
        "verdict": "unknown", "at": 1_760_000_000,
        "bytes": len(contenido_viejo), "meta": "archive", "file": "archive"})
    ytdlp.put_files([(key, _origen(tmp_path, key, contenido_viejo))],
                    journal=True, fileinfo=(key, registro))

    yt = asyncio.run(YtDlpSource().download(_numb(), "original"))

    assert yt["key"] != key
    assert (tmp_path / "lib" / key).read_bytes() == contenido_viejo
    assert (tmp_path / "lib" / yt["key"]).exists()


def test_ytdlp_y_directa_a_la_vez_no_se_pisan(ytdlp, monkeypatch, tmp_path):
    """A la vez tampoco: la reserva compartida aparta a la segunda.

    La barrera en `put_file` garantiza que las dos eligieron clave antes
    de que ninguna escriba, como en el test de dos directas a la vez.
    """
    from backend.app import downloader as dl
    from backend.app import ytdlp_source as ys

    contenido = b"directa-de-archive" + b"x" * 50
    pista = _directa_numb(monkeypatch, contenido)
    storage = ytdlp
    real_put = storage.put_file
    juntas = threading.Barrier(2, timeout=5)

    def put_file(key, src):
        juntas.wait()
        return real_put(key, src)

    monkeypatch.setattr(storage, "put_file", put_file)

    async def correr():
        return await asyncio.gather(
            dl.download_track(pista, "original"),
            ys.YtDlpSource().download(_numb(), "original"))

    directa, yt = asyncio.run(correr())
    assert directa["key"] != yt["key"]
    lib = tmp_path / "lib"
    assert (lib / directa["key"]).read_bytes() == contenido
    assert (lib / yt["key"]).exists()
    assert (lib / yt["key"]).read_bytes() != contenido


def test_ytdlp_repetida_sobrescribe_la_suya(ytdlp, monkeypatch, tmp_path):
    """El mismo video otra vez sobrescribe su archivo, sin crear otra copia."""
    from backend.app import ytdlp_source as ys

    uno = asyncio.run(ys.YtDlpSource().download(_numb(), "original"))
    dos = asyncio.run(ys.YtDlpSource().download(_numb(), "original"))

    assert dos["key"] == uno["key"]
    assert [f.key for f in ytdlp.list()] == [uno["key"]]


def test_una_portada_lenta_no_retrasan_el_done(ytdlp, monkeypatch):
    """Si el CDN tarda mas que `COVER_WAIT_S`, el tema se marca done igual."""
    from backend.app import covers
    from backend.app import ytdlp_source as ys

    async def lenta(client, url):
        await asyncio.sleep(COVER_WAIT_S + 2.0)
        return b"\xff\xd8\xff\xe0" + b"\x00" * 40

    monkeypatch.setattr(covers, "_get", lenta)
    track = _numb()
    track.artwork_url = "https://is1-ssl.mzstatic.com/image/thumb/x/300x300bb.jpg"
    track.extra["from_itunes"] = True
    t0 = time.monotonic()
    res = asyncio.run(ys.YtDlpSource().download(track, "original"))
    assert time.monotonic() - t0 < COVER_WAIT_S + 1.0, (
        "esperar al CDN lento completo habria tardado mas de 3 s")
    assert res["thumb_key"] is None


# ------------------------------------------------- cancelar durante la subida
_BASE = "Linkin Park/Linkin Park - Numb"


@pytest.fixture
def nube(ytdlp, monkeypatch, tmp_path):
    """La cola completa sobre Drive: audio y dos portadas por descarga."""
    from backend.app import covers
    from backend.app.cloud import base
    from backend.app.cloud.cache import AudioCache
    from backend.app.storage import set_storage

    async def portada(client, url):
        return b"\xff\xd8\xff\xe0" + b"\x00" * 40

    monkeypatch.setattr(covers, "_get", portada)
    # De a una y en orden (audio, grande, chica): el corte es determinista.
    monkeypatch.setattr(base, "SMALL_FILE_WORKERS", 1)
    fake = FakeDrive()
    storage = _storage(fake, tmp_path)
    storage.cache = AudioCache(tmp_path / "cache", budget_bytes=1 << 20)
    set_storage(storage)
    downloads.reset_for_tests()
    monkeypatch.setattr(downloads, "_save", lambda: None)
    yield types.SimpleNamespace(fake=fake, storage=storage)
    downloads.reset_for_tests()


def _numb_con_portadas() -> Track:
    track = _numb()
    track.artwork_url = "https://is1-ssl.mzstatic.com/image/thumb/x/300x300bb.jpg"
    track.extra["from_itunes"] = True
    return track


def _encolar() -> str:
    (item,) = downloads.enqueue([{
        "source": "itunes", "track": _numb_con_portadas().to_dict(),
        "fmt": "original", "media": "audio", "key_base": _BASE,
    }])
    return item["id"]


def _correr(item_id: str) -> tuple[dict, dict]:
    """Corre el worker hasta el final: (item de la cola, job)."""
    from backend.app import ytdlp_source as ys
    asyncio.run(downloads._worker(item_id))
    return downloads.get_item(item_id), ys.get_job(item_id)


def _medios(fake: FakeDrive) -> list[str]:
    """Audio y portadas vivos en Drive (ni carpetas, ni indices, ni shards)."""
    return sorted(f["name"] for f in fake.files.values()
                  if not f["trashed"] and f["name"].endswith((".m4a", ".jpg")))


def _cancelar_al_subir(storage, monkeypatch, item_id, cual: int) -> list[str]:
    """Cancela justo cuando termina la subida numero `cual`."""
    subidas: list[str] = []
    real = storage._upload

    def subir(key, *args):
        out = real(key, *args)
        subidas.append(key)
        if len(subidas) == cual:
            downloads.cancel(item_id)
        return out

    monkeypatch.setattr(storage, "_upload", subir)
    return subidas


def _sin_rastro(nube, item: dict, job: dict) -> None:
    assert item["status"] == "cancelled"
    assert job["status"] == "cancelled"
    assert _medios(nube.fake) == [], "quedo audio huerfano en Drive"
    assert nube.storage.list() == []
    assert nube.storage.journal_stats()["pending"] == 0
    assert _indices(nube.fake) == []
    assert nube.storage.cache._index == {}


@pytest.mark.parametrize("cual", [1, 3], ids=["a-mitad", "tras-el-ultimo"])
def test_cancelar_durante_la_subida_no_deja_nada(cual, nube, monkeypatch):
    item_id = _encolar()
    subidas = _cancelar_al_subir(nube.storage, monkeypatch, item_id, cual)

    item, job = _correr(item_id)

    assert len(subidas) == cual, "se corta entre archivos"
    _sin_rastro(nube, item, job)


def test_cancelar_con_subidas_en_paralelo_borra_las_que_llegaron(nube, monkeypatch):
    from backend.app.cloud import base
    monkeypatch.setattr(base, "SMALL_FILE_WORKERS", 4)
    item_id = _encolar()
    barrera = threading.Barrier(3, timeout=5)
    real = nube.storage._upload

    def subir(key, *args):
        if barrera.wait() == 0:
            downloads.cancel(item_id)
        barrera.wait()
        return real(key, *args)

    monkeypatch.setattr(nube.storage, "_upload", subir)

    item, job = _correr(item_id)

    assert nube.fake.multipart_uploads >= 3, "las tres llegaron a Drive"
    _sin_rastro(nube, item, job)


def test_cancelar_cuando_ya_se_esta_indexando_la_deja_descargada(
        nube, monkeypatch):
    """Punto de no retorno: con el indice escribiendose, la pista ya es de la
    biblioteca y la fila dice la verdad (`done`)."""
    item_id = _encolar()
    real = nube.storage._write_own

    def escribir(change, **kw):
        downloads.cancel(item_id)
        return real(change, **kw)

    monkeypatch.setattr(nube.storage, "_write_own", escribir)

    item, _job = _correr(item_id)

    assert item["status"] == "done"
    assert len(nube.storage.list()) == 3
    assert len(_medios(nube.fake)) == 3


def test_sin_cancelar_la_descarga_a_drive_queda_igual(nube):
    item, _job = _correr(_encolar())

    assert item["status"] == "done"
    assert sorted(f.key for f in nube.storage.list()) == [
        f"{_BASE}.jpg", f"{_BASE}.m4a", f"{_BASE}.s.jpg"]
    assert len(_medios(nube.fake)) == 3


def test_cancelar_al_volver_a_bajar_conserva_lo_que_ya_estaba(
        nube, monkeypatch, tmp_path):
    """El audio ya indexado se piso en Drive: no se borra, y el indice tiene que
    describir lo que quedo."""
    key = f"{_BASE}.m4a"
    nube.storage.put_files([(key, _origen(tmp_path, key, b"viejo"))],
                           journal=True)
    item_id = _encolar()
    _cancelar_al_subir(nube.storage, monkeypatch, item_id, 1)

    item, job = _correr(item_id)

    assert item["status"] == job["status"] == "cancelled"
    assert _medios(nube.fake) == ["Linkin Park - Numb.m4a"]
    (quedo,) = nube.storage.list()
    (archivo,) = [f for f in nube.fake.files.values()
                  if f["name"].endswith(".m4a")]
    assert (quedo.key, quedo.size) == (key, len(archivo["data"]))
    assert quedo.etag == str(archivo["version"])


def test_si_no_se_puede_borrar_lo_subido_queda_indexado(nube, monkeypatch):
    """Mejor visible (y borrable) que huerfano en Drive."""

    def sin_papelera(remote_id):
        raise OSError("se cayo la red")

    monkeypatch.setattr(nube.storage, "_trash", sin_papelera)
    item_id = _encolar()
    _cancelar_al_subir(nube.storage, monkeypatch, item_id, 1)

    item, _job = _correr(item_id)

    assert item["status"] == "cancelled"
    assert [f.key for f in nube.storage.list()] == [f"{_BASE}.m4a"]


@pytest.mark.parametrize("donde", ["nube", "local"])
def test_cancelar_antes_de_subir_no_sube_nada(donde, ytdlp, monkeypatch,
                                              tmp_path):
    """Cancelar entre el fin de la bajada y la subida (tags, portadas)."""
    from backend.app import downloader as dl
    from backend.app import ytdlp_source as ys
    from backend.app.storage import set_storage

    fake = FakeDrive()
    storage = ytdlp if donde == "local" else _storage(fake, tmp_path)
    set_storage(storage)
    cancel = threading.Event()
    original = dl._write_tags

    def tags(path, track):
        original(path, track)
        cancel.set()

    monkeypatch.setattr(dl, "_write_tags", tags)
    job_id = ys.new_job("Numb")

    with pytest.raises(BaseException) as error:
        asyncio.run(ys.YtDlpSource().download(
            _numb(), "original", job_id=job_id, cancel=cancel))

    assert ys._es_cancel(error.value)
    assert ys.get_job(job_id)["status"] == "cancelled"
    assert list(storage.list()) == []
    assert _medios(fake) == []


# ------------------------------------------------- varios archivos por bajada
class _YtDlpPorArchivos(_YtDlpDoble):
    """Como yt-dlp: cada archivo avisa su avance y su `finished`, y los
    postprocesadores (merger, mover) arrancan cuando estan todos."""

    #: [(nombre, [bytes bajados], total)]; total None = tamano desconocido.
    archivos: list = []
    #: Archivo (indice) en el que se corta cada intento, uno por intento.
    fallos: list = []
    visto: list = []
    job_id = ""

    def _foto(self, paso: str) -> None:
        from backend.app import ytdlp_source as ys
        job = ys.get_job(self.job_id)
        self.visto.append((paso, job["status"], job["phase"], job["progress"]))

    def _avisar(self, tipo: str, datos: dict) -> None:
        for hook in self.opts.get(tipo, []):
            hook(dict(datos))

    def extract_info(self, url, download=True):
        fallo = self.fallos.pop(0) if self.fallos else None
        for n, (nombre, pasos, total) in enumerate(self.archivos):
            for got in pasos:
                self._avisar("progress_hooks", {
                    "status": "downloading", "filename": nombre,
                    "downloaded_bytes": got, "total_bytes": total})
                self._foto(f"{nombre}:{got}")
                if fallo == n:
                    raise RuntimeError("HTTP Error 503: Service Unavailable")
            self._avisar("progress_hooks", {
                "status": "finished", "filename": nombre, "total_bytes": total})
            self._foto(f"{nombre}:finished")
        self._avisar("postprocessor_hooks", {
            "status": "started", "postprocessor": "Merger"})
        self._foto("postproceso")
        return super().extract_info(url, download)


@pytest.fixture
def por_archivos(ytdlp, monkeypatch):
    from backend.app import ytdlp_source as ys
    monkeypatch.setattr(ys, "RETRY_DELAYS_S", (0,))
    _YtDlpPorArchivos.archivos = []
    _YtDlpPorArchivos.fallos = []
    _YtDlpPorArchivos.visto = []
    _YtDlpPorArchivos.job_id = ys.new_job("Numb")
    sys.modules["yt_dlp"].YoutubeDL = _YtDlpPorArchivos
    return _YtDlpPorArchivos


def _bajar_por_archivos(doble, media: str) -> list:
    from backend.app import ytdlp_source as ys
    asyncio.run(ys.YtDlpSource().download(
        _numb(), "original", job_id=doble.job_id, media=media))
    return doble.visto


@pytest.mark.parametrize("media,archivos", [
    ("both", [("v.mp4", [50, 100], 100), ("a.m4a", [10, 40], 40)]),
    ("both", [("unico.mp4", [50, 100], 100)]),
    ("video", [("v.mp4", [50, 100], 100)]),
    ("audio", [("a.m4a", [50, 100], 100)]),
], ids=["video-y-audio", "both-un-archivo", "video", "audio"])
def test_processing_solo_despues_del_ultimo_archivo(por_archivos, media,
                                                    archivos):
    por_archivos.archivos = archivos

    *bajando, postproceso = _bajar_por_archivos(por_archivos, media)

    assert {(estado, fase) for _, estado, fase, _ in bajando} == {
        ("downloading", "downloading")}, bajando
    assert postproceso[1:3] == ("processing", "converting")


def test_el_segundo_archivo_muestra_su_propio_porcentaje(por_archivos):
    por_archivos.archivos = [("v.mp4", [100], 100), ("a.m4a", [10, 30], 40)]

    visto = {paso: avance for paso, _, _, avance in
             _bajar_por_archivos(por_archivos, "both")}

    assert (visto["a.m4a:10"], visto["a.m4a:30"]) == (25.0, 75.0)


def test_un_audio_sin_tamano_no_hereda_el_100_del_video(por_archivos):
    por_archivos.archivos = [("v.mp4", [100], 100), ("a.m4a", [10], None)]

    visto = {paso: avance for paso, _, _, avance in
             _bajar_por_archivos(por_archivos, "both")}

    assert visto["a.m4a:10"] == 0.0


def test_si_falla_el_segundo_archivo_el_reintento_sigue_bajando(por_archivos):
    por_archivos.archivos = [("v.mp4", [100], 100), ("a.m4a", [10], 40)]
    por_archivos.fallos = [1]

    *bajando, postproceso = _bajar_por_archivos(por_archivos, "both")

    assert {estado for _, estado, _, _ in bajando} == {"downloading"}, bajando
    assert postproceso[1] == "processing"


# --------------------------------------------------------- avance de la subida
_MIB = 1024 * 1024


def _subir_con_avisos(storage, tmp_path, data: bytes,
                      al_avisar=None) -> list[tuple[int, int, int]]:
    """`put_files` anotando (enviado, total, subidas ya confirmadas)."""
    key = "A/x.m4a"
    avisos: list[tuple[int, int, int]] = []
    confirmadas: list[str] = []
    real = storage._upload

    def subir(k, *args):
        out = real(k, *args)
        confirmadas.append(k)
        return out

    def aviso(done: int, total: int) -> None:
        avisos.append((done, total, len(confirmadas)))
        if al_avisar is not None:
            al_avisar(done, total)

    storage._upload = subir
    try:
        storage.put_files([(key, _origen(tmp_path, key, data))], journal=True,
                          on_bytes=aviso)
    finally:
        storage._upload = real
    return avisos


@pytest.mark.parametrize("size,pisa", [
    (2 * _MIB, False), (2 * _MIB, True),
    (9 * _MIB + 7, False), (9 * _MIB + 7, True),
], ids=["multipart", "media", "resumable", "resumable-pisando"])
def test_put_files_avisa_por_bloques_mientras_sube(tmp_path, size, pisa):
    fake = FakeDrive()
    storage = _storage(fake, tmp_path)
    if pisa:
        storage.put_files([("A/x.m4a", _origen(tmp_path, "A/x.m4a", b"viejo"))],
                          journal=True)
    data = bytes(range(251)) * (size // 251) + b"z" * (size % 251)

    avisos = _subir_con_avisos(storage, tmp_path, data)

    enviados = [done for done, _, _ in avisos]
    assert enviados == sorted(enviados), "el avance no retrocede"
    assert len({d for d in enviados if 0 < d < size}) >= 3, enviados
    assert enviados[-1] == size
    assert all(done < size for done, _, subidas in avisos if not subidas), (
        "no dice 100 % antes de que la nube conteste")
    assert b"".join(storage.open_range("A/x.m4a")) == data


@pytest.mark.parametrize("size", [2 * _MIB, 9 * _MIB],
                         ids=["multipart", "resumable"])
def test_un_reintento_de_la_subida_no_hace_retroceder_el_avance(tmp_path, size):
    fake = FakeDrive()
    fallado: list[int] = []

    def con_503(request: httpx.Request) -> httpx.Response:
        pesa = int(request.headers.get("Content-Length", 0)) >= _MIB
        if pesa and not fallado:
            fallado.append(1)
            request.read()  # el cuerpo llego entero y la nube fallo despues
            return httpx.Response(503)
        return fake(request)

    client = httpx.Client(transport=httpx.MockTransport(con_503))
    storage = DriveStorage(_FakeTokens(), client, "A", sleep=lambda _s: None,
                           journal_dir=tmp_path / "data")

    avisos = _subir_con_avisos(storage, tmp_path, b"r" * size)

    assert fallado
    enviados = [done for done, _, _ in avisos]
    assert enviados == sorted(enviados) and enviados[-1] == size
    assert b"".join(storage.open_range("A/x.m4a")) == b"r" * size


def test_cancelar_en_un_bloque_no_deja_nada(tmp_path):
    from backend.app.cloud.base import UploadCancelled
    fake = FakeDrive()
    storage = _storage(fake, tmp_path)
    vistos: list[int] = []

    def cortar(done: int, total: int) -> None:
        vistos.append(done)
        if 0 < done < total:
            raise UploadCancelled()

    with pytest.raises(UploadCancelled):
        _subir_con_avisos(storage, tmp_path, b"c" * (2 * _MIB), al_avisar=cortar)

    assert len([d for d in vistos if d]) == 1, "no hay avisos tras el corte"
    assert _medios(fake) == []
    assert storage.list() == []
    assert storage.journal_stats()["pending"] == 0


class _YtDlpGrande(_YtDlpDoble):
    def extract_info(self, url, download=True):
        info = super().extract_info(url, download)
        info["filepath"].write_bytes(
            b"ID3\x03\x00\x00\x00" + b"\x00" * (4 * _MIB))
        return info


def test_la_cola_muestra_el_avance_de_la_subida_sin_inundar(nube, monkeypatch):
    """Muchos bloques: el job avanza en `uploading` y la cola solo publica y
    guarda lo de siempre."""
    from backend.app import ytdlp_source as ys
    sys.modules["yt_dlp"].YoutubeDL = _YtDlpGrande
    publicados: list[tuple] = []
    real_update = downloads._update

    def update(item_id, *, save=True, **campos):
        publicados.append((campos.get("phase"), save))
        return real_update(item_id, save=save, **campos)

    porcentajes: list[float] = []
    real_cb = downloads._progress_cb

    def progress_cb(item_id, *intento):
        cb = real_cb(item_id, *intento)

        def espia():
            job = ys.get_job(item_id)
            if job["phase"] == "uploading":
                porcentajes.append(job["progress"])
            cb()

        return espia

    monkeypatch.setattr(downloads, "_update", update)
    monkeypatch.setattr(downloads, "_progress_cb", progress_cb)

    item, _job = _correr(_encolar())

    assert item["status"] == "done"
    assert len({p for p in porcentajes if 0 < p < 100}) >= 10, porcentajes
    subiendo = [save for fase, save in publicados if fase == "uploading"]
    assert 1 <= len(subiendo) <= 3, publicados
    assert subiendo.count(True) <= 2


# --------------------------------------------------------------- red / Wi-Fi
def test_espera_wifi_y_arranca_cuando_vuelve(monkeypatch):
    """Un item con «solo Wi-Fi» espera con fase visible y arranca al volver."""
    from backend.app import ytdlp_source as ys

    intentos = []

    async def falso(self, track, fmt, **kw):
        intentos.append(kw.get("job_id"))
        return {"key": "A/x.m4a", "filename": "x.m4a", "bytes": 10,
                "size_mb": 0.01, "format": "M4A"}

    monkeypatch.setattr(ys.YtDlpSource, "download", falso)
    monkeypatch.setattr(downloads, "NETWORK_CHECK_S", 0.01)
    downloads.reset_for_tests()
    try:
        downloads.set_network(type="cellular", wifi_only=True)
        track = Track(source="ytdlp", source_id="x", title="x", artist="a")
        (item,) = downloads.enqueue([{
            "source": "ytdlp", "track": track.to_dict(),
            "fmt": "original", "media": "audio", "key_base": "A/x",
        }])

        async def correr():
            # `enqueue` se llamo fuera del loop, asi que agenda el worker aca.
            downloads._schedule(item["id"])
            await asyncio.sleep(0.05)
            estado = downloads.get_item(item["id"])
            assert estado["status"] == "queued"
            assert estado["phase"] == "waiting_wifi"
            downloads.set_network(type="wifi")
            await downloads.wait_item(item["id"], timeout=2)

        asyncio.run(correr())
        assert intentos == [item["id"]]
    finally:
        downloads.reset_for_tests()


def test_roaming_se_puede_prohibir():
    downloads.reset_for_tests()
    try:
        downloads.set_network(type="roaming", roaming_allowed=False)
        assert downloads._network_wait() == "waiting_roaming"
        downloads.set_network(roaming_allowed=True)
        assert downloads._network_wait() is None
        downloads.set_network(type="cellular", wifi_only=True)
        assert downloads._network_wait() == "waiting_wifi"
        downloads.set_network(type="unknown")
        assert downloads._network_wait() is None, "sin saber el tipo no se bloquea"
    finally:
        downloads.reset_for_tests()


# ------------------------------------------------ cuando se compacta (R32)
class _Reloj:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


class _Pausa:
    """La espera del vigilante, en manos del test: nada depende del reloj."""

    def __init__(self) -> None:
        self.wake: asyncio.Event | None = None
        self.seguir: asyncio.Event | None = None
        #: Los segundos que el vigilante pidio dormir en cada espera.
        self.plazos: list[float] = []

    async def __call__(self, wake: asyncio.Event,
                       plazo: float | None = None) -> None:
        self.plazos.append(downloads.COMPACT_CHECK_S if plazo is None
                           else plazo)
        self.wake, self.seguir = wake, asyncio.Event()
        esperas = [asyncio.ensure_future(e.wait())
                   for e in (wake, self.seguir)]
        await asyncio.wait(esperas, return_when=asyncio.FIRST_COMPLETED)
        for espera in esperas:
            espera.cancel()
        self.wake = self.seguir = None

    async def quieto(self) -> None:
        """El vigilante termino, o duerme sin ningun aviso por atender."""
        async def esperar() -> None:
            while not (downloads._COMPACTOR.done() or (
                    self.wake is not None and not self.wake.is_set()
                    and not self.seguir.is_set())):
                await asyncio.sleep(0.001)

        await asyncio.wait_for(esperar(), 5)

    async def seguir_una_vez(self) -> None:
        """Pasa la espera en curso y aguarda la revision siguiente."""
        await self.quieto()
        if self.seguir is not None:
            self.seguir.set()
        await self.quieto()


@pytest.fixture
def drive(ytdlp, monkeypatch, tmp_path):
    """Drive activo con reloj falso, subidas del indice anotadas y la espera
    del vigilante bajo control."""
    from backend.app.storage import set_storage

    fake, reloj = FakeDrive(), _Reloj()
    client = httpx.Client(transport=httpx.MockTransport(fake))
    storage = DriveStorage(_FakeTokens(), client, "A", clock=reloj,
                           journal_dir=tmp_path / "data")
    subidas: list[list[str]] = []
    real = storage._store_small

    def store(name, data, ref=None):
        out = real(name, data, ref)
        if name.startswith("index-"):
            subidas.append(sorted(LibraryIndex.from_bytes(data).entries))
        return out

    monkeypatch.setattr(storage, "_store_small", store)
    set_storage(storage)
    pausa = _Pausa()
    monkeypatch.setattr(downloads, "_compact_wait", pausa, raising=False)
    monkeypatch.setattr(downloads, "_save", lambda: None)
    return types.SimpleNamespace(fake=fake, reloj=reloj, storage=storage,
                                 subidas=subidas, pausa=pausa)


def _en_otro_dispositivo(fake: FakeDrive, tmp_path: Path) -> list[str]:
    otro = _storage(fake, tmp_path / "otro", "B")
    return sorted(f.key for f in otro.list())


def _encolar_pistas(numeros, group: dict | None = None) -> list[str]:
    return [downloads.enqueue([{
        "source": "ytdlp",
        "track": Track(source="ytdlp", source_id=f"s{i}", title=f"suelta{i}",
                       artist="A", extra=dict(_numb().extra)).to_dict(),
        "fmt": "original", "media": "audio", "key_base": f"A/suelta{i}",
    }], group=group)[0]["id"] for i in numeros]


async def _bajar(ids: list[str]) -> None:
    """Corre a mano items encolados sin loop (la cola sigue ocupada)."""
    for item_id in ids:
        await downloads._worker(item_id)
        assert downloads.get_item(item_id)["status"] == "done"


async def _sueltas(numeros) -> None:
    """Cada una se pide con la cola ya libre: `enqueue` agenda su worker."""
    for i in numeros:
        (item_id,) = _encolar_pistas([i])
        workers = [t for t in downloads._BG_TASKS
                   if t is not getattr(downloads, "_COMPACTOR", None)]
        await asyncio.gather(*workers)
        assert downloads.get_item(item_id)["status"] == "done"


_SUELTAS = [f"A/A - suelta{i}.m4a" for i in range(3)]


@pytest.mark.parametrize("como", ["plazo", "cierre"])
def test_tres_descargas_sueltas_suben_el_indice_una_vez_como_mucho(
        como, drive, tmp_path):
    async def correr():
        await _sueltas(range(3))
        assert len(drive.subidas) <= 1, "una subida del indice por descarga"
        await drive.pausa.quieto()
        assert drive.subidas == []
        if como == "plazo":
            drive.reloj.now += COMPACT_AGE_S
            await drive.pausa.seguir_una_vez()
            assert downloads._COMPACTOR.done(), "sin pendientes no vigila"
        else:
            await asyncio.to_thread(drive.storage.flush_all)

    asyncio.run(correr())

    assert drive.subidas == [_SUELTAS]
    assert drive.storage.journal_stats()["pending"] == 0
    assert _en_otro_dispositivo(drive.fake, tmp_path) == _SUELTAS


def test_con_la_app_abierta_rato_tres_sueltas_suben_una_vez_como_mucho(drive):
    drive.storage.list()
    drive.reloj.now += COMPACT_AGE_S * 2  # el plazo cuenta desde el pendiente

    async def correr():
        await _sueltas([0])
        await drive.pausa.quieto()
        assert drive.subidas == []
        await _sueltas([1, 2])
        drive.reloj.now += COMPACT_AGE_S
        await drive.pausa.seguir_una_vez()

    asyncio.run(correr())

    assert drive.subidas == [_SUELTAS]


@pytest.mark.parametrize("error", ["cuenta", "biblioteca"])
def test_una_descarga_cortada_por_cambio_de_cuenta_se_reintenta_sola(
        error, drive, monkeypatch):
    from backend.app.cloud.base import LibraryChanged
    from backend.app.cloud.tokens import AccountChanged
    real = drive.storage.put_files
    tipo = AccountChanged if error == "cuenta" else LibraryChanged
    fallos = [tipo("cambio la cuenta")]

    def put_files(items, **kw):
        if fallos:
            raise fallos.pop()
        return real(items, **kw)

    monkeypatch.setattr(drive.storage, "put_files", put_files)

    async def correr():
        (item_id,) = _encolar_pistas([0])
        while downloads._BG_TASKS - {downloads._COMPACTOR}:
            await asyncio.gather(
                *(downloads._BG_TASKS - {downloads._COMPACTOR}))
        assert downloads.get_item(item_id)["status"] == "done"
        # Terminada, su cuenta de reintentos no sigue para otra vez.
        assert item_id not in downloads._REQUEUED

    asyncio.run(correr())


def _cortada_por_la_cuenta(drive, monkeypatch, al_fallar=None) -> list[str]:
    """`put_files` siempre falla por cambio de cuenta (antes corre `al_fallar`);
    anota los reencolados."""
    from backend.app.cloud.tokens import AccountChanged

    def put_files(items, **kw):
        if al_fallar is not None:
            al_fallar()
        raise AccountChanged("cambio la cuenta")

    monkeypatch.setattr(drive.storage, "put_files", put_files)
    reencolados: list[str] = []
    real = downloads.retry

    def retry(item_id):
        reencolados.append(item_id)
        return real(item_id)

    monkeypatch.setattr(downloads, "retry", retry)
    return reencolados


def test_si_el_reencolado_falla_el_grupo_cierra_su_tanda(drive, monkeypatch):
    ids: list[str] = []

    def limpiar() -> None:
        # El usuario limpio la lista justo cuando fallaba.
        with downloads._LOCK:
            downloads._QUEUE.pop(ids[0])

    reencolados = _cortada_por_la_cuenta(drive, monkeypatch, limpiar)
    ids += _encolar_pistas([0], group={"id": "g1"})
    (item_id,) = ids
    avisos: list[bool] = []
    monkeypatch.setattr(downloads, "compact_when_due",
                        lambda **kw: avisos.append(True))

    async def correr():
        await downloads._worker(item_id)

    asyncio.run(correr())

    assert reencolados == [item_id]
    assert downloads._BATCHES == {}
    assert avisos


def test_lo_cancelado_mientras_fallaba_no_se_reencola(drive, monkeypatch):
    from backend.app import ytdlp_source as ys
    fallo: list[bool] = []
    reencolados = _cortada_por_la_cuenta(drive, monkeypatch,
                                         lambda: fallo.append(True))
    (item_id,) = _encolar_pistas([0])
    real = ys.get_job
    cancelado: list[bool] = []

    def get_job(job_id):
        # Entre ver que no estaba cancelada y marcarla en error: la segunda
        # consulta tras el fallo (la primera es la del propio job).
        if fallo and not cancelado and len(fallo) == 2:
            cancelado.append(True)
            downloads.cancel(item_id)
        if fallo:
            fallo.append(True)
        return real(job_id)

    monkeypatch.setattr(ys, "get_job", get_job)

    async def correr():
        await downloads._worker(item_id)

    asyncio.run(correr())

    assert cancelado and reencolados == []
    assert downloads.get_item(item_id)["status"] == "cancelled"


@pytest.mark.parametrize("error", ["cuenta", "red"])
def test_cancelada_mientras_sube_sigue_cancelada_si_la_subida_falla(
        drive, monkeypatch, error):
    from backend.app.cloud.tokens import AccountChanged
    ids: list[str] = []

    def put_files(items, **kw):
        downloads.cancel(ids[0])  # el usuario cancela durante la subida
        if error == "cuenta":
            raise AccountChanged("cambio la cuenta")
        raise RuntimeError("sin red al subir")

    monkeypatch.setattr(drive.storage, "put_files", put_files)
    ids += _encolar_pistas([0])

    asyncio.run(downloads._worker(ids[0]))

    assert downloads.get_item(ids[0])["status"] == "cancelled"


def test_si_falla_la_subida_el_item_queda_en_error(drive, monkeypatch):
    def put_files(items, **kw):
        raise RuntimeError("sin red al subir")

    monkeypatch.setattr(drive.storage, "put_files", put_files)
    (item_id,) = _encolar_pistas([0])

    async def correr():
        await downloads._worker(item_id)

    asyncio.run(correr())

    assert downloads.get_item(item_id)["status"] == "error"


def test_si_no_se_puede_abrir_la_tanda_la_descarga_queda_en_error(
        drive, monkeypatch):
    from backend.app import ytdlp_source as ys

    def sin_tanda(group_id):
        raise RuntimeError("sin almacenamiento")

    monkeypatch.setattr(downloads, "_group_batch_enter", sin_tanda)
    (item_id,) = _encolar_pistas([0], group={"id": "g1"})

    async def correr():
        await downloads._worker(item_id)

    asyncio.run(correr())

    item = downloads.get_item(item_id)
    assert (item["status"], item["error"]) == ("error", "sin almacenamiento")
    assert ys.get_job(item_id)["status"] == "error"
    assert item_id not in downloads._CANCELS
    assert downloads._DONE[item_id].is_set()


def test_una_racha_larga_compacta_sin_esperar_a_la_cola_libre(
        drive, monkeypatch):
    drive.storage.list()  # ya con el diario de su biblioteca
    monkeypatch.setattr(drive.storage._journal, "_compact_entries", 2)
    ids = _encolar_pistas(range(3))

    async def correr():
        await _bajar(ids[:2])  # la tercera sigue en cola
        await drive.pausa.quieto()
        assert drive.subidas == [_SUELTAS[:2]]

    asyncio.run(correr())


@pytest.mark.parametrize("tope,subidas", [(10, [3]), (1, [2, 3])],
                         ids=["una-al-cerrar", "atraso-grande"])
def test_un_grupo_sube_al_cerrar_salvo_que_el_diario_crezca_demasiado(
        tope, subidas, drive, monkeypatch):
    drive.storage.list()
    monkeypatch.setattr(drive.storage._journal, "_compact_entries", 2)
    monkeypatch.setattr(downloads, "BATCH_BACKLOG_FACTOR", tope,
                        raising=False)
    ids = _encolar_pistas(range(3), group={"id": "g1"})

    async def correr():
        # La tanda sigue abierta entre pistas, como con workers en paralelo.
        tanda = downloads._group_batch_enter("g1")
        await _bajar(ids[:2])
        await drive.pausa.quieto()
        await _bajar(ids[2:])
        downloads._group_batch_exit(tanda)

    asyncio.run(correr())

    assert [len(s) for s in drive.subidas] == subidas
    assert drive.storage.journal_stats()["pending"] == 0


def test_lo_que_dejo_el_proceso_anterior_se_compacta_al_arrancar(
        drive, tmp_path):
    """En Android el sistema mata el proceso sin pasar por el cierre."""
    anterior = _storage(drive.fake, tmp_path)  # mismo diario y dispositivo
    anterior.put_files(
        [("A/x.mp3", _origen(tmp_path, "A/x.mp3", b"x"))], journal=True)

    async def correr():
        await downloads.load_async()
        await drive.pausa.quieto()
        assert drive.subidas == [], "no compite con el arranque"
        await drive.pausa.seguir_una_vez()

    asyncio.run(correr())

    assert drive.subidas == [["A/x.mp3"]]
    assert _en_otro_dispositivo(drive.fake, tmp_path) == ["A/x.mp3"]


def test_arrancar_sin_nada_pendiente_no_lee_ni_sube_nada(drive):
    async def correr():
        await downloads.load_async()
        await drive.pausa.quieto()
        await drive.pausa.seguir_una_vez()
        assert downloads._COMPACTOR.done()

    asyncio.run(correr())

    assert drive.fake.calls == []


def test_una_compactacion_fallida_se_reintenta(drive, monkeypatch):
    real = drive.storage._store_small
    caida = [True]

    def store(name, data, ref=None):
        if name.startswith("index-") and caida:
            caida.pop()
            raise httpx.ConnectError("sin red")
        return real(name, data, ref)

    monkeypatch.setattr(drive.storage, "_store_small", store)

    async def correr():
        await _sueltas([0])
        await drive.pausa.quieto()
        drive.reloj.now += COMPACT_AGE_S
        await drive.pausa.seguir_una_vez()
        assert not caida and drive.subidas == []
        await drive.pausa.seguir_una_vez()

    asyncio.run(correr())

    assert drive.subidas == [_SUELTAS[:1]]


@pytest.mark.parametrize("fallo", ["sin-red", "diario-bloqueado"])
def test_si_compactar_no_avanza_el_vigilante_espera_cada_vez_mas(
        fallo, drive, monkeypatch, tmp_path, caplog):
    drive.storage.list()
    monkeypatch.setattr(drive.storage._journal, "_compact_entries", 1)
    drive.storage.put_files(
        [("A/x.mp3", _origen(tmp_path, "A/x.mp3", b"x"))], journal=True)
    intentos: list[str] = []
    real = drive.storage._store_small

    def sin_red(name, data, ref=None):
        if name.startswith("index-"):
            intentos.append(name)
            raise httpx.ConnectError("sin red")
        return real(name, data, ref)

    def bloqueado(data):
        raise PermissionError("archivo en uso")

    if fallo == "sin-red":
        monkeypatch.setattr(drive.storage, "_store_small", sin_red)
    else:
        monkeypatch.setattr(drive.storage._journal, "_replace", bloqueado)

    async def correr():
        downloads.compact_when_due()
        await drive.pausa.quieto()
        for _ in range(5):
            await drive.pausa.seguir_una_vez()

    asyncio.run(correr())

    assert drive.pausa.plazos == [60, 120, 240, 480, 600, 600]
    assert len(intentos or drive.subidas) == 6
    avisos = [r for r in caplog.records
              if "no se pudo compactar el diario del indice" in r.getMessage()]
    assert len(avisos) == 1


def test_al_volver_a_avanzar_la_espera_vuelve_a_la_normal(drive, monkeypatch):
    caida = httpx.ConnectError("sin red")
    revisiones = [caida, caida, True, caida, False]

    def revisar(leftover=False):
        resultado = revisiones.pop(0)
        if isinstance(resultado, Exception):
            raise resultado
        return resultado

    monkeypatch.setattr(downloads, "_compact_if_due", revisar)

    async def correr():
        downloads.compact_when_due()
        await drive.pausa.quieto()
        while not downloads._COMPACTOR.done():
            await drive.pausa.seguir_una_vez()

    asyncio.run(correr())

    assert drive.pausa.plazos == [60, 120, 30, 60]


def test_lo_anotado_durante_la_subida_no_cuenta_como_atasco(
        drive, monkeypatch, tmp_path):
    drive.storage.list()
    monkeypatch.setattr(drive.storage._journal, "_compact_entries", 1)

    def anotar(key: str) -> None:
        drive.storage.put_files(
            [(key, _origen(tmp_path, key, b"x"))], journal=True)

    anotar("A/x.mp3")
    real = drive.storage._store_small

    def store(name, data, ref=None):
        if name.startswith("index-"):
            anotar("A/durante.mp3")  # otra descarga termina mientras sube
        return real(name, data, ref)

    monkeypatch.setattr(drive.storage, "_store_small", store)

    assert downloads._compact_if_due() is True
    assert drive.subidas == [["A/x.mp3"]]
    assert drive.storage.journal_stats()["pending"] == 1


def _siempre_falla(monkeypatch) -> list[bool]:
    """`_compact_if_due` sin red: anota cada revision."""
    revisiones: list[bool] = []

    def revisar(leftover=False):
        revisiones.append(leftover)
        raise httpx.ConnectError("sin red")

    monkeypatch.setattr(downloads, "_compact_if_due", revisar)
    return revisiones


async def _informar(*informes: dict) -> None:
    """POST /api/downloads/network en este mismo event loop."""
    from backend.app import main as main_mod
    transporte = httpx.ASGITransport(app=main_mod.create_app())
    async with httpx.AsyncClient(transport=transporte,
                                 base_url="http://testserver") as c:
        for informe in informes:
            r = await c.post("/api/downloads/network", json=informe)
            assert r.status_code == 200


_WIFI = {"type": "wifi", "online": True}


@pytest.mark.parametrize("antes,despues", [
    ({"type": "none", "online": False}, _WIFI),
    ({"online": False}, {"online": True}),
    (_WIFI, {"type": "cellular", "online": True}),
], ids=["vuelve-la-red", "vuelve-sin-tipo", "cambia-de-red"])
def test_al_volver_la_red_se_revisa_ya_y_la_espera_vuelve_a_empezar(
        antes, despues, drive, monkeypatch):
    revisiones = _siempre_falla(monkeypatch)

    async def correr():
        await _informar(antes)
        downloads.compact_when_due()
        await drive.pausa.quieto()
        await drive.pausa.seguir_una_vez()
        await drive.pausa.seguir_una_vez()
        await _informar(despues)
        await drive.pausa.quieto()

    asyncio.run(correr())

    assert len(revisiones) == 4
    assert drive.pausa.plazos == [60, 120, 240, 60]


@pytest.mark.parametrize("informes", [
    [_WIFI], [_WIFI, _WIFI], [_WIFI, {"type": "none", "online": False}],
], ids=["primero", "repetido", "se-va-la-red"])
def test_un_informe_sin_red_nueva_no_corta_la_espera(
        informes, drive, monkeypatch):
    """Android informa a cada cambio de senal, y el primero llega al arrancar."""
    revisiones = _siempre_falla(monkeypatch)

    async def correr():
        await _informar(*informes[:-1])
        downloads.compact_when_due()
        await drive.pausa.quieto()
        await _informar(informes[-1])
        await drive.pausa.quieto()

    asyncio.run(correr())

    assert len(revisiones) == 1


def test_el_fin_de_una_descarga_no_corta_una_racha_de_fallos(
        drive, monkeypatch):
    revisiones = _siempre_falla(monkeypatch)

    async def correr():
        downloads.compact_when_due()
        await drive.pausa.quieto()
        downloads.compact_when_due()
        downloads.compact_when_due()
        await drive.pausa.quieto()
        assert len(revisiones) == 1
        await drive.pausa.seguir_una_vez()

    asyncio.run(correr())

    assert len(revisiones) == 2
    assert drive.pausa.plazos == [60, 120]


def test_una_descarga_que_termina_durante_un_fallo_no_reintenta_en_el_acto(
        drive, monkeypatch):
    revisiones: list[bool] = []

    async def correr():
        loop = asyncio.get_running_loop()

        def revisar(leftover=False):
            revisiones.append(leftover)
            loop.call_soon_threadsafe(downloads.compact_when_due)
            time.sleep(0.05)  # el aviso llega antes de que falle
            raise httpx.ConnectError("sin red")

        monkeypatch.setattr(downloads, "_compact_if_due", revisar)
        downloads.compact_when_due()
        while not revisiones:
            await asyncio.sleep(0.001)
        await asyncio.sleep(0.2)
        await drive.pausa.quieto()

    asyncio.run(correr())

    assert len(revisiones) == 1


def test_sin_fallos_el_fin_de_una_descarga_adelanta_la_revision(
        drive, monkeypatch):
    revisiones: list[bool] = []

    def revisar(leftover=False):
        revisiones.append(leftover)
        return True

    monkeypatch.setattr(downloads, "_compact_if_due", revisar)

    async def correr():
        downloads.compact_when_due()
        await drive.pausa.quieto()
        downloads.compact_when_due()
        await drive.pausa.quieto()

    asyncio.run(correr())

    assert len(revisiones) == 2


def test_un_cambio_de_cuenta_corta_la_espera_larga(monkeypatch):
    downloads.reset_for_tests()
    monkeypatch.setattr(downloads, "COMPACT_CHECK_S", 1000.0)
    revisiones: list[bool] = []

    def revisar(leftover=False):
        revisiones.append(leftover)
        if len(revisiones) == 1:
            raise httpx.ConnectError("sin red")
        return False

    monkeypatch.setattr(downloads, "_compact_if_due", revisar)

    async def correr():
        downloads.compact_when_due()
        while not revisiones:
            await asyncio.sleep(0.001)
        await asyncio.sleep(0.05)  # ya durmiendo
        downloads.compact_when_due(leftover=True)
        await asyncio.wait_for(downloads._COMPACTOR, 5)

    asyncio.run(correr())

    assert len(revisiones) == 2


def test_un_cambio_que_llega_durante_la_revision_no_queda_sin_vigilar(
        drive, monkeypatch, tmp_path):
    real = downloads._compact_if_due
    revisiones: list[bool] = []

    async def correr():
        loop = asyncio.get_running_loop()

        def revisar(*args):
            queda = real(*args)
            if not revisiones:
                drive.storage.put_files(
                    [("A/x.mp3", _origen(tmp_path, "A/x.mp3", b"x"))],
                    journal=True)
                loop.call_soon_threadsafe(downloads.compact_when_due)
            revisiones.append(queda)
            return queda

        monkeypatch.setattr(downloads, "_compact_if_due", revisar)
        downloads.compact_when_due()
        await drive.pausa.quieto()
        assert revisiones == [False, True]
        assert not downloads._COMPACTOR.done()

    asyncio.run(correr())


def test_la_descarga_directa_pasa_por_el_diario(drive, monkeypatch, tmp_path):
    from backend.app import downloader as dl

    async def bajar(url, dest, progress=None):
        dest.write_bytes(b"OggS" + b"\x00" * 60)
        return dest

    monkeypatch.setattr(dl, "_download_to", bajar)

    async def correr():
        claves = []
        for i in range(3):
            pista = Track(source="archive", source_id=str(i), title=f"Tono{i}",
                          artist="Phish",
                          audio_url="https://example.org/tono.ogg")
            claves.append((await dl.download_track(pista))["key"])
        assert drive.subidas == [], "una subida del indice por descarga"
        await drive.pausa.quieto()
        assert drive.storage.journal_stats()["pending"] == 3
        drive.reloj.now += COMPACT_AGE_S
        await drive.pausa.seguir_una_vez()
        return claves

    claves = asyncio.run(correr())

    assert drive.subidas == [claves]
    assert _en_otro_dispositivo(drive.fake, tmp_path) == claves


def test_descarga_directa_cancelada_al_subir_a_drive_no_deja_nada(
        drive, monkeypatch, tmp_path):
    """Hallazgo 2 en Drive: cancelar durante la subida de una directa corta
    de verdad (papelera para lo nuevo) en vez de publicar y cancelar.

    Antes `download_track` pasaba un `on_bytes` vacío: la subida terminaba,
    el archivo quedaba en Drive y la comprobación posterior cerraba el
    item como cancelado, sin enlazar ni indexar para el usuario.
    """
    from backend.app import downloader as dl

    cancel = threading.Event()

    async def falso(url, dest, cancel=None, on_progress=None):
        dest.write_bytes(b"OggS" + b"\x00" * 60)
        return dest

    monkeypatch.setattr(dl, "_download_to", falso)
    real_upload = drive.storage._upload

    def subir(key, *args):
        out = real_upload(key, *args)
        cancel.set()  # cancela justo cuando la subida ya llegó a Drive
        return out

    monkeypatch.setattr(drive.storage, "_upload", subir)
    pista = Track(source="archive", source_id="x", title="Tono",
                  artist="Prueba", audio_url="https://example.org/tono.ogg")
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(dl.download_track(pista, "original", cancel=cancel))
    assert list(drive.storage.list()) == []
    assert drive.storage.journal_stats()["pending"] == 0


def test_la_miniatura_de_video_pasa_por_el_diario(drive, monkeypatch, tmp_path):
    from backend.app import ytdlp_source as ys
    cliente = httpx.AsyncClient
    imagen = httpx.MockTransport(
        lambda _r: httpx.Response(200, content=b"\xff\xd8\xff\xe0"))
    monkeypatch.setattr(httpx, "AsyncClient",
                        lambda **kw: cliente(transport=imagen, **kw))

    assert asyncio.run(
        ys.fetch_thumb("abc", "A/v.mp4", tmp_path)) == "A/v.jpg"
    assert drive.subidas == []
    assert drive.storage.journal_stats()["pending"] == 1

    drive.storage.compact_index_journal()

    assert drive.subidas == [["A/v.jpg"]]
    assert _en_otro_dispositivo(drive.fake, tmp_path) == ["A/v.jpg"]
