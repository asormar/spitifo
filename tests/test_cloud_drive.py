"""Tests OFFLINE de `DriveStorage` sobre el Drive falso (`tests/fake_drive.py`).

Nada sale a internet: todo pasa por `httpx.MockTransport`. Cubren el indice
compartido entre dispositivos, la cache, el path resumable y los modos de fallo
de la seccion 8 de la ADR 0002.
"""
from __future__ import annotations

import os
import threading
import time

import httpx
import pytest

from backend.app.cloud.base import upload_ranges
from backend.app.cloud.cache import AudioCache
from backend.app.cloud.drive import INDEX_TTL, DriveStorage, QuotaExceeded
from backend.app.cloud.oauth import Provider
from backend.app.cloud.tokens import (
    PlainProtector,
    ReconnectRequired,
    StoredTokenSource,
    TokenStore,
)
from fake_drive import FakeDrive


class TrackingTokens:
    """`TokenSource` de prueba: rota el token cuando lo invalidan."""

    def __init__(self) -> None:
        self.issued = 0
        self.invalidated = 0

    def access_token(self) -> str:
        self.issued += 1
        return f"token-{self.issued}"

    def invalidate(self) -> None:
        self.invalidated += 1


def _provider() -> Provider:
    return Provider(name="google", authorize_url="https://a",
                    token_url="https://t", client_id="c",
                    client_secret=None, scopes=())


def _storage(fake, tmp_path, device_id="devA", *, clock=None, cache=None,
             tokens=None, sleep=None) -> DriveStorage:
    client = httpx.Client(transport=httpx.MockTransport(fake))
    kwargs: dict = {}
    if clock is not None:
        kwargs["clock"] = clock
    if sleep is not None:
        kwargs["sleep"] = sleep
    return DriveStorage(tokens or TrackingTokens(), client, device_id,
                        cache=cache, **kwargs)


def _put(storage, tmp_path, key, data) -> str:
    src = tmp_path / f"src-{os.urandom(4).hex()}.mp3"
    src.write_bytes(data)
    storage.put_file(key, src)
    return key


def _cache(tmp_path, name="cache") -> AudioCache:
    return AudioCache(tmp_path / name, budget_bytes=1 << 30)


# ------------------------------------------------------------------- el indice
def test_stat_no_golpea_la_red_con_el_indice_fresco(tmp_path):
    fake = FakeDrive()
    storage = _storage(fake, tmp_path)
    key = _put(storage, tmp_path, "A/x.mp3", b"0123456789")

    fake.reset_calls()
    f = storage.stat(key)
    assert f.size == 10
    assert fake.calls == []


def test_el_indice_se_relee_despues_del_ttl(tmp_path):
    fake = FakeDrive()
    now = [1000.0]
    storage = _storage(fake, tmp_path, clock=lambda: now[0])
    key = _put(storage, tmp_path, "A/x.mp3", b"0123456789")

    fake.reset_calls()
    storage.stat(key)
    assert fake.calls == []

    now[0] += INDEX_TTL + 1
    storage.stat(key)
    assert fake.calls == [], "stat de una clave conocida nunca espera a la red"

    storage.list()
    assert fake.calls, "pasado el TTL, list() relee index-*.json"


def test_dos_dispositivos_merge_tombstone_y_republicacion(tmp_path):
    fake = FakeDrive()
    now = [1000.0]
    a = _storage(fake, tmp_path, "A", clock=lambda: now[0])
    b = _storage(fake, tmp_path, "B", clock=lambda: now[0])
    key = _put(a, tmp_path, "A/A - tema.mp3", b"original")

    now[0] += INDEX_TTL + 1
    assert [f.key for f in b.list()] == [key]  # B ve lo de A tras recargar

    b.delete(key)
    now[0] += INDEX_TTL + 1
    assert a.list() == []  # el tombstone de B gana
    with pytest.raises(FileNotFoundError):
        a.stat(key)

    now[0] += INDEX_TTL + 1
    _put(a, tmp_path, key, b"nuevo!")
    now[0] += INDEX_TTL + 1
    assert [f.key for f in b.list()] == [key]  # A lo volvio a publicar
    assert b.stat(key).size == 6


