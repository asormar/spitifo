"""Una sola bajada por archivo de Drive: `/api/prefetch` y el stream la comparten.

La app pide el adelanto de la pista y el audio en el mismo instante. El que llega
segundo lee lo que el primero va dejando en la cache. El cuerpo de `alt=media`
sale por trozos que cada test suelta de a uno, asi se mira la bajada a medias.
Todo OFFLINE sobre `tests/fake_drive.py`.
"""
from __future__ import annotations

import os
import threading
import time

import httpx
import pytest

from backend.app.cloud import base
from backend.app.cloud.cache import AudioCache
from backend.app.cloud.drive import DriveStorage
from fake_drive import FakeDrive

TROZO = 1024
CONTENIDO = os.urandom(8 * TROZO)
CLAVE = "A/x.mp3"
PLAZO = 5.0


class Tokens:
    def access_token(self) -> str:
        return "tok"

    def invalidate(self) -> None:
        pass


class DrivePorTrozos(FakeDrive):
    """La PRIMERA descarga entera sale trozo a trozo, al ritmo de `soltar`.

    `descargas` guarda el `Range` de cada `alt=media` (None = el archivo
    entero). `cortar` hace que el cuerpo falle en el siguiente trozo.
    """

    def __init__(self) -> None:
        super().__init__()
        self.descargas: list[tuple[str, str | None]] = []
        self.permisos = threading.Semaphore(0)
        self.pidiendo = threading.Event()
        self.entregados = 0
        self.cortar = False
        self.frenada = False

    def soltar(self, n: int = 100) -> None:
        for _ in range(n):
            self.permisos.release()

    def _download(self, request: httpx.Request,
                  file_id: str) -> httpx.Response:
        # El indice y compania tambien bajan por `alt=media`: no cuentan.
        if self.files[file_id]["name"].endswith(".json"):
            return super()._download(request, file_id)
        rango = request.headers.get("Range")
        self.descargas.append((file_id, rango))
        if rango is not None or self.frenada:
            return super()._download(request, file_id)
        self.frenada = True
        data = self.files[file_id]["data"]

        def cuerpo():
            for i in range(0, len(data), TROZO):
                self.pidiendo.set()
                assert self.permisos.acquire(timeout=PLAZO)
                if self.cortar:
                    raise httpx.ReadError("se corto", request=request)
                self.entregados += 1
                yield data[i:i + TROZO]

        return httpx.Response(200, content=cuerpo())


def _storage(fake, cache=None) -> DriveStorage:
    return DriveStorage(Tokens(), httpx.Client(transport=httpx.MockTransport(fake)),
                        "dev", cache=cache, sleep=lambda _s: None)


def _preparar(fake, tmp_path, key=CLAVE, data=CONTENIDO) -> DriveStorage:
    """`key` en Drive, y un adapter con la cache vacia y el indice tibio."""
    src = tmp_path / f"src-{os.urandom(4).hex()}{os.path.splitext(key)[1]}"
    src.write_bytes(data)
    _storage(fake).put_file(key, src)
    storage = _storage(fake, AudioCache(tmp_path / "cache", budget_bytes=1 << 30))
    storage.stat(key)
    return storage


class Hilo(threading.Thread):
    """Corre `fn` aparte y guarda lo que devuelve o levanta."""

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

    def resultado(self):
        self.join(PLAZO)
        assert not self.is_alive(), "quedo colgado"
        if self.error is not None:
            raise self.error
        return self.valor


def _esperar(condicion) -> None:
    limite = time.monotonic() + PLAZO
    while not condicion():
        assert time.monotonic() < limite, "se vencio el plazo"
        time.sleep(0.005)


def _leer(cuerpo, n: int) -> bytes:
    """Los primeros `n` bytes (o mas) de un cuerpo, sin pedir de mas."""
    def juntar():
        out = b""
        while len(out) < n:
            out += next(cuerpo)
        return out

    return Hilo(juntar).resultado()


def _cacheado(storage, key=CLAVE) -> bool:
    entry = storage._entry(key)
    return storage.cache.has(entry.remote_id, entry.revision)


def _sin_temporales(storage) -> bool:
    return not [p for p in storage.cache.root.iterdir()
                if p.suffix in (".tmp", ".part")]


