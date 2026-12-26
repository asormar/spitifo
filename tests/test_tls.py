"""El contexto TLS compartido de los clientes HTTP asincronos (`tls`).

Lo que se prueba: los certificados no se cargan en el event loop (antes, una
vez por cliente y con el backend entero congelado), se cargan una sola vez, la
verificacion es la misma que la de httpx y un fallo de carga se reintenta.
"""
from __future__ import annotations

import asyncio
import http.server
import shutil
import ssl
import subprocess
import threading

import httpx
import pytest

from backend.app import (covers, identify, importing, lyrics, main, sources,
                         stream, tls)

_REAL_LOAD = ssl.SSLContext.load_verify_locations


@pytest.fixture(autouse=True)
def limpio(monkeypatch):
    """Sin contextos de otros tests ni variables de la maquina."""
    for var in ("SSL_CERT_FILE", "SSL_CERT_DIR", "HTTP_PROXY", "HTTPS_PROXY",
                "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy",
                "all_proxy", "no_proxy"):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setattr(tls, "_shared", {})
    for modulo in (covers, identify, stream):
        monkeypatch.setattr(modulo, "_client", None)
    monkeypatch.setattr(importing, "_CLIENT", None)


@pytest.fixture
def cargas(monkeypatch):
    """Los hilos en los que se cargaron certificados."""
    hilos: list[threading.Thread] = []

    def contar(self, *a, **kw):
        hilos.append(threading.current_thread())
        return _REAL_LOAD(self, *a, **kw)

    monkeypatch.setattr(ssl.SSLContext, "load_verify_locations", contar)
    return hilos


def test_crear_los_clientes_no_carga_certificados_en_el_loop(cargas):
    """Falla sin `tls`: cada cliente cargaba los suyos en el loop."""
    async def escenario():
        loop = threading.current_thread()
        clientes = [lyrics._make_client(), lyrics._make_client(),
                    main._art_client(), stream.client(), covers.client(),
                    identify.client(), importing._client(), sources._client()]
        for c in clientes:
            await c.event_hooks["request"][0](None)
            await c.aclose()
        return loop

    loop = asyncio.run(escenario())
    assert len(cargas) == 1
    assert loop not in cargas


def test_varias_peticiones_a_la_vez_cargan_una_sola_sin_frenar_el_loop(monkeypatch):
    cargas, soltar = [], threading.Event()

    def lenta(self, *a, **kw):
        cargas.append(1)
        assert soltar.wait(5)
        return _REAL_LOAD(self, *a, **kw)

    monkeypatch.setattr(ssl.SSLContext, "load_verify_locations", lenta)
    pedidas = []

    async def escenario():
        async with httpx.AsyncClient(
                transport=httpx.MockTransport(
                    lambda r: pedidas.append(r) or httpx.Response(200)),
                **tls.options()) as c:
            tareas = [asyncio.create_task(c.get("https://x.test/"))
                      for _ in range(8)]
            for _ in range(20):  # el loop sigue atendiendo mientras carga
                await asyncio.sleep(0)
            assert not pedidas, "salio a la red sin certificados"
            tareas[0].cancel()  # cancelar una no cancela la carga de las otras
            soltar.set()
            hechas = await asyncio.gather(*tareas, return_exceptions=True)
        assert isinstance(hechas[0], asyncio.CancelledError)
        assert [r.status_code for r in hechas[1:]] == [200] * 7

    asyncio.run(escenario())
    assert cargas == [1]


def _ajustes(ctx):
    return (ctx.protocol, ctx.verify_mode, ctx.check_hostname, ctx.verify_flags,
            ctx.options, ctx.minimum_version, ctx.maximum_version,
            [c["name"] for c in ctx.get_ciphers()], ctx.cert_store_stats(),
            sorted(ctx.get_ca_certs(binary_form=True)))


def _cargado():
    contexto = tls.options()["verify"]
    tls.preload().result(30)
    return contexto


