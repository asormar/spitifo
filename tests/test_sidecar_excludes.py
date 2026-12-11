"""El sidecar de escritorio (PyInstaller) no debe excluir nada que importe el backend.

`desktop/sidecar/spitifo-backend.spec` quita modulos para ahorrar espacio. Si el
backend empieza a importar uno de ellos, el instalador arranca y el backend se
cierra al iniciar con ModuleNotFoundError (paso con sqlite3 el 2026-11-25), y
ninguna prueba lo veia porque el instalador solo se construye al publicar.
"""
import ast
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SPEC = ROOT / "desktop" / "sidecar" / "spitifo-backend.spec"


def _excludes() -> set[str]:
    m = re.search(r"excludes=(\[.*?\])", SPEC.read_text(encoding="utf-8"), re.S)
    assert m, "no encuentro excludes= en el .spec"
    return set(ast.literal_eval(m.group(1)))


def _backend_imports() -> dict[str, str]:
    found: dict[str, str] = {}
    for path in (ROOT / "backend").rglob("*.py"):
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                names = [a.name for a in node.names]
            elif isinstance(node, ast.ImportFrom) and node.module and not node.level:
                names = [node.module]
            else:
                continue
            for name in names:
                found.setdefault(name.split(".")[0], str(path.relative_to(ROOT)))
    return found


def test_el_sidecar_no_excluye_nada_que_importe_el_backend():
    imports = _backend_imports()
    clash = {mod: imports[mod] for mod in _excludes() if mod in imports}
    assert not clash, f"el .spec excluye modulos que importa el backend: {clash}"


def test_uvicorn_no_carga_los_protocolos_que_el_sidecar_excluye(monkeypatch):
    """Con ws/http en "auto", uvicorn 0.54 importa websockets al arrancar y el
    sidecar (que lo excluye) se cae. El backend fija h11 y sin WebSockets."""
    from backend.app import __main__ as entry

    seen = {}

    class Fake:
        def __init__(self, config):
            seen["config"] = config

        def run(self, sockets=None):
            for sock in sockets or ():
                sock.close()

    monkeypatch.setattr(entry, "_ReadyServer", Fake)
    assert entry.main(["--port", "0"]) == 0
    assert seen["config"].ws == "none"
    assert seen["config"].http == "h11"
    assert {"websockets", "httptools"} <= _excludes()