# ------------------------------------------------------------ quien llega segundo
def test_prefetch_primero_y_stream_despues_una_sola_bajada(tmp_path):
    fake = DrivePorTrozos()
    storage = _preparar(fake, tmp_path)
    adelanto = Hilo(lambda: storage.prefetch(CLAVE))
    assert fake.pidiendo.wait(PLAZO)

    cuerpo = storage.open_range(CLAVE)
    fake.soltar(3)
    # Lo ya bajado se oye sin esperar al resto.
    primero = _leer(cuerpo, 3 * TROZO)
    assert primero == CONTENIDO[:len(primero)]
    assert adelanto.is_alive()

    # Seek atras con la bajada a medias: sale del temporal.
    atras = storage.open_range(CLAVE, 100, 899)
    assert _leer(atras, 800) == CONTENIDO[100:900]

    fake.soltar()
    resto = Hilo(lambda: b"".join(cuerpo)).resultado()
    assert primero + resto == CONTENIDO
    assert adelanto.resultado() is True
    # Seek atras con la bajada terminada: sale de la cache.
    assert b"".join(storage.open_range(CLAVE, 10, 19)) == CONTENIDO[10:20]

    assert len(fake.descargas) == 1
    assert _cacheado(storage)
    assert _sin_temporales(storage)


def test_stream_primero_y_prefetch_despues_una_sola_bajada(tmp_path):
    fake = DrivePorTrozos()
    storage = _preparar(fake, tmp_path)
    cuerpo = Hilo(lambda: storage.open_range(CLAVE, 0, len(CONTENIDO) - 1)
                  ).resultado()
    adelanto = Hilo(lambda: storage.prefetch(CLAVE))

    fake.soltar(2)
    primero = _leer(cuerpo, 2 * TROZO)
    atras = storage.open_range(CLAVE, 1, 1500)
    assert _leer(atras, 1500) == CONTENIDO[1:1501]
    assert adelanto.is_alive(), "el adelanto espera a la bajada del stream"

    fake.soltar()
    resto = Hilo(lambda: b"".join(cuerpo)).resultado()
    assert primero + resto == CONTENIDO
    assert adelanto.resultado() is True
    assert len(fake.descargas) == 1
    assert _cacheado(storage)
    _esperar(lambda: _sin_temporales(storage))


def test_dos_streams_a_la_vez_una_sola_bajada(tmp_path):
    """El elemento que precarga y el que suena piden el mismo archivo."""
    fake = DrivePorTrozos()
    storage = _preparar(fake, tmp_path)
    uno = Hilo(lambda: storage.open_range(CLAVE)).resultado()
    dos = Hilo(lambda: storage.open_range(CLAVE)).resultado()
    fake.soltar()
    assert Hilo(lambda: b"".join(uno)).resultado() == CONTENIDO
    assert Hilo(lambda: b"".join(dos)).resultado() == CONTENIDO
    assert len(fake.descargas) == 1


def test_un_salto_cercano_hacia_delante_espera_a_la_bajada(tmp_path):
    fake = DrivePorTrozos()
    storage = _preparar(fake, tmp_path)
    adelanto = Hilo(lambda: storage.prefetch(CLAVE))
    assert fake.pidiendo.wait(PLAZO)

    cuerpo = storage.open_range(CLAVE, 5000, 5999)
    leido = Hilo(lambda: b"".join(cuerpo))
    fake.soltar()
    assert leido.resultado() == CONTENIDO[5000:6000]
    assert adelanto.resultado() is True
    assert len(fake.descargas) == 1


def test_un_salto_lejano_pide_solo_ese_rango(tmp_path, monkeypatch):
    """Retomar a mitad o el indice al final de un MP4 no esperan a todo lo de
    antes."""
    monkeypatch.setattr(base, "WAIT_AHEAD", TROZO)
    fake = DrivePorTrozos()
    storage = _preparar(fake, tmp_path)
    adelanto = Hilo(lambda: storage.prefetch(CLAVE))
    assert fake.pidiendo.wait(PLAZO)

    cuerpo = storage.open_range(CLAVE, 6000, 6099)
    assert Hilo(lambda: b"".join(cuerpo)).resultado() == CONTENIDO[6000:6100]
    assert [r for _id, r in fake.descargas] == [None, "bytes=6000-6099"]

    fake.soltar()
    assert adelanto.resultado() is True


