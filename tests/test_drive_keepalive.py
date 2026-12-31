"""La conexion de lectura con Drive sobrevive a una pausa y a morir callada.

Contra un servidor HTTP de verdad en 127.0.0.1: lo que se prueba es el grupo de
conexiones, que `MockTransport` no tiene.
"""
from __future__ import annotations

import socket
import threading
import time
import types

import httpcore._sync.http11 as http11
import httpx
import pytest

from backend.app.cloud import keepalive
from backend.app.cloud.drive import drive_storage_from_env


class Servidor:
    """HTTP/1.1 con keep-alive que puede fallar a la segunda request.

    `falla` es lo que le pasa a una conexion YA usada: `calla` (no contesta
    nunca, como tras cambiar de red), `corta` (la cierra al recibir) o `limite`
    (contesta 429). `cierra` la cierra nada mas contestar y `despide` ademas lo
    avisa con `Connection: close`. `lento` no contesta nunca, `lleno` contesta
    429 a todo y `demora` es lo que tarda en contestar. Las conexiones de `mudas`
    no vuelven a contestar.
    """

    def __init__(self) -> None:
        self.falla: str | None = None
        self.lento = False
        self.lleno = False
        #: Si no es None, `falla` solo toca a las primeras `hasta` conexiones.
        self.hasta: int | None = None
        self.demora = 0.0
        self.mudas: set[int] = set()
        self.conexiones = 0
        self.pedidos: list[str] = []
        #: Que conexion (1, 2...) recibio cada pedido.
        self.por: list[int] = []
        self._abiertas: list[socket.socket] = []
        self._cerrada = threading.Event()
        self._sock = socket.create_server(("127.0.0.1", 0))
        self.url = f"http://127.0.0.1:{self._sock.getsockname()[1]}/x"
        self._hilo = threading.Thread(target=self._aceptar, daemon=True)
        self._hilo.start()

    def _aceptar(self) -> None:
        while True:
            try:
                conn, _ = self._sock.accept()
            except OSError:
                return
            self.conexiones += 1
            self._abiertas.append(conn)
            threading.Thread(target=self._atender,
                             args=(conn, self.conexiones), daemon=True).start()

    def _atender(self, conn: socket.socket, numero: int) -> None:
        usos = 0
        try:
            with conn.makefile("rb") as entrada:
                while True:
                    linea = entrada.readline()
                    if not linea:
                        return
                    largo = 0
                    while (cabecera := entrada.readline()) not in (b"\r\n",
                                                                   b""):
                        if cabecera.lower().startswith(b"content-length:"):
                            largo = int(cabecera.split(b":")[1])
                    entrada.read(largo)
                    self.pedidos.append(linea.split()[0].decode())
                    self.por.append(numero)
                    usos += 1
                    falla = self.falla
                    if self.hasta is not None and numero > self.hasta:
                        falla = None
                    if (self.lento or numero in self.mudas
                            or (usos > 1 and falla == "calla")):
                        self._cerrada.wait()
                        return
                    if usos > 1 and falla == "corta":
                        return
                    time.sleep(self.demora)
                    estado = b"200 OK"
                    if self.lleno or (usos > 1 and falla == "limite"):
                        estado = b"429 Too Many Requests"
                    aviso = (b"Connection: close\r\n"
                             if falla == "despide" else b"")
                    conn.sendall(b"HTTP/1.1 " + estado + b"\r\n" + aviso
                                 + b"Content-Length: 2\r\n\r\nok")
                    if falla in ("cierra", "despide"):
                        conn.shutdown(socket.SHUT_RDWR)
                        return
        except OSError:
            pass
        finally:
            conn.close()

    def ensordecer(self) -> None:
        """Deja de aceptar conexiones; las abiertas siguen."""
        # En Linux, `close` solo deja que el `accept` en espera admita una
        # conexion mas; `shutdown` lo despierta. En Windows no hace falta y falla.
        try:
            self._sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        self._sock.close()
        self._hilo.join(5)

    def close(self) -> None:
        self._cerrada.set()
        self.ensordecer()
        for conn in self._abiertas:
            # `close` solo no corta mientras `makefile` la tenga abierta.
            try:
                conn.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            conn.close()


@pytest.fixture
def servidor(monkeypatch):
    for var in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"):
        monkeypatch.delenv(var, raising=False)
        monkeypatch.delenv(var.lower(), raising=False)
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    srv = Servidor()
    yield srv
    srv.close()


@pytest.fixture
def reloj(monkeypatch):
    """Los relojes del cliente y del grupo de httpcore: `[monotono, pared]`."""
    ahora = [1000.0, 5000.0]
    falso = types.SimpleNamespace(monotonic=lambda: ahora[0],
                                  time=lambda: ahora[1])
    monkeypatch.setattr(http11, "time", falso)
    monkeypatch.setattr(keepalive, "time", falso)
    return ahora


