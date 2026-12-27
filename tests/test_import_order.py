"""El orden del completado: las canciones que solo conoce iTunes (lento) no
tapan a las que ListenBrainz resuelve de golpe.

OFFLINE: ListenBrainz e iTunes son falsos. La biblioteca es temporal.
"""
from __future__ import annotations

import asyncio

import pytest

from backend.app import importers as im
from backend.app import importing
from backend.app.storage.local import LocalStorage


class Net:
    """ListenBrainz conoce los titulos «fast»; iTunes, todos los demas."""

    def __init__(self):
        self.lb_calls = 0
        self.terms: list[str] = []
        self.lb_error: Exception | None = None
        self.itunes_error: Exception | None = None
        self.itunes_open: asyncio.Event | None = None   # cerrado: iTunes no contesta
        self.lb_knows = True

    async def open(self, songs):
        self.lb_calls += 1
        if self.lb_error:
            raise self.lb_error
        return [{"title": t, "artist": a, "album": "LB", "duration": None,
                 "artwork_url": "https://c.example/lb.jpg"}
                if self.lb_knows and t.startswith("fast") else None for a, t in songs]

    async def http(self, url, params=None):
        if "oembed" in url:
            return {"title": "Banda - slow sin titulo", "author_name": "Banda"}
        if self.itunes_open is not None:
            await self.itunes_open.wait()
        if self.itunes_error:
            raise self.itunes_error
        term = params.get("term", "")
        self.terms.append(term)
        artist, _, title = term.partition(" slow")
        if not title:
            return {"results": []}
        return {"results": [{"kind": "song", "trackName": "slow" + title,
                             "artistName": artist, "collectionName": "iTunes",
                             "artworkUrl100": "https://c.example/it.jpg"}]}