# ----------------------------------------------------------------- cuando falla
def test_si_la_bajada_se_corta_el_segundo_sigue_por_su_cuenta(tmp_path):
    fake = DrivePorTrozos()
    storage = _preparar(fake, tmp_path)
    adelanto = Hilo(lambda: storage.prefetch(CLAVE))
    assert fake.pidiendo.wait(PLAZO)
    cuerpo = storage.open_range(CLAVE)
    fake.soltar(2)
    primero = _leer(cuerpo, 2 * TROZO)

    fake.cortar = True
    fake.soltar()
    resto = Hilo(lambda: b"".join(cuerpo)).resultado()
    assert primero + resto == CONTENIDO
    with pytest.raises(httpx.ReadError):
        adelanto.resultado()
    # Solo se pide lo que faltaba.
    assert fake.descargas[1][1] == f"bytes={len(primero)}-{len(CONTENIDO) - 1}"
    assert not _cacheado(storage)
    _esperar(lambda: _sin_temporales(storage))


def test_si_abrir_la_bajada_falla_los_dos_se_enteran(tmp_path):
    fake = FakeDrive()
    storage = _preparar(fake, tmp_path)
    entro, seguir = threading.Event(), threading.Event()

    def caido(request: httpx.Request) -> httpx.Response:
        entro.set()
        assert seguir.wait(PLAZO)
        raise httpx.ConnectError("sin red", request=request)

    fake.fail_with = caido
    primero = Hilo(lambda: storage.open_range(CLAVE))
    assert entro.wait(PLAZO)
    segundo = Hilo(lambda: storage.open_range(CLAVE))
    seguir.set()

    # Antes de mandar headers: `/api/audio` todavia puede contestar 502.
    for hilo in (primero, segundo):
        with pytest.raises(httpx.ConnectError):
            hilo.resultado()
    assert _sin_temporales(storage)

    # Y nada queda marcado: vuelta la red, se baja y se guarda.
    fake.fail_with = None
    assert b"".join(storage.open_range(CLAVE)) == CONTENIDO
    _esperar(lambda: _cacheado(storage))


def test_un_cuerpo_mas_corto_que_el_archivo_no_se_guarda(tmp_path):
    class Corto(FakeDrive):
        def _download(self, request, file_id):
            if (request.headers.get("Range")
                    or self.files[file_id]["name"].endswith(".json")):
                return super()._download(request, file_id)
            return httpx.Response(200, content=iter([CONTENIDO[:TROZO]]))

    storage = _preparar(Corto(), tmp_path)
    assert Hilo(lambda: b"".join(storage.open_range(CLAVE))
                ).resultado() == CONTENIDO
    assert not _cacheado(storage)


def test_si_no_se_puede_escribir_el_temporal_el_stream_va_directo(
        tmp_path, monkeypatch):
    fake = FakeDrive()
    storage = _preparar(fake, tmp_path)

    def lleno(*_a, **_kw):
        raise OSError("disco lleno")

    monkeypatch.setattr(base.tempfile, "mkstemp", lleno)
    assert b"".join(storage.open_range(CLAVE)) == CONTENIDO
    with pytest.raises(OSError):
        storage.prefetch(CLAVE)


# ------------------------------------------------------------- cuando nadie oye
def test_stream_abandonado_corta_la_bajada(tmp_path):
    """Saltar de pista en pista no deja diez bajadas enteras por detras."""
    fake = DrivePorTrozos()
    storage = _preparar(fake, tmp_path)
    storage.abandon_grace = 0
    cuerpo = Hilo(lambda: storage.open_range(CLAVE)).resultado()
    fake.soltar(1)
    _leer(cuerpo, TROZO)
    cuerpo.close()
    # Con un solo trozo mas, y no los siete que faltan, la bajada se da por
    # cerrada y no deja nada.
    fake.soltar(1)
    _esperar(lambda: not storage._downloads and _sin_temporales(storage))
    assert not _cacheado(storage)


def test_sin_nadie_pidiendo_la_bajada_del_stream_no_avanza(tmp_path):
    """El cliente que corta puede no cerrar su cuerpo hasta que pase el
    recolector: mientras nadie pida bytes, no se gasta red."""
    fake = DrivePorTrozos()
    storage = _preparar(fake, tmp_path)
    cuerpo = Hilo(lambda: storage.open_range(CLAVE)).resultado()
    fake.soltar()
    _leer(cuerpo, TROZO)
    time.sleep(0.1)
    assert fake.entregados <= 2
    # El que sigue pidiendo la recibe entera, y queda guardada.
    resto = Hilo(lambda: b"".join(cuerpo)).resultado()
    assert resto == CONTENIDO[TROZO:]
    _esperar(lambda: _cacheado(storage))


