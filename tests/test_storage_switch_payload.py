"""`/api/storage` durante un cambio de almacenamiento o de cuenta.

Todo OFFLINE y sin `sleep`: el orden lo fuerzan eventos.
"""
from __future__ import annotations

import threading
import time

import pytest

from backend.app.cloud import android, settings
from backend.app.storage import get_storage
from test_journal_accounts import _post, api, cuentas  # noqa: F401
from test_journal_switching import _pedir, movil  # noqa: F401


# ------------------------------------------- /api/storage durante un cambio
def _frenar_tras_el_ajuste(monkeypatch):
    """Frena el cambio justo despues de guardar el ajuste, antes de retirar el
    adapter. Solo cuando `armado` esta puesto."""
    armado, dentro, soltar = (threading.Event() for _ in range(3))
    real = settings.set_active_storage

    def frenado(*args, **kw):
        real(*args, **kw)
        if armado.is_set():
            dentro.set()
            assert soltar.wait(10)

    monkeypatch.setattr(settings, "set_active_storage", frenado)
    return armado, dentro, soltar


def _lo_que_dice(c) -> tuple[str, str]:
    """(`active`, de donde sale de verdad la biblioteca que se sirve)."""
    body = c.get("/api/storage").json()
    de_drive = body["library"].startswith("Google Drive")
    return body["active"], "google" if de_drive else "local"


@pytest.mark.parametrize("cambio,antes,despues", [
    ("connect", "local", "google"),
    ("use-google", "local", "google"),
    ("use-local", "google", "local"),
    ("disconnect", "google", "local"),
])
def test_active_es_la_biblioteca_servida_durante_el_cambio(
        monkeypatch, request, cambio, antes, despues):
    armado, dentro, soltar = _frenar_tras_el_ajuste(monkeypatch)
    c, conectar = request.getfixturevalue("api")
    if cambio != "connect":
        conectar(c, "a")
        if cambio == "use-google":
            _post(c, "use", "local")
    assert _lo_que_dice(c) == (antes, antes)

    armado.set()
    if cambio == "connect":
        assert c.post("/api/storage/connect",
                      json={"provider": "google"}).status_code == 202
        hilo = None
    else:
        ruta = "disconnect" if cambio == "disconnect" else "use"
        pedido = "google" if cambio != "use-local" else "local"
        hilo = threading.Thread(target=_post, args=(c, ruta, pedido))
        hilo.start()
    try:
        assert dentro.wait(10)
        assert _lo_que_dice(c) == (antes, antes)
    finally:
        soltar.set()
    if hilo is not None:
        hilo.join(10)
    else:
        _esperar_conectado()
    assert _lo_que_dice(c) == (despues, despues)


def _esperar_conectado() -> None:
    from backend.app import main as main_mod
    flow = main_mod._connect_flow
    limite = time.monotonic() + 10
    tick = threading.Event()
    while flow.status()["state"] != "connected":
        assert time.monotonic() < limite, flow.status()
        tick.wait(0.01)


def test_en_android_active_es_la_biblioteca_servida_durante_el_connect(
        monkeypatch, request):
    armado, dentro, soltar = _frenar_tras_el_ajuste(monkeypatch)
    c, empujar = request.getfixturevalue("movil")
    _pedir(c)
    armado.set()
    hilo = threading.Thread(target=empujar, args=("a",))
    hilo.start()
    try:
        assert dentro.wait(10)
        assert _lo_que_dice(c) == ("local", "local")
        assert c.get("/api/storage").json()["connect"]["state"] == "pending"
    finally:
        soltar.set()
    hilo.join(10)
    assert _lo_que_dice(c) == ("google", "google")
    assert android.is_google_connected()


def test_un_connect_que_termina_mientras_se_arma_la_respuesta(api):  # noqa: F811
    """La pantalla deja de sondear al leer `connected`: esa respuesta no puede
    traer la biblioteca anterior."""
    c, conectar = api
    dentro, soltar = threading.Event(), threading.Event()
    local = get_storage()

    def cuota_lenta():
        dentro.set()
        assert soltar.wait(10)
        return None

    local.quota = cuota_lenta
    respuestas: list[dict] = []
    hilo = threading.Thread(
        target=lambda: respuestas.append(c.get("/api/storage").json()))
    hilo.start()
    try:
        assert dentro.wait(10)
        conectar(c, "a")
    finally:
        soltar.set()
    hilo.join(10)

    (body,) = respuestas
    assert not body["library"].startswith("Google Drive")
    assert body["active"] == "local"
    assert body["connect"]["state"] != "connected"