def pausa(reloj, segundos: float) -> None:
    reloj[0] += segundos
    reloj[1] += segundos


@pytest.fixture
def apreton(monkeypatch):
    """Lo que tarda en abrirse una conexion nueva (en la red real, TCP y TLS)."""
    tarda = [0.0]
    abrir = socket.create_connection

    def lenta(*args, **kwargs):
        time.sleep(tarda[0])
        return abrir(*args, **kwargs)

    monkeypatch.setattr(socket, "create_connection", lenta)
    return tarda


@pytest.fixture
def cliente(monkeypatch):
    """El cliente que arma la app."""
    monkeypatch.setenv("SPITIFO_GOOGLE_CLIENT_ID", "de-prueba")
    monkeypatch.setenv("SPITIFO_GOOGLE_CLIENT_SECRET", "de-prueba")
    storage = drive_storage_from_env()
    yield storage.client
    storage.client.close()


def leer(cliente, url: str, en_streaming: bool = False) -> httpx.Response:
    if not en_streaming:
        return cliente.get(url)
    with cliente.stream("GET", url) as resp:
        resp.read()
    return resp


@pytest.mark.parametrize("segundos", [10, 60, 240])
def test_tras_una_pausa_contesta_la_conexion_guardada_sin_pedir_de_mas(
        servidor, reloj, cliente, apreton, segundos):
    leer(cliente, servidor.url)
    pausa(reloj, segundos)
    apreton[0] = 1.0

    antes = time.perf_counter()
    assert leer(cliente, servidor.url).text == "ok"

    assert time.perf_counter() - antes < 0.8, "no espero a conectar"
    time.sleep(1.2)     # lo que le faltaba a la conexion nueva
    assert servidor.por == [1, 1], "la nueva no llego a pedir nada"


def test_las_lecturas_seguidas_van_por_una_conexion_y_sin_hilos(
        servidor, reloj, cliente, monkeypatch):
    monkeypatch.setattr(keepalive, "_Race", None)
    servidor.demora = 0.05

    for _ in range(4):
        leer(cliente, servidor.url)
        pausa(reloj, keepalive.WARM_S)

    assert servidor.por == [1, 1, 1, 1]
    assert servidor.conexiones == 1


@pytest.mark.parametrize("falla", ["calla", "corta", "cierra", "despide",
                                   "limite"])
@pytest.mark.parametrize("en_streaming", [False, True])
def test_una_conexion_guardada_inservible_no_cuesta_mas_que_hoy(
        servidor, reloj, cliente, apreton, falla, en_streaming):
    servidor.falla = falla
    leer(cliente, servidor.url)
    time.sleep(0.05)    # que llegue el cierre del servidor
    pausa(reloj, 60)
    apreton[0] = 0.2

    antes = time.perf_counter()
    respuesta = leer(cliente, servidor.url, en_streaming)

    assert (respuesta.status_code, respuesta.content) == (200, b"ok")
    # Abrir la nueva es lo unico que se espera, como hoy.
    assert time.perf_counter() - antes < 2.0
    assert servidor.por[-1] == 2


@pytest.mark.parametrize("falla", ["cierra", "despide"])
def test_si_el_servidor_cerro_la_guardada_sale_una_sola_peticion(
        servidor, reloj, cliente, falla):
    servidor.falla = falla
    leer(cliente, servidor.url)
    time.sleep(0.05)
    pausa(reloj, 60)

    leer(cliente, servidor.url)

    assert servidor.por == [1, 2]
    assert servidor.conexiones == 2


def test_tras_una_conexion_muerta_las_siguientes_van_por_la_nueva(
        servidor, reloj, cliente):
    servidor.falla = "calla"
    leer(cliente, servidor.url)
    pausa(reloj, 60)
    leer(cliente, servidor.url)
    servidor.falla = None

    leer(cliente, servidor.url)

    assert servidor.por[-1] == 2
    assert servidor.conexiones == 2


def test_con_la_cuota_agotada_llega_el_429_como_hoy(servidor, reloj, cliente):
    leer(cliente, servidor.url)
    servidor.lleno = True
    pausa(reloj, 60)

    assert leer(cliente, servidor.url).status_code == 429


def test_si_la_nueva_no_conecta_el_error_es_el_de_hoy(servidor, reloj,
                                                      cliente):
    servidor.falla = "calla"
    leer(cliente, servidor.url)
    servidor.ensordecer()
    pausa(reloj, 60)

    antes = time.perf_counter()
    with pytest.raises(httpx.ConnectError):
        leer(cliente, servidor.url)

    assert time.perf_counter() - antes < 20, "no espera a la muerta"


