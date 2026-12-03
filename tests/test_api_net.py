"""`GET /api/net` (X60): el chequeo activo de internet.

En Windows con adaptadores virtuales `navigator.onLine` sigue en true sin
internet. Tras un fallo, la UI pregunta aqui: el backend intenta llegar a
iTunes (el host que la app ya usa) y responde `{"online": bool}`. Ninguna
llamada sale a internet: el cliente de iTunes va con un `MockTransport`.
"""
from __future__ import annotations

import httpx
import pytest
from starlette.testclient import TestClient

from backend.app.main import BY_NAME, create_app


def _itunes(monkeypatch, handler):
    """El cliente compartido de la fuente iTunes, con un transporte falso."""
    pedidos = []

    def registra(request):
        pedidos.append(request)
        return handler(request)

    fuente = BY_NAME["itunes"]
    monkeypatch.setattr(fuente, "_client", httpx.AsyncClient(
        transport=httpx.MockTransport(registra)))
    return pedidos


def _get(token=None, headers=None):
    with TestClient(create_app(token)) as c:
        return c.get("/api/net", headers=headers or {})


def test_con_respuesta_de_itunes_esta_online(monkeypatch):
    pedidos = _itunes(monkeypatch, lambda r: httpx.Response(200))
    r = _get()
    assert r.status_code == 200
    assert r.json() == {"online": True}
    # Una peticion ligera al host que la app ya usa, ningun tercero nuevo.
    assert len(pedidos) == 1
    assert pedidos[0].url.host == "itunes.apple.com"
    assert pedidos[0].method in ("HEAD", "GET")


def test_cualquier_respuesta_http_cuenta_como_online(monkeypatch):
    _itunes(monkeypatch, lambda r: httpx.Response(503))
    assert _get().json() == {"online": True}


@pytest.mark.parametrize("error", [
    httpx.ConnectError("sin red"),
    httpx.ConnectTimeout("tarda"),
    httpx.ReadTimeout("tarda"),
])
def test_sin_llegar_a_itunes_esta_offline(monkeypatch, error):
    def cae(request):
        raise error

    _itunes(monkeypatch, cae)
    r = _get()
    assert r.status_code == 200
    assert r.json() == {"online": False}


def test_el_chequeo_tiene_un_tope_corto(monkeypatch):
    pedidos = _itunes(monkeypatch, lambda r: httpx.Response(200))
    _get()
    tope = pedidos[0].extensions["timeout"]
    assert all(v is not None and v <= 3 for v in tope.values())


def test_protegido_como_el_resto_de_la_api(monkeypatch):
    pedidos = _itunes(monkeypatch, lambda r: httpx.Response(200))
    assert _get(token="secreto").status_code == 401
    assert pedidos == []
    r = _get(token="secreto", headers={"X-Spitifo-Token": "secreto"})
    assert r.json() == {"online": True}