def test_put_sobre_la_misma_clave_actualiza_en_sitio(tmp_path):
    fake = FakeDrive()
    storage = _storage(fake, tmp_path, cache=None)
    src1 = tmp_path / "a.mp3"
    src1.write_bytes(b"aaaa")
    first = storage.put_file("A/x.mp3", src1)
    src2 = tmp_path / "b.mp3"
    src2.write_bytes(b"bb")
    second = storage.put_file("A/x.mp3", src2)

    assert second.etag != first.etag
    assert storage.stat("A/x.mp3").size == 2
    copias = [f for f in fake.files.values() if f["name"] == "x.mp3"]
    assert len(copias) == 1


def test_archivo_grande_usa_resumable_y_los_bytes_coinciden(tmp_path):
    fake = FakeDrive()
    storage = _storage(fake, tmp_path, cache=None)
    data = os.urandom(9 * 1024 * 1024 + 7)
    key = _put(storage, tmp_path, "A/grande.m4a", data)

    assert fake.resumable_sessions >= 1
    assert fake.resumable_puts >= 2  # mas de un chunk de 8 MiB: hubo un 308

    reader = _storage(fake, tmp_path, "reader", cache=None)
    assert b"".join(reader.open_range(key)) == data


# --------------------------------------------------------------------- cache
def test_open_range_desde_la_cache_no_golpea_la_red(tmp_path):
    fake = FakeDrive()
    cache = _cache(tmp_path)
    storage = _storage(fake, tmp_path, cache=cache)
    data = bytes(range(256)) * 8
    key = _put(storage, tmp_path, "A/x.mp3", data)

    fake.reset_calls()
    assert b"".join(storage.open_range(key)) == data
    assert b"".join(storage.open_range(key, 10, 20)) == data[10:21]
    assert fake.calls == []


# --------------------------------------------------------------------- fallos
def test_401_invalida_el_token_y_reintenta_una_vez(tmp_path):
    fake = FakeDrive()
    fake.fail_401 = 1
    tokens = TrackingTokens()
    storage = _storage(fake, tmp_path, tokens=tokens)

    assert list(storage.list()) == []
    assert tokens.invalidated == 1
    # Los dos primeros GET son el original (401) y el reintento.
    assert fake.calls[:2] == [("GET", "/drive/v3/files"),
                              ("GET", "/drive/v3/files")]


def test_429_respeta_retry_after_y_reintenta(tmp_path):
    fake = FakeDrive()
    fake.fail_429 = 1
    fake.retry_after = "2"
    slept: list[float] = []
    storage = _storage(fake, tmp_path, sleep=slept.append)

    list(storage.list())
    assert slept == [2.0]


def test_cuota_llena_levanta_quota_exceeded(tmp_path):
    fake = FakeDrive()
    fake.quota = True
    storage = _storage(fake, tmp_path)

    with pytest.raises(QuotaExceeded):
        list(storage.list())


def test_sin_tokens_guardados_pide_reconectar(tmp_path):
    fake = FakeDrive()
    store = TokenStore(tmp_path / "tokens", PlainProtector())
    client = httpx.Client(transport=httpx.MockTransport(fake))
    source = StoredTokenSource(_provider(), store, "google", client)
    storage = DriveStorage(source, client, "devA", sleep=lambda _s: None)

    with pytest.raises(ReconnectRequired):
        list(storage.list())


# ------------------------------------------------------------------ varios
def test_default_device_id_es_estable(tmp_path):
    from backend.app.cloud.drive import default_device_id

    data_dir = tmp_path / "data"
    first = default_device_id(data_dir)
    assert first == default_device_id(data_dir)
    assert (data_dir / "device_id").read_text("utf-8").strip() == first


def test_un_indice_propio_ilegible_no_se_pisa(tmp_path):
    fake = FakeDrive()
    now = [1000.0]
    a = _storage(fake, tmp_path, "A", clock=lambda: now[0])
    _put(a, tmp_path, "A/uno.mp3", b"1")
    own = next(f for f in fake.files.values() if f["name"] == "index-A.json")
    antes = own["data"]
    own["data"] = b"{roto"  # p.ej. un corte a mitad de la descarga

    otro = _storage(fake, tmp_path, "A", clock=lambda: now[0])
    with pytest.raises(RuntimeError):
        _put(otro, tmp_path, "A/dos.mp3", b"2")
    assert own["data"] == b"{roto", "no puede reemplazarlo por un indice casi vacio"
    own["data"] = antes