def test_si_nada_contesta_falla_cuando_fallaria_hoy(servidor, reloj, cliente):
    leer(cliente, servidor.url)
    servidor.falla, servidor.lento = "calla", True
    pausa(reloj, 60)

    antes = time.perf_counter()
    with pytest.raises(httpx.ReadTimeout):
        cliente.get(servidor.url, timeout=0.5)

    assert time.perf_counter() - antes < 5
    assert len(servidor.pedidos) == 3, "una vez por cada lado y ninguna mas"


def test_un_fallo_en_lecturas_seguidas_no_se_repite_y_limpia_las_guardadas(
        servidor, reloj, cliente):
    servidor.falla = "calla"
    leer(cliente, servidor.url)

    with pytest.raises(httpx.ReadTimeout):
        cliente.get(servidor.url, timeout=0.3)
    leer(cliente, servidor.url)

    assert servidor.por == [1, 1, 2]


def test_lecturas_a_la_vez_tras_una_pausa_con_las_conexiones_muertas(
        servidor, reloj, cliente):
    with cliente.stream("GET", servidor.url) as a:
        with cliente.stream("GET", servidor.url) as b:
            a.read()
            b.read()
    # Mueren las dos de antes de la pausa; las que se abran despues, no.
    servidor.falla, servidor.hasta = "calla", servidor.conexiones
    pausa(reloj, 60)
    respuestas: list[str] = []

    hilos = [threading.Thread(target=lambda: respuestas.append(
        cliente.get(servidor.url, timeout=3).text))
        for _ in range(6)]
    for hilo in hilos:
        hilo.start()
    for hilo in hilos:
        hilo.join(10)

    assert respuestas == ["ok"] * 6


def test_una_conexion_de_mas_muerta_no_se_fia_de_las_lecturas_seguidas(
        servidor, reloj, cliente, monkeypatch):
    def a_la_vez_de_una_descarga() -> str:
        with cliente.stream("GET", servidor.url) as descarga:
            texto = cliente.get(servidor.url, timeout=2).text
            descarga.read()         # sin leerla, se cerraria la conexion
        return texto

    a_la_vez_de_una_descarga()
    with monkeypatch.context() as m:        # recientes las dos: como siempre
        m.setattr(keepalive, "_Race", None)
        pausa(reloj, 3)
        assert a_la_vez_de_una_descarga() == "ok"
        for _ in range(3):                  # solo seguidas durante 12 s
            pausa(reloj, 4)
            leer(cliente, servidor.url)
    assert servidor.conexiones == 2
    servidor.mudas = {1, 2} - {servidor.por[-1]}

    assert a_la_vez_de_una_descarga() == "ok"
    assert cliente._busy == []


def test_un_nivel_nunca_visto_cuenta_como_la_guardada_que_mas_lleva(
        servidor, reloj, cliente):
    with cliente.stream("GET", servidor.url) as a:
        with cliente.stream("GET", servidor.url) as b:
            a.read()
            b.read()
    pausa(reloj, 60)

    # Tres a la vez, ninguna contestada: la tercera es de un nivel nunca visto.
    paradas = [cliente._take()[2] for _ in range(3)]

    assert min(paradas) > keepalive.WARM_S


def test_tras_suspender_el_equipo_cuenta_el_reloj_de_pared(servidor, reloj,
                                                          cliente):
    servidor.falla = "calla"
    leer(cliente, servidor.url)
    reloj[1] += 3600    # el monotono no avanzo

    assert leer(cliente, servidor.url).text == "ok"

    assert servidor.por == [1, 2], "ni se intento la de antes de suspender"


@pytest.mark.parametrize("metodo", ["POST", "PUT", "PATCH", "DELETE"])
def test_una_escritura_nunca_se_repite(servidor, reloj, cliente, metodo):
    servidor.falla = "corta"
    cliente.request(metodo, servidor.url)

    with pytest.raises(httpx.RemoteProtocolError):
        cliente.request(metodo, servidor.url)

    assert servidor.pedidos == [metodo, metodo]


def test_las_escrituras_sueltan_la_conexion_como_siempre(servidor, reloj,
                                                         cliente):
    cliente.post(servidor.url, content=b"a")
    pausa(reloj, 10)

    cliente.post(servidor.url, content=b"a")

    assert servidor.conexiones == 2


def test_una_conexion_nueva_que_no_contesta_no_se_repite(servidor, cliente):
    servidor.lento = True

    with pytest.raises(httpx.ReadTimeout):
        cliente.get(servidor.url, timeout=0.3)

    assert servidor.pedidos == ["GET"]


def test_sin_red_falla_al_primer_intento(cliente, servidor):
    cliente.get(servidor.url)
    servidor.close()

    with pytest.raises(httpx.ConnectError):
        cliente.get(servidor.url.replace("/x", "/y"))