def test_un_cambio_de_rango_no_corta_la_bajada(tmp_path):
    """Un seek cierra una peticion y abre otra: dentro del margen, la bajada
    sigue."""
    fake = DrivePorTrozos()
    storage = _preparar(fake, tmp_path)
    cuerpo = Hilo(lambda: storage.open_range(CLAVE)).resultado()
    fake.soltar(2)
    _leer(cuerpo, 2 * TROZO)
    cuerpo.close()
    otro = storage.open_range(CLAVE, 100, len(CONTENIDO) - 1)
    fake.soltar()
    assert Hilo(lambda: b"".join(otro)).resultado() == CONTENIDO[100:]
    _esperar(lambda: _cacheado(storage))
    assert b"".join(storage.open_range(CLAVE, 0, 99)) == CONTENIDO[:100]
    assert len(fake.descargas) == 1


def test_con_el_adelanto_pendiente_el_stream_abandonado_no_la_corta(tmp_path):
    fake = DrivePorTrozos()
    storage = _preparar(fake, tmp_path)
    storage.abandon_grace = 0
    cuerpo = Hilo(lambda: storage.open_range(CLAVE)).resultado()
    adelanto = Hilo(lambda: storage.prefetch(CLAVE))
    token = next(iter(storage._downloads))
    _esperar(lambda: storage._downloads[token].held)
    cuerpo.close()
    fake.soltar()
    assert adelanto.resultado() is True
    assert _cacheado(storage)
    assert len(fake.descargas) == 1


# ------------------------------------------------------------- lo que no cambia
def test_un_video_no_se_baja_entero_a_la_cache(tmp_path):
    fake = FakeDrive()
    storage = _preparar(fake, tmp_path, key="A/x.mp4")
    assert b"".join(storage.open_range("A/x.mp4")) == CONTENIDO
    assert not _cacheado(storage, "A/x.mp4")


def test_un_rango_suelto_no_baja_el_archivo_entero(tmp_path):
    fake = DrivePorTrozos()
    storage = _preparar(fake, tmp_path)
    assert b"".join(storage.open_range(CLAVE, 500, 599)) == CONTENIDO[500:600]
    assert [r for _id, r in fake.descargas] == ["bytes=500-599"]


# ------------------------------------------------------ cuando el hilo no sirve
def test_si_el_hilo_de_bajada_no_arranca_nada_queda_colgado(
        tmp_path, monkeypatch):
    storage = _preparar(FakeDrive(), tmp_path)
    arrancar = threading.Thread.start
    esperando = []

    def sin_hilos(hilo):
        if hilo.name != "drive-download" or esperando:
            return arrancar(hilo)
        # Otro play que ya se engancho a la bajada que no va a arrancar.
        esperando.append(storage.open_range(CLAVE))
        raise RuntimeError("can't start new thread")

    monkeypatch.setattr(threading.Thread, "start", sin_hilos)
    with pytest.raises(RuntimeError):
        storage.open_range(CLAVE)
    assert not storage._downloads
    assert Hilo(lambda: b"".join(esperando[0])).resultado() == CONTENIDO
    assert _sin_temporales(storage)

    # El siguiente play vuelve a intentarlo, y queda guardada.
    assert Hilo(lambda: b"".join(storage.open_range(CLAVE))
                ).resultado() == CONTENIDO
    _esperar(lambda: _cacheado(storage))


@pytest.mark.parametrize("quien", ["open_range", "prefetch"])
def test_si_falla_mirar_la_cache_la_bajada_no_queda_registrada(
        tmp_path, monkeypatch, quien):
    storage = _preparar(FakeDrive(), tmp_path)
    mirar = storage.cache.has

    def roto(*token):
        if storage._downloads:
            raise RuntimeError("cache rota")
        return mirar(*token)

    monkeypatch.setattr(storage.cache, "has", roto)
    with pytest.raises(RuntimeError):
        getattr(storage, quien)(CLAVE)
    assert not storage._downloads