def test_reemplazar_despinea_la_revision_vieja(tmp_path):
    fake = FakeDrive()
    cache = _cache(tmp_path)
    storage = _storage(fake, tmp_path, cache=cache)
    key = _put(storage, tmp_path, "A/x.mp3", b"v1")
    vieja = storage.stat(key).etag
    _put(storage, tmp_path, key, b"v2-mas-largo")
    remote_id = storage._entry(key).remote_id
    assert cache._index[cache._key(remote_id, vieja)]["pinned"] is False


def test_quota_suma_lo_de_spitifo_y_se_cachea(tmp_path):
    fake = FakeDrive()
    fake.extra_usage = 1000
    now = [1000.0]
    storage = _storage(fake, tmp_path, clock=lambda: now[0])
    _put(storage, tmp_path, "A/x.mp3", b"0123456789")
    _put(storage, tmp_path, "A/notas.txt", b"no es audio")

    q = storage.quota()
    assert q["limit"] == 15 * 1024 ** 3
    assert q["app"] == 10  # solo audio vivo del indice
    assert q["usage"] >= 1010

    fake.reset_calls()
    storage.quota()
    assert fake.calls == [], "dentro del TTL no vuelve a preguntar"


# --------------------------------------------------------------- troceo subida
def test_upload_ranges_cubre_todo_el_archivo():
    assert upload_ranges(10, 4) == [(0, 3), (4, 7), (8, 9)]
    assert upload_ranges(8, 4) == [(0, 3), (4, 7)]
    assert upload_ranges(0, 4) == []


def test_upload_ranges_chunk_invalido():
    with pytest.raises(ValueError):
        upload_ranges(10, 0)


# ------------------------------------------- archivos chicos de mas de 5 MB
def test_un_archivo_chico_de_mas_de_5mb_sube_resumable_al_crear_y_al_reemplazar(tmp_path):
    """El libro de guardadas con miles de canciones importadas pasa de 5 MB:
    `uploadType=media` y `multipart` solo valen hasta ahi (Drive)."""
    from backend.app.cloud.drive import MULTIPART_LIMIT
    fake = FakeDrive()
    storage = _storage(fake, tmp_path, cache=None)
    big1 = os.urandom(MULTIPART_LIMIT + 1234)
    ref = storage._store_small("library-devA.json", big1)
    assert fake.resumable_sessions == 1                       # crear
    assert storage._read_file(ref) == big1
    big2 = os.urandom(MULTIPART_LIMIT * 2 + 7)
    assert storage._store_small("library-devA.json", big2, ref) == ref
    assert fake.resumable_sessions == 2                       # reemplazar
    assert storage._read_file(ref) == big2


def test_un_archivo_chico_de_hasta_5mb_sigue_siendo_una_sola_peticion(tmp_path):
    from backend.app.cloud.drive import MULTIPART_LIMIT
    fake = FakeDrive()
    storage = _storage(fake, tmp_path, cache=None)
    ref = storage._store_small("library-devA.json", b"a" * MULTIPART_LIMIT)
    storage._store_small("library-devA.json", b"b" * 10, ref)
    assert fake.resumable_sessions == 0
    assert storage._read_file(ref) == b"b" * 10


def test_load_own_saved_solo_trae_el_archivo_propio(tmp_path):
    """Con nube `load_saved` mezcla los dispositivos; el trabajo ajeno no se
    puede guardar, asi que quien completa mira solo lo propio."""
    import time
    from backend.app.saved import SavedBook, SavedSong
    fake = FakeDrive()
    a = _storage(fake, tmp_path, "devA", cache=None)
    b = _storage(fake, tmp_path, "devB", cache=None)

    def song(sid):
        now = time.time()
        return SavedSong(id=sid, title="T", artist="A", album=None, duration=None,
                         artwork_url=None, source="import", source_id=sid[4:], itunes={},
                         file_key=None, added_at=now, updated_at=now,
                         imp={"batch": "b1", "svc": "spotify", "meta": "pending",
                              "src": "pending"})

    a.save_saved(lambda bk: bk.upsert(song("imp:" + "a" * 20)))
    b.save_saved(lambda bk: bk.upsert(song("imp:" + "b" * 20)))
    b.load_saved(force=True)
    assert set(b.load_saved().songs) == {"imp:" + "a" * 20, "imp:" + "b" * 20}
    assert set(b.load_own_saved().songs) == {"imp:" + "b" * 20}
    assert isinstance(b.load_own_saved(), SavedBook)
    assert b.costly_writes is True


