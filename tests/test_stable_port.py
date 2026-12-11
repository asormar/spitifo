"""El servidor embebido repite su puerto entre arranques.

La UI guarda sus ajustes en localStorage, que va por origen (puerto
incluido): un puerto nuevo en cada arranque borraba todos los ajustes en el
escritorio de Windows.
"""

from __future__ import annotations

import os
import socket
import subprocess
import sys
import tempfile
from pathlib import Path

import pytest

from backend.app import stable_port
from backend.app.stable_port import listen_socket, remembered_port

REPO = Path(__file__).resolve().parents[1]


@pytest.fixture
def datos(tmp_path) -> Path:
    return tmp_path / "datos"


def _puerto(sock: socket.socket) -> int:
    return sock.getsockname()[1]


def test_sin_puerto_recordado_usa_uno_libre_y_lo_recuerda(datos):
    sock = listen_socket("127.0.0.1", data_dir=datos)
    try:
        assert remembered_port(datos) == _puerto(sock)
    finally:
        sock.close()


def test_repite_el_puerto_del_arranque_anterior(datos):
    primero = listen_socket("127.0.0.1", data_dir=datos)
    puerto = _puerto(primero)
    primero.close()
    segundo = listen_socket("127.0.0.1", data_dir=datos)
    try:
        assert _puerto(segundo) == puerto
    finally:
        segundo.close()


def test_puerto_ocupado_usa_otro_y_recuerda_el_nuevo(datos):
    ocupa = listen_socket("127.0.0.1", data_dir=datos)
    ocupa.listen()
    try:
        otro = listen_socket("127.0.0.1", data_dir=datos)
        try:
            assert _puerto(otro) != _puerto(ocupa)
            assert remembered_port(datos) == _puerto(otro)
        finally:
            otro.close()
    finally:
        ocupa.close()


def test_un_puerto_explicito_se_respeta_y_no_se_recuerda(datos):
    libre = socket.socket()
    libre.bind(("127.0.0.1", 0))
    puerto = _puerto(libre)
    libre.close()
    sock = listen_socket("127.0.0.1", puerto, data_dir=datos)
    try:
        assert _puerto(sock) == puerto
        assert remembered_port(datos) == 0
    finally:
        sock.close()


@pytest.mark.parametrize("contenido", ["", "abc", "80", "70000", "-1"])
def test_un_archivo_invalido_no_cuenta(datos, contenido):
    datos.mkdir(parents=True)
    (datos / stable_port.PORT_FILE).write_text(contenido, encoding="ascii")
    assert remembered_port(datos) == 0


def _arrancar(entorno: dict) -> int:
    """Arranca `python -m backend.app` hasta su linea READY y lo cierra."""
    proc = subprocess.Popen(
        [sys.executable, "-m", "backend.app"], cwd=REPO, env=entorno,
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    try:
        for linea in proc.stdout:
            if linea.startswith("SPITIFO_READY port="):
                return int(linea.split("=", 1)[1])
        raise AssertionError("el backend no dijo READY")
    finally:
        proc.kill()
        proc.wait(30)
        proc.stdout.close()


def test_el_backend_repite_su_puerto_al_rearrancar():
    with tempfile.TemporaryDirectory() as datos:
        entorno = {**os.environ, "SPITIFO_DATA_DIR": datos,
                   "SPITIFO_PORT": "0"}
        primero = _arrancar(entorno)
        assert _arrancar(entorno) == primero
