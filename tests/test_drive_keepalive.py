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
    nunca, como tras cambiar de red), `corta` (la cierra al recibir) o `cierra`
    (la cierra el servidor nada mas contestar). `lento` no contesta nunca;
    `demora` es lo que tarda en contestar.
    """

    def __init__(self) -> None:
        self.falla: str | None = None
        self.lento = False
        self.demora = 0.0
        self.conexiones = 0
        self.pedidos: list[str] = []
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
            threading.Thread(target=self._atender, args=(conn,),
                             daemon=True).start()

    def _atender(self, conn: socket.socket) -> None:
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
                    usos += 1
                    if self.lento or (usos > 1 and self.falla == "calla"):
                        self._cerrada.wait()
                        return
                    if usos > 1 and self.falla == "corta":
                        return
                    time.sleep(self.demora)
                    conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n"
                                 b"\r\nok")
                    if self.falla == "cierra":
                        conn.shutdown(socket.SHUT_RDWR)
                        return
        except OSError:
            pass
        finally:
            conn.close()

    def close(self) -> None:
        self._cerrada.set()
        # En Linux, `close` solo deja que el `accept` en espera admita una
        # conexion mas; `shutdown` lo despierta. En Windows no hace falta y falla.
        try:
            self._sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        self._sock.close()
        self._hilo.join(5)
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
    """El reloj con el que httpcore vence las conexiones."""
    ahora = [1000.0]
    monkeypatch.setattr(http11, "time",
                        types.SimpleNamespace(monotonic=lambda: ahora[0]))
    return ahora


@pytest.fixture
def cliente(monkeypatch):
    """El cliente que arma la app, con esperas de prueba."""
    monkeypatch.setattr(keepalive, "MIN_WAIT_S", 1.0)
    monkeypatch.setenv("SPITIFO_GOOGLE_CLIENT_ID", "de-prueba")
    monkeypatch.setenv("SPITIFO_GOOGLE_CLIENT_SECRET", "de-prueba")
    storage = drive_storage_from_env()
    yield storage.client
    storage.client.close()


@pytest.mark.parametrize("pausa", [10, 60, 240])
def test_tras_una_pausa_la_lectura_reusa_la_conexion(servidor, reloj, cliente,
                                                     pausa):
    cliente.get(servidor.url)
    reloj[0] += pausa

    assert cliente.get(servidor.url).text == "ok"
    assert servidor.conexiones == 1


def test_pasado_el_plazo_se_abre_otra(servidor, reloj, cliente):
    cliente.get(servidor.url)
    reloj[0] += keepalive.READ_KEEPALIVE_S + 1

    cliente.get(servidor.url)

    assert servidor.conexiones == 2


@pytest.mark.parametrize("falla", ["calla", "corta", "cierra"])
@pytest.mark.parametrize("en_streaming", [False, True])
def test_una_lectura_sobre_una_conexion_muerta_no_es_un_error(
        servidor, reloj, cliente, falla, en_streaming):
    servidor.falla = falla
    cliente.get(servidor.url)
    reloj[0] += 60

    if en_streaming:
        with cliente.stream("GET", servidor.url) as resp:
            cuerpo = resp.read()
    else:
        cuerpo = cliente.get(servidor.url).content

    assert cuerpo == b"ok"
    assert servidor.conexiones == 2


def test_tras_un_fallo_no_se_prueban_las_otras_conexiones_viejas(
        servidor, reloj, cliente):
    with cliente.stream("GET", servidor.url) as a:
        with cliente.stream("GET", servidor.url) as b:
            a.read()
            b.read()
    assert servidor.conexiones == 2
    servidor.falla = "calla"
    reloj[0] += 60

    cliente.get(servidor.url)
    servidor.falla = None
    cliente.get(servidor.url)

    assert servidor.conexiones == 3
    assert len(servidor.pedidos) == 5, "una sola repeticion"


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
    reloj[0] += 10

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


@pytest.mark.parametrize("tardanzas, espera", [
    ([], 5.0),                    # sin medidas todavia: el tope
    ([0.05, 0.3], 1.2),           # rapido: el suelo
    ([0.9, 0.9, 0.9], 2.7),       # tres veces la mediana
    ([0.3, 0.3, 4.0], 1.2),       # una lenta suelta no la mueve
    ([4.0, 3.0], 5.0),            # nunca mas del tope
])
def test_la_espera_sigue_a_lo_que_suele_tardar_drive(tardanzas, espera):
    cliente = keepalive.KeepAliveClient()
    cliente._waits.extend(tardanzas)

    assert cliente._patience() == pytest.approx(espera)
    cliente.close()


def test_una_conexion_muerta_tras_respuestas_rapidas_se_suelta_pronto(
        servidor, reloj, cliente, monkeypatch):
    monkeypatch.setattr(keepalive, "MAX_WAIT_S", 60.0)
    servidor.falla = "calla"
    cliente.get(servidor.url)
    reloj[0] += 60

    antes = time.perf_counter()
    assert cliente.get(servidor.url).text == "ok"

    assert time.perf_counter() - antes < 15


def test_con_drive_lento_no_se_repite(servidor, reloj, cliente, monkeypatch):
    monkeypatch.setattr(keepalive, "MIN_WAIT_S", 0.3)
    servidor.demora = 0.5
    cliente.get(servidor.url)

    for _ in range(2):
        reloj[0] += 60
        cliente.get(servidor.url)

    assert len(servidor.pedidos) == 3
    assert servidor.conexiones == 1


@pytest.mark.parametrize("en_streaming", [False, True])
def test_una_lectura_lenta_pero_viva_gana_a_la_repetida(servidor, cliente,
                                                        monkeypatch,
                                                        en_streaming):
    monkeypatch.setattr(keepalive, "MIN_WAIT_S", 0.3)
    cliente.get(servidor.url)
    servidor.demora = 1.0
    grupo = cliente._reads

    if en_streaming:
        with cliente.stream("GET", servidor.url) as resp:
            cuerpo = resp.read()
    else:
        cuerpo = cliente.get(servidor.url).content

    assert cuerpo == b"ok"
    assert len(servidor.pedidos) == 3, "se pidio tambien por una nueva"
    # Contesto antes la primera: sus conexiones siguen en uso.
    assert cliente._reads is grupo


def test_si_la_repetida_falla_se_espera_a_la_primera(servidor, cliente,
                                                     monkeypatch):
    monkeypatch.setattr(keepalive, "MIN_WAIT_S", 0.3)
    cliente.get(servidor.url)
    # Mas de lo que tarda Windows en rechazar una conexion (unos 2 s).
    servidor.demora = 3.5
    servidor._sock.close()      # ya no se aceptan conexiones nuevas

    assert cliente.get(servidor.url).text == "ok"