def test_un_lector_que_no_pide_mas_no_retiene_la_bajada(tmp_path):
    """El cuerpo de un cliente que corto puede no soltarse nunca: pasado el
    plazo, la bajada se abandona aunque quede ese lector."""
    fake = DrivePorTrozos()
    storage = _preparar(fake, tmp_path)
    storage.abandon_stall = 0.2
    cuerpo = Hilo(lambda: storage.open_range(CLAVE)).resultado()
    fake.soltar()
    primero = _leer(cuerpo, TROZO)
    _esperar(lambda: not storage._downloads and _sin_temporales(storage)
             and not any(h.name == "drive-download"
                         for h in threading.enumerate()))
    assert not _cacheado(storage)

    # Si vuelve, pide directo a Drive solo lo que le falta.
    resto = Hilo(lambda: b"".join(cuerpo)).resultado()
    assert primero + resto == CONTENIDO
    assert fake.descargas[1][1] == f"bytes={len(primero)}-{len(CONTENIDO) - 1}"


def test_un_lector_que_sigue_pidiendo_no_pierde_la_bajada(tmp_path):
    """El plazo cuenta desde el ultimo pedido, no desde que empezo."""
    fake = DrivePorTrozos()
    storage = _preparar(fake, tmp_path)
    storage.abandon_stall = 0.5
    cuerpo = Hilo(lambda: storage.open_range(CLAVE)).resultado()
    fake.soltar()
    leido = b""
    while len(leido) < len(CONTENIDO):
        time.sleep(0.1)
        leido += Hilo(lambda: next(cuerpo)).resultado()
    assert leido == CONTENIDO
    _esperar(lambda: _cacheado(storage))
    assert len(fake.descargas) == 1


def _adelanto_sobre_un_stream_que_se_corta(fake, storage):
    cuerpo = Hilo(lambda: storage.open_range(CLAVE)).resultado()
    adelanto = Hilo(lambda: storage.prefetch(CLAVE))
    token = next(iter(storage._downloads))
    _esperar(lambda: storage._downloads[token].held)
    fake.cortar = True
    fake.soltar()
    return cuerpo, adelanto


def test_un_adelanto_unido_a_un_stream_que_falla_reintenta(tmp_path):
    fake = DrivePorTrozos()
    storage = _preparar(fake, tmp_path)
    cuerpo, adelanto = _adelanto_sobre_un_stream_que_se_corta(fake, storage)
    assert adelanto.resultado() is True
    assert _cacheado(storage)
    assert [r for _id, r in fake.descargas] == [None, None]
    assert Hilo(lambda: b"".join(cuerpo)).resultado() == CONTENIDO
    assert _sin_temporales(storage)


def test_el_adelanto_unido_reintenta_una_sola_vez(tmp_path):
    class LuegoCorto(DrivePorTrozos):
        def _download(self, request, file_id):
            if (self.frenada and not request.headers.get("Range")
                    and not self.files[file_id]["name"].endswith(".json")):
                self.descargas.append((file_id, None))
                return httpx.Response(200, content=iter([CONTENIDO[:TROZO]]))
            return super()._download(request, file_id)

    fake = LuegoCorto()
    storage = _preparar(fake, tmp_path)
    _cuerpo, adelanto = _adelanto_sobre_un_stream_que_se_corta(fake, storage)
    with pytest.raises(httpx.ReadError, match="incompleta"):
        adelanto.resultado()
    assert [r for _id, r in fake.descargas] == [None, None]
    assert not storage._downloads


# ------------------------------------------------------------- el lock es hoja
def test_el_temporal_se_abre_y_se_borra_sin_el_lock(tmp_path, monkeypatch):
    storage = _preparar(FakeDrive(), tmp_path)
    vistos: list[tuple[str, bool]] = []

    def anotar(que, path):
        if str(path).endswith(".tmp"):
            vistos.append((que, storage._downloads_cond._is_owned()))

    def abrir(path, *args, **kwargs):
        anotar("open", path)
        return open(path, *args, **kwargs)

    borrar = base.Path.unlink

    def unlink(path, *args, **kwargs):
        anotar("unlink", path)
        return borrar(path, *args, **kwargs)

    monkeypatch.setattr(base, "open", abrir, raising=False)
    monkeypatch.setattr(base.Path, "unlink", unlink)
    uno = storage.open_range(CLAVE)
    dos = storage.open_range(CLAVE)
    for cuerpo in (uno, dos):
        assert Hilo(lambda: b"".join(cuerpo)).resultado() == CONTENIDO
    _esperar(lambda: _cacheado(storage) and _sin_temporales(storage))
    assert {que for que, _ in vistos} == {"open", "unlink"}
    assert not [que for que, con_lock in vistos if con_lock]
