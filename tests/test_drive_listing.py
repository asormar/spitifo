"""Un solo `files.list` de archivos chicos en vuelo (R35).

Sin reloj: el doble de Drive frena el listado con eventos, y cada hilo que
llega avisa (`llegadas`) cuando pide su propio `files.list` o cuando se pone a
esperar el de otro. Los plazos solo evitan que un fallo cuelgue la suite.
"""
from __future__ import annotations

import threading

import httpx
import pytest

from backend.app.cloud.base import INDEX_PREFIX, PLAYLIST_PREFIX
from fake_drive import FakeDrive
from test_cloud_drive import _storage

PLAZO = 10


class Hilo(threading.Thread):
    """Corre `fn` y guarda lo que devolvio o levanto."""

    def __init__(self, fn) -> None:
        super().__init__(daemon=True)
        self.fn = fn
        self.valor = None
        self.error: BaseException | None = None
        self.start()

    def run(self) -> None:
        try:
            self.valor = self.fn()
        except BaseException as exc:
            self.error = exc

    def fin(self):
        self.join(PLAZO)
        assert not self.is_alive(), "el hilo se quedo colgado"
        if self.error is not None:
            raise self.error
        return self.valor


class Escena:
    """Un storage cuyo PRIMER `files.list` queda frenado hasta `soltar`."""

    def __init__(self, tmp_path) -> None:
        self.fake = FakeDrive()
        self.storage = _storage(self.fake, tmp_path, cache=None,
                                clock=lambda: 1000.0)
        self.storage._folder_id("")  # la busqueda de la carpeta no se cuenta
        self.fake.reset_calls()
        self.soltar = threading.Event()
        self.frenado = threading.Event()
        self.llegadas = threading.Semaphore(0)
        self.fallo: Exception | None = None
        self._primero = threading.Lock()
        self.fake.on_list = self._on_list
        esperar = getattr(self.storage, "_wait_listing", None)
        if esperar is not None:
            def avisando(listing):
                self.llegadas.release()
                return esperar(listing)
            self.storage._wait_listing = avisando

    def _on_list(self, q: str) -> None:
        if self._primero.acquire(blocking=False):
            self.frenado.set()
            assert self.soltar.wait(PLAZO)
            if self.fallo is not None:
                raise self.fallo
        else:
            self.llegadas.release()

    def lider(self, fn) -> Hilo:
        hilo = Hilo(fn)
        assert self.frenado.wait(PLAZO)
        return hilo

    def llegan(self, *fns) -> list[Hilo]:
        hilos = [Hilo(fn) for fn in fns]
        for _ in hilos:
            assert self.llegadas.acquire(timeout=PLAZO)
        return hilos


def _nombres(files) -> list[str]:
    return sorted(name for _ref, name in files)


def test_precalentado_y_cinco_cargadores_hacen_un_solo_listado(tmp_path):
    escena = Escena(tmp_path)
    s = escena.storage
    escena.fake._add("listens-agg-otro.json", [s._folder_id("")],
                     "application/json", b"{}")
    escena.fake._add("artistinfo-otro.json", [s._folder_id("")],
                     "application/json", b"{}")
    calentado = escena.lider(s.warm_small_files)
    cargadores = escena.llegan(s._load_index, s.load_playlists, s.load_saved,
                               s.load_art, s._artistinfo_list)
    escena.soltar.set()
    calentado.fin()
    resultados = [h.fin() for h in cargadores]

    assert len(escena.fake.list_queries) == 1
    # Cada uno recibe solo lo de sus prefijos.
    assert _nombres(resultados[-1]) == ["artistinfo-otro.json"]


def test_dos_pedidos_del_mismo_prefijo_comparten_listado(tmp_path):
    escena = Escena(tmp_path)
    s = escena.storage
    primero = escena.lider(s._listens_list)
    [segundo] = escena.llegan(s._listens_list)
    escena.soltar.set()

    assert primero.fin() == segundo.fin()
    assert len(escena.fake.list_queries) == 1