@pytest.mark.parametrize("variable", [None, "SSL_CERT_FILE", "SSL_CERT_DIR"])
def test_verifica_igual_que_httpx(monkeypatch, tmp_path, variable):
    if variable:
        import certifi
        pem = certifi.contents().split("-----END CERTIFICATE-----")[0]
        archivo = tmp_path / "ca.pem"
        archivo.write_text(pem + "-----END CERTIFICATE-----\n", "ascii")
        monkeypatch.setenv(variable, str(
            archivo if variable == "SSL_CERT_FILE" else tmp_path))
    assert _ajustes(_cargado()) == _ajustes(httpx.create_ssl_context())


def test_un_contexto_sin_cargar_exige_certificado_y_nombre():
    ctx = tls.options()["verify"]
    assert ctx.verify_mode == ssl.CERT_REQUIRED and ctx.check_hostname
    assert ctx.cert_store_stats()["x509_ca"] == 0


def test_con_proxy_los_transportes_comparten_el_contexto(monkeypatch, cargas):
    monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:9")
    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:9")
    c = sources._client()
    contexto = tls.options()["verify"]
    transportes = [c._transport] + [t for t in c._mounts.values() if t]
    assert len(transportes) == 3
    assert all(t._pool._ssl_context is contexto for t in transportes)
    assert cargas == []
    asyncio.run(c.aclose())


def test_si_la_carga_falla_la_peticion_falla_y_la_siguiente_reintenta(monkeypatch):
    def rota(self, *a, **kw):
        raise OSError("disco ocupado")

    async def pedir(c):
        return (await c.get("https://x.test/")).status_code

    async def escenario():
        async with httpx.AsyncClient(
                transport=httpx.MockTransport(lambda r: httpx.Response(200)),
                **tls.options()) as c:
            monkeypatch.setattr(ssl.SSLContext, "load_verify_locations", rota)
            with pytest.raises(OSError, match="disco ocupado"):
                await pedir(c)
            monkeypatch.setattr(ssl.SSLContext, "load_verify_locations",
                                _REAL_LOAD)
            assert await pedir(c) == 200

    asyncio.run(escenario())


class _Ok(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def log_message(self, *a):
        pass


class _Callado(http.server.ThreadingHTTPServer):
    def handle_error(self, request, client_address):
        pass  # el cliente que rechaza el certificado corta el handshake


@pytest.fixture
def servidor_tls(tmp_path):
    """HTTPS local con un certificado propio, que no esta en certifi."""
    openssl = shutil.which("openssl")
    if not openssl:
        pytest.skip("hace falta openssl para generar el certificado")
    cert, clave = tmp_path / "cert.pem", tmp_path / "key.pem"
    subprocess.run(
        [openssl, "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2",
         "-keyout", str(clave), "-out", str(cert), "-subj", "/CN=127.0.0.1",
         "-addext", "subjectAltName=IP:127.0.0.1"],
        check=True, capture_output=True, timeout=60)
    servidor = _Callado(("127.0.0.1", 0), _Ok)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(cert, clave)
    servidor.socket = ctx.wrap_socket(servidor.socket, server_side=True)
    hilo = threading.Thread(target=servidor.serve_forever, daemon=True)
    hilo.start()
    yield f"https://127.0.0.1:{servidor.server_address[1]}/", cert
    servidor.shutdown()
    servidor.server_close()


def test_handshake_real_rechaza_lo_ajeno_y_acepta_ssl_cert_file(
        monkeypatch, servidor_tls):
    url, cert = servidor_tls

    async def pedir():
        async with sources._client() as c:
            return (await c.get(url)).status_code

    with pytest.raises(httpx.ConnectError, match="CERTIFICATE_VERIFY_FAILED"):
        asyncio.run(pedir())
    monkeypatch.setenv("SSL_CERT_FILE", str(cert))
    assert asyncio.run(pedir()) == 200
