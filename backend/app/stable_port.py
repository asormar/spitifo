"""Puerto estable para el servidor embebido (escritorio y Android).

La UI se sirve desde `http://127.0.0.1:<puerto>`, y el WebView guarda
localStorage POR ORIGEN, con el puerto incluido. Con un puerto nuevo en cada
arranque (`port=0`), cada arranque era un origen nuevo y todos los ajustes del
frontend (tema, fundido, saltar silencios, anchos del riel y del panel...) se
perdian al cerrar la app. En Windows pasaba siempre; en Android el kernel
suele repetir el mismo puerto, pero solo por suerte.

Aca se recuerda el puerto en el directorio de datos y se vuelve a pedir el
mismo. Si esta ocupado se usa uno libre (esa sesion arranca con los ajustes
por defecto, como antes) y se recuerda el nuevo.
"""

from __future__ import annotations

import logging
import os
import socket
from pathlib import Path

log = logging.getLogger("spitifo.port")

#: Archivo, dentro del directorio de datos, con el ultimo puerto que funciono.
PORT_FILE = "port"

#: Puertos que se aceptan como recordados: fuera de los reservados del SO.
_MIN_PORT, _MAX_PORT = 1024, 65535


def _port_path(data_dir: Path | None) -> Path:
    if data_dir is None:
        from .cloud.tokens import default_data_dir
        data_dir = default_data_dir()
    return Path(data_dir) / PORT_FILE


def remembered_port(data_dir: Path | None = None) -> int:
    """El ultimo puerto guardado, o 0 si no hay uno valido."""
    try:
        text = _port_path(data_dir).read_text(encoding="ascii").strip()
        port = int(text)
    except (OSError, ValueError):
        return 0
    return port if _MIN_PORT <= port <= _MAX_PORT else 0


def remember_port(port: int, data_dir: Path | None = None) -> None:
    """Guarda `port` (best effort: sin guardarlo la app funciona igual)."""
    path = _port_path(data_dir)
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(path.name + ".tmp")
        tmp.write_text(str(port), encoding="ascii")
        os.replace(tmp, path)
    except OSError as exc:
        log.warning("no se pudo recordar el puerto %s: %s", port, exc)


def _bind(host: str, port: int) -> socket.socket:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        # En Windows SO_REUSEADDR deja que OTRO proceso tome un puerto en uso:
        # ahi no se pone. En Linux/Android evita que las conexiones en
        # TIME_WAIT de la sesion anterior impidan volver al mismo puerto.
        if os.name != "nt":
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind((host, port))
    except OSError:
        sock.close()
        raise
    return sock


def listen_socket(host: str, port: int = 0,
                  data_dir: Path | None = None) -> socket.socket:
    """Socket ya enlazado para uvicorn (`server.run(sockets=[...])`).

    Un `port` explicito (distinto de 0) se respeta tal cual y su error sale.
    Con 0 se prueba el puerto recordado y, si no se puede, uno libre; el que
    quede se recuerda para el proximo arranque.
    """
    if port:
        return _bind(host, port)
    wanted = remembered_port(data_dir)
    sock = None
    if wanted:
        try:
            sock = _bind(host, wanted)
        except OSError as exc:
            log.info("el puerto %s esta ocupado (%s): uso otro", wanted, exc)
    if sock is None:
        sock = _bind(host, 0)
    bound = sock.getsockname()[1]
    if bound != wanted:
        remember_port(bound, data_dir)
    return sock