def test_un_listado_que_no_cubre_el_prefijo_no_sirve(tmp_path):
    escena = Escena(tmp_path)
    s = escena.storage
    escena.fake._add("playlists-otro.json", [s._folder_id("")],
                     "application/json", b"{}")
    primero = escena.lider(lambda: s._list_small(INDEX_PREFIX))
    [segundo] = escena.llegan(lambda: s._list_small(PLAYLIST_PREFIX))

    # Mientras el otro sigue frenado, este ya termino con el suyo.
    assert [rf.name for rf in segundo.fin()] == ["playlists-otro.json"]
    escena.soltar.set()
    primero.fin()
    assert len(escena.fake.list_queries) == 2


def test_una_relectura_forzada_no_espera_un_listado_anterior(tmp_path):
    escena = Escena(tmp_path)
    s = escena.storage
    primero = escena.lider(s.warm_small_files)
    [forzado] = escena.llegan(
        lambda: s._list_small(INDEX_PREFIX, fresh=True))

    forzado.fin()
    escena.soltar.set()
    primero.fin()
    assert len(escena.fake.list_queries) == 2


@pytest.mark.parametrize("fallo", [httpx.ConnectError("sin red"),
                                   KeyboardInterrupt()])
def test_si_el_listado_falla_quienes_esperan_reciben_el_error(tmp_path, fallo):
    escena = Escena(tmp_path)
    s = escena.storage
    escena.fallo = fallo
    lider = escena.lider(s.warm_small_files)
    esperan = escena.llegan(s._listens_list, s._artistinfo_list)
    escena.soltar.set()

    for hilo in (lider, *esperan):
        with pytest.raises(type(fallo)):
            hilo.fin()
    assert len(escena.fake.list_queries) == 1
    # El fallo no queda pegado: el siguiente vuelve a preguntar.
    assert s._listens_list() == []
    assert len(escena.fake.list_queries) == 2


def _ref(fake, name: str) -> str:
    return next(fid for fid, f in fake.files.items() if f["name"] == name)


def _crear(s, fake) -> list[str]:
    s._listens_write("listens-agg-nuevo.json", b"{}")
    return ["listens-agg-nuevo.json", "listens-agg-viejo.json"]


def _reemplazar(s, fake) -> list[str]:
    s._listens_write("listens-agg-viejo.json", b'{"a": 1}',
                     _ref(fake, "listens-agg-viejo.json"))
    return ["listens-agg-viejo.json"]


def _borrar(s, fake) -> list[str]:
    s._listens_delete(_ref(fake, "listens-agg-viejo.json"))
    return []


@pytest.mark.parametrize("escribir", [_crear, _reemplazar, _borrar])
def test_un_listado_anterior_a_una_escritura_propia_no_sirve_despues(
        tmp_path, escribir):
    escena = Escena(tmp_path)
    s = escena.storage
    escena.fake._add("listens-agg-viejo.json", [s._folder_id("")],
                     "application/json", b"{}")
    lider = escena.lider(s.warm_small_files)
    [antes] = escena.llegan(s._listens_list)
    esperados = escribir(s, escena.fake)
    [despues] = escena.llegan(s._listens_list)

    # Pide el suyo y ve lo escrito, sin esperar al listado viejo.
    assert _nombres(despues.fin()) == esperados
    assert len(escena.fake.list_queries) == 2
    escena.soltar.set()
    lider.fin()
    antes.fin()


def test_quien_llega_tras_una_escritura_comparte_el_listado_nuevo(tmp_path):
    escena = Escena(tmp_path)
    s = escena.storage
    nuevo_frenado = threading.Event()
    soltar_nuevo = threading.Event()
    frenar = s._list_small_files

    lider = escena.lider(s.warm_small_files)
    s._listens_write("listens-agg-nuevo.json", b"{}")

    def segundo_frenado(prefixes):
        nuevo_frenado.set()
        assert soltar_nuevo.wait(PLAZO)
        return frenar(prefixes)

    s._list_small_files = segundo_frenado
    nuevo = Hilo(s._listens_list)
    assert nuevo_frenado.wait(PLAZO)
    escena.soltar.set()
    lider.fin()  # el viejo termina y no se lleva por delante al nuevo
    [otro] = escena.llegan(s._listens_list)
    soltar_nuevo.set()

    assert nuevo.fin() == otro.fin()
    assert len(escena.fake.list_queries) == 2