# ----------------------------------------- leer mientras se relee el indice
class RefreshInFlight:
    """`list()` en otro hilo, parado en su primer `files.list` hasta
    `finish()`: el indice queda con su lock tomado y "la red" sin contestar."""

    def __init__(self, fake, storage) -> None:
        self.entered, self.release = threading.Event(), threading.Event()
        self.error: BaseException | None = None
        self.fail: BaseException | None = None

        def gate(_q):
            if not self.entered.is_set():
                self.entered.set()
                assert self.release.wait(10)
                if self.fail is not None:
                    raise self.fail

        fake.on_list = gate
        storage._index_at = storage._small_warm_at = float("-inf")

        def run():
            try:
                storage.list()
            except BaseException as exc:
                self.error = exc

        self.thread = threading.Thread(target=run, daemon=True)
        self.thread.start()
        assert self.entered.wait(5)

    def finish(self) -> None:
        self.release.set()
        self.thread.join(10)
        assert not self.thread.is_alive()


class Call:
    """`fn()` en otro hilo, para saber si vuelve o se queda esperando."""

    def __init__(self, fn) -> None:
        self.value = self.error = None

        def run():
            try:
                self.value = fn()
            except BaseException as exc:
                self.error = exc

        self.thread = threading.Thread(target=run, daemon=True)
        self.thread.start()

    def returned(self, wait: float = 5.0) -> bool:
        self.thread.join(wait)
        return not self.thread.is_alive()

    def result(self):
        assert self.returned()
        if self.error is not None:
            raise self.error
        return self.value


def _cached_song(tmp_path, fake, data=b"0123456789"):
    storage = _storage(fake, tmp_path, cache=_cache(tmp_path))
    storage._schedule_silence = lambda key: None
    key = _put(storage, tmp_path, "A/x.mp3", data)
    assert b"".join(storage.open_range(key)) == data
    deadline = time.monotonic() + 5
    while not storage.cache.has(*_token(storage, key)):
        assert time.monotonic() < deadline
        time.sleep(0.01)
    return storage, key


def _token(storage, key):
    entry = storage._index.entries[key]
    return entry.remote_id, entry.revision


def _play(storage, key):
    return Call(lambda: (storage.stat(key).size,
                         b"".join(storage.open_range(key, 2, 5))))


def test_lo_que_ya_esta_en_cache_suena_mientras_se_relee_el_indice(tmp_path):
    fake = FakeDrive()
    storage, key = _cached_song(tmp_path, fake)
    refresh = RefreshInFlight(fake, storage)
    try:
        assert _play(storage, key).result() == (10, b"2345")
        assert refresh.thread.is_alive()
    finally:
        refresh.finish()
    assert refresh.error is None


def test_borrada_o_reemplazada_se_ve_al_terminar_la_relectura(tmp_path):
    fake = FakeDrive()
    storage, key = _cached_song(tmp_path, fake)
    gone = _put(storage, tmp_path, "A/gone.mp3", b"abc")
    other = _storage(fake, tmp_path, "devB")
    _put(other, tmp_path, key, b"new content!")
    other.list()
    other.delete(gone)
    refresh = RefreshInFlight(fake, storage)
    try:
        # La vista anterior, como un instante antes de releer.
        assert storage.stat(key).size == 10
        assert storage.stat(gone).size == 3
    finally:
        refresh.finish()
    assert storage.stat(key).size == 12
    with pytest.raises(FileNotFoundError):
        storage.stat(gone)


