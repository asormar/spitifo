"""El apagado de un TestClient no puede matar el bucle de otro (tests/bucles.py)."""
from __future__ import annotations

import asyncio
import http.server
import sys
import threading
import time

import httpx
import pytest
from anyio.from_thread import start_blocking_portal


class _Ok(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"ok")

    def log_message(self, *args):
        pass


@pytest.fixture
def url():
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Ok)
    srv.daemon_threads = True
    hilo = threading.Thread(target=srv.serve_forever, daemon=True)
    hilo.start()
    yield f"http://127.0.0.1:{srv.server_port}/"
    srv.shutdown()
    srv.server_close()
    hilo.join(5)


@pytest.mark.skipif(sys.platform != "win32", reason="el choque es del bucle de Windows")
def test_cerrar_desde_otro_bucle_no_mata_al_que_abrio(url, monkeypatch):
    from asyncio import windows_events

    # El choque dura microsegundos: estas dos esperas lo vuelven seguro.
    leer = windows_events.IocpProactor.finish_socket_func
    futuro = windows_events._OverlappedFuture

    def _leer(trans, key, ov):
        try:
            return leer(trans, key, ov)
        except OSError:
            time.sleep(0.03)
            raise

    def _cancelar(self, msg=None):
        self._cancel_overlapped()
        time.sleep(0.01)
        return super(futuro, self).cancel(msg=msg)

    monkeypatch.setattr(windows_events.IocpProactor, "finish_socket_func",
                        staticmethod(_leer))
    monkeypatch.setattr(futuro, "cancel", _cancelar)

    with start_blocking_portal() as portal:
        cliente = httpx.AsyncClient()
        assert portal.call(cliente.get, url).text == "ok"
        asyncio.run(cliente.aclose())
        time.sleep(0.1)
        assert portal.call(asyncio.sleep, 0, "vivo") == "vivo"
    assert cliente.is_closed