@pytest.fixture
def env(tmp_path, monkeypatch):
    net = Net()
    monkeypatch.setenv("SPITIFO_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setattr(importing, "OPEN_LOOKUP", net.open)
    monkeypatch.setattr(importing, "HTTP_GET", net.http)
    monkeypatch.setattr(importing, "OPEN_AHEAD", 10)
    monkeypatch.setattr(importing, "ITUNES_AT_ONCE", 2)
    monkeypatch.setattr(importing, "ITUNES_MAX_PER_WINDOW", 10**6)
    monkeypatch.setattr(importing, "FLUSH_EVERY_S", 0.01)
    monkeypatch.setattr(importing, "BACKOFF_FIRST_S", 0.02)
    monkeypatch.setattr(importing, "LB_BACKOFF_FIRST_S", 60.0, raising=False)
    monkeypatch.setattr(importing, "WORKER", importing.Worker())
    return net, LocalStorage(tmp_path / "library")


def _tracks(n, every=3):
    """Una de cada `every` solo la conoce iTunes. La primera es la mas nueva."""
    return [im.Track(title=f"{'slow' if i % every == 0 else 'fast'} {i}",
                     artist=f"artista{i}", album="") for i in range(n)]


def _commit(storage, tracks) -> tuple[str, list[str]]:
    session = importing._Session("spotify")
    session.data.likes = tracks
    out = importing.commit(session, storage, likes=True, lists=[], albums=False,
                           artists=False)
    return out["batch"], out["new_ids"]


def _meta(storage) -> dict[str, str]:
    return {s.title: s.imp["meta"] for s in storage.load_saved().live()}


def _left(storage, prefix="") -> list[str]:
    return [t for t, m in _meta(storage).items() if m == "pending" and t.startswith(prefix)]


async def _until(cond, timeout=10.0):
    async def poll():
        while not cond():
            await asyncio.sleep(0.01)
    await asyncio.wait_for(poll(), timeout)


def _start(storage) -> importing.Worker:
    w = importing.WORKER
    w.background_sources = False
    w.ensure(lambda: storage)
    return w


async def _stop(w):
    for task in (w.task, w.src_task):
        task.cancel()
    await asyncio.gather(w.task, w.src_task, return_exceptions=True)


def _run(storage, scenario):
    async def go():
        w = _start(storage)
        try:
            await scenario(w)
        finally:
            await _stop(w)
    asyncio.run(go())


def test_itunes_parado_no_frena_a_las_de_listenbrainz(env):
    net, storage = env
    _commit(storage, _tracks(90))

    async def scenario(w):
        net.itunes_open = asyncio.Event()       # iTunes agota su cupo: no contesta
        await _until(lambda: not _left(storage, "fast"), timeout=5)
        assert len(_left(storage, "slow")) == 30
        net.itunes_open.set()
        await _until(lambda: not _left(storage))
        assert set(_meta(storage).values()) == {"ok"}
    _run(storage, scenario)
    assert net.lb_calls <= 10                   # una por ventana, sin repetir


def test_la_que_se_mira_usa_el_cupo_de_itunes_primero(env):
    net, storage = env
    _commit(storage, _tracks(90))
    old = next(s.id for s in storage.load_saved().live() if s.title == "slow 87")
    importing.WORKER.prioritize([old], sources=False)         # de las mas viejas

    async def scenario(w):
        await _until(lambda: not _left(storage))
    _run(storage, scenario)
    assert net.terms[0] == "artista87 slow 87"
    assert net.terms[1] == "artista0 slow 0"    # despues, lo mas nuevo


def test_listenbrainz_no_sabe_nada_y_todo_termina(env):
    net, storage = env
    net.lb_knows = False
    _commit(storage, [im.Track(title=f"slow {i}", artist=f"artista{i}", album="")
                      for i in range(45)])

    async def scenario(w):
        await _until(lambda: not _left(storage) and not w.running())
    _run(storage, scenario)
    assert net.lb_calls <= 6
    assert len(net.terms) == 45


def test_una_cache_llena_no_repite_sin_fin(env, monkeypatch):
    net, storage = env
    monkeypatch.setattr(importing, "MAX_CACHE", 3)
    _commit(storage, _tracks(60))

    async def scenario(w):
        await _until(lambda: not _left(storage) and not w.running())
    _run(storage, scenario)
    assert net.lb_calls <= 60                   # a lo sumo otra vez por cancion


def test_sin_titulo_va_por_youtube_e_itunes(env):
    net, storage = env
    tracks = _tracks(30)
    tracks.append(im.Track(title="", artist="", album="", video_id="abcdefghijk"))
    _commit(storage, tracks)

    async def scenario(w):
        await _until(lambda: not _left(storage) and not w.running())
    _run(storage, scenario)
    assert _meta(storage)["slow sin titulo"] == "ok"


@pytest.mark.parametrize("how", ["lote", "cancion"])
def test_borrar_a_mitad_no_resucita_nada(env, how):
    net, storage = env
    batch, ids = _commit(storage, _tracks(30))

    async def scenario(w):
        net.itunes_open = asyncio.Event()
        await _until(lambda: not _left(storage, "fast"))
        if how == "lote":
            importing.delete_batch(batch, storage, lambda *a: None)
        else:
            def change(b):
                for sid in ids[:15]:
                    b.remove(sid, b.songs[sid].updated_at + 1)
            storage.save_saved(change)
        net.itunes_open.set()
        w.kick()
        await _until(lambda: not _left(storage) and w.task and not w._pending)
        await asyncio.sleep(0.1)
    _run(storage, scenario)
    book = storage.load_saved()
    gone = ids if how == "lote" else ids[:15]
    assert all(book.songs[i].deleted for i in gone)


def test_reiniciar_a_mitad_termina_lo_que_falta(env, monkeypatch):
    net, storage = env
    _commit(storage, _tracks(60))

    async def first(w):
        net.itunes_open = asyncio.Event()
        await _until(lambda: not _left(storage, "fast"))
    _run(storage, first)
    assert len(_left(storage)) == 20

    monkeypatch.setattr(importing, "WORKER", importing.Worker())
    net.itunes_open = None

    async def second(w):
        await _until(lambda: not _left(storage) and not w.running())
    _run(storage, second)


def test_listenbrainz_colgado_descansa_y_sigue_itunes(env):
    net, storage = env
    net.lb_error = importing.Offline("timeout")
    _commit(storage, [im.Track(title=f"slow {i}", artist=f"artista{i}", album="")
                      for i in range(30)])

    async def scenario(w):
        await _until(lambda: not _left(storage) and not w.running())
        assert w.offline is False
    _run(storage, scenario)
    assert net.lb_calls == 1                    # no una espera por tanda


def test_listenbrainz_vuelve_tras_el_descanso(env, monkeypatch):
    net, storage = env
    monkeypatch.setattr(importing, "LB_BACKOFF_FIRST_S", 0.0)
    catalog = importing.Catalog()

    async def go():
        net.lb_error = importing.Offline("timeout")
        assert await catalog.prepare([("fast 1", "a", None)]) is False
        net.lb_error = None
        assert await catalog.prepare([("fast 1", "a", None)]) is True
    asyncio.run(go())
    assert catalog.known("fast 1", "a")


def test_sin_red_se_dice_y_al_volver_sigue_solo(env):
    net, storage = env
    net.lb_error = net.itunes_error = importing.Offline("sin red")
    _commit(storage, _tracks(30))

    async def scenario(w):
        await _until(lambda: w.offline)
        assert len(_left(storage)) == 30
        net.lb_error = net.itunes_error = None
        await _until(lambda: not _left(storage) and not w.offline)
    _run(storage, scenario)
    assert set(_meta(storage).values()) == {"ok"}
    assert len(net.terms) == 10                 # LB volvio a la vez que la red


def test_itunes_limitando_no_frena_a_las_de_listenbrainz(env, monkeypatch):
    net, storage = env

    async def limited(self, path, params):
        raise importing.Busy("503")
    monkeypatch.setattr(importing.Catalog, "_itunes", limited)
    _commit(storage, _tracks(90))

    async def scenario(w):
        await _until(lambda: not _left(storage, "fast"), timeout=5)
        assert w.offline is False
        assert len(_left(storage, "slow")) == 30
    _run(storage, scenario)


def test_itunes_limitando_descansa_mientras_listenbrainz_avanza(env, monkeypatch):
    net, storage = env
    asked: list[int] = []                       # ventanas de LB ya pedidas
    monkeypatch.setattr(importing, "BACKOFF_FIRST_S", 60.0)
    lookup = net.open

    async def slow_open(songs):
        await asyncio.sleep(0.02)               # la pasada dura varias tandas
        return await lookup(songs)

    async def limited(self, path, params):
        asked.append(net.lb_calls)
        raise importing.Busy("503")
    monkeypatch.setattr(importing, "OPEN_LOOKUP", slow_open)
    monkeypatch.setattr(importing.Catalog, "_itunes", limited)
    _commit(storage, _tracks(90))

    async def scenario(w):
        await _until(lambda: not _left(storage, "fast"), timeout=5)
        # Sin nada que hacer en LB, iTunes vuelve a probar: eso si se quiere.
        await _until(lambda: len(asked) == 4, timeout=5)
    _run(storage, scenario)
    assert net.lb_calls == 9
    # Durante la pasada, una sola tanda y no una por ventana.
    assert [n < 9 for n in asked] == [True, True, False, False]


def test_la_que_se_mira_a_mitad_de_tanda_es_la_siguiente(env, monkeypatch):
    net, storage = env
    monkeypatch.setattr(importing, "ITUNES_AT_ONCE", 4)
    _commit(storage, _tracks(90))
    old = next(s.id for s in storage.load_saved().live() if s.title == "slow 87")

    async def scenario(w):
        net.itunes_open = asyncio.Event()
        await _until(lambda: not _left(storage, "fast"))   # la tanda, parada
        w.prioritize([old], sources=False)
        net.itunes_open.set()
        await _until(lambda: not _left(storage))
    _run(storage, scenario)
    assert net.terms[1] == "artista87 slow 87"  # tras la que ya estaba pedida


def test_la_que_se_mira_no_se_pierde_mientras_listenbrainz_contesta(env, monkeypatch):
    net, storage = env
    monkeypatch.setattr(importing, "ITUNES_AT_ONCE", 4)
    _commit(storage, _tracks(90))
    old = next(s.id for s in storage.load_saved().live() if s.title == "slow 12")
    lookup = net.open

    async def open_(songs):
        calls = net.lb_calls + 1
        if calls == 2:
            importing.WORKER.prioritize([old], sources=False)
        if calls == 3:                          # ListenBrainz tarda en contestar
            net.itunes_open.set()
            await _until(lambda: len(net.terms) >= 2)
        return await lookup(songs)
    monkeypatch.setattr(importing, "OPEN_LOOKUP", open_)

    async def scenario(w):
        net.itunes_open = asyncio.Event()
        await _until(lambda: not _left(storage))
    _run(storage, scenario)
    assert net.terms[1] == "artista12 slow 12"


def test_la_que_pierde_su_turno_va_en_el_siguiente(env):
    net, storage = env                          # ITUNES_AT_ONCE = 2
    _commit(storage, _tracks(90))
    by_title = {s.title: s.id for s in storage.load_saved().live()}
    w = importing.WORKER
    w.prioritize([by_title["slow 87"], by_title["slow 84"]], sources=False)

    async def scenario(w):
        net.itunes_open = asyncio.Event()       # pide la 87 y se queda ahi
        await _until(lambda: not _left(storage, "fast"))
        w.prioritize([by_title["slow 81"]], sources=False)  # otra pantalla
        net.itunes_open.set()
        await _until(lambda: not _left(storage))
    _run(storage, scenario)
    assert [t.split()[-1] for t in net.terms[:4]] == ["87", "81", "84", "0"]


def test_una_que_falla_en_la_pasada_no_corta_el_turno_de_itunes(env, monkeypatch):
    net, storage = env
    _commit(storage, _tracks(90))
    complete, tried, cut = importing.Worker._complete, [], []

    async def flaky(self, song):
        if song.title == "fast 40":             # fuera de la primera ventana
            tried.append(song.id)
            raise ValueError("dato roto")
        try:
            await complete(self, song)
        except asyncio.CancelledError:
            cut.append(song.title)
            raise
    monkeypatch.setattr(importing.Worker, "_complete", flaky)

    async def scenario(w):
        net.itunes_open = asyncio.Event()       # iTunes, a mitad de su turno
        await _until(lambda: _left(storage, "fast") == ["fast 40"], timeout=5)
        assert len(tried) == 1                  # no se insiste en la misma pasada
        assert cut == []
        net.itunes_open.set()
        await _until(lambda: not _left(storage))
    _run(storage, scenario)
    assert _meta(storage)["fast 40"] == "none"  # al tercer fallo no bloquea mas