def test_una_clave_que_falta_o_esta_borrada_espera_la_relectura(tmp_path):
    fake = FakeDrive()
    storage, key = _cached_song(tmp_path, fake)
    revived = _put(storage, tmp_path, "A/back.mp3", b"abc")
    storage.delete(revived)
    other = _storage(fake, tmp_path, "devB")
    _put(other, tmp_path, "B/new.mp3", b"hello")
    time.sleep(0.05)
    _put(other, tmp_path, revived, b"abcd")
    refresh = RefreshInFlight(fake, storage)
    calls = [Call(lambda: storage.stat("B/new.mp3").size),
             Call(lambda: storage.stat(revived).size)]
    try:
        assert not any(call.returned(0.2) for call in calls)
    finally:
        refresh.finish()
    assert [call.result() for call in calls] == [5, 4]


def test_la_primera_carga_se_espera(tmp_path):
    fake = FakeDrive()
    _put(_storage(fake, tmp_path), tmp_path, "A/x.mp3", b"0123456789")
    storage = _storage(fake, tmp_path)
    refresh = RefreshInFlight(fake, storage)
    first = Call(lambda: storage.stat("A/x.mp3").size)
    try:
        assert not first.returned(0.2)
    finally:
        refresh.finish()
    assert first.result() == 10


def test_una_relectura_que_falla_no_quita_lo_que_se_veia(tmp_path):
    fake = FakeDrive()
    storage, key = _cached_song(tmp_path, fake)
    refresh = RefreshInFlight(fake, storage)
    refresh.fail = httpx.ReadTimeout("red caida")
    try:
        assert _play(storage, key).result() == (10, b"2345")
    finally:
        refresh.finish()
    assert refresh.error is not None
    assert _play(storage, key).result() == (10, b"2345")


def test_carpeta_cambiada_tras_la_relectura_no_queda_nada_de_la_anterior(tmp_path):
    fake = FakeDrive()
    storage, key = _cached_song(tmp_path, fake)
    fake.files[storage._folders[""]]["trashed"] = True
    other = _storage(fake, tmp_path, "devB")
    _put(other, tmp_path, "B/new.mp3", b"hello")
    refresh = RefreshInFlight(fake, storage)
    try:
        assert storage.stat(key).size == 10
    finally:
        refresh.finish()
    assert refresh.error is None
    with pytest.raises(FileNotFoundError):
        storage.stat(key)
    assert storage.stat("B/new.mp3").size == 5


def test_un_indice_invalidado_se_espera(tmp_path):
    """Quien cambia de carpeta pone `_index = None` con el lock tomado: nadie
    puede leer la vista anterior mientras tanto."""
    fake = FakeDrive()
    storage, key = _cached_song(tmp_path, fake)
    held, release = threading.Event(), threading.Event()

    def switch():
        with storage._index_lock:
            storage._index = None
            held.set()
            release.wait(10)

    switching = Call(switch)
    assert held.wait(5)
    play = Call(lambda: storage.stat(key).size)
    try:
        assert not play.returned(0.2)
    finally:
        release.set()
    assert play.result() == 10
    assert switching.returned()


def test_un_adapter_retirado_sigue_contestando_lo_que_veia(tmp_path):
    fake = FakeDrive()
    storage, key = _cached_song(tmp_path, fake)
    refresh = RefreshInFlight(fake, storage)
    try:
        storage.retire(wait=0)
        fake.reset_calls()
        assert _play(storage, key).result() == (10, b"2345")
        assert fake.calls == []
    finally:
        refresh.finish()


def test_subir_sobre_una_clave_espera_la_relectura_en_curso(tmp_path):
    """El que escribe no usa la vista anterior: otro dispositivo pudo
    reemplazar el archivo que se va a pisar."""
    fake = FakeDrive()
    storage, key = _cached_song(tmp_path, fake)
    src = tmp_path / "again.mp3"
    src.write_bytes(b"again")
    refresh = RefreshInFlight(fake, storage)
    fake.reset_calls()
    put = Call(lambda: storage.put_file(key, src))
    try:
        assert not put.returned(0.3)
        assert not [c for c in fake.calls if c[0] != "GET"]
    finally:
        refresh.finish()
    put.result()
    assert storage.stat(key).size == 5
