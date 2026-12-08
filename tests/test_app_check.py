"""Pruebas de scripts/dev/app-check.py (sin navegador)."""
from __future__ import annotations

import importlib.util
import os
import stat
import sys
from pathlib import Path

import pytest


def _load():
    root = Path(__file__).resolve().parents[1]
    path = root / "scripts" / "dev" / "app-check.py"
    spec = importlib.util.spec_from_file_location("app_check", path)
    mod = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


app_check = _load()


def test_parse_widths_default():
    assert app_check.parse_widths("1100,1440") == [1100, 1440]


def test_parse_widths_rechaza_vacio():
    with pytest.raises(ValueError):
        app_check.parse_widths(" , , ")


def test_parse_widths_rechaza_invalido():
    with pytest.raises(ValueError):
        app_check.parse_widths("1100,cero")


def test_build_parser_defaults():
    args = app_check.build_parser().parse_args(["--pantalla", "lista"])
    assert args.pantalla == "lista"
    assert args.anchos == "1100,1440"
    assert args.selector == []
    assert args.tema is None
    assert args.crear_lista is None
    assert args.count == 40
    assert args.folders == 8


def test_build_parser_selectores_repetibles():
    args = app_check.build_parser().parse_args(
        ["--pantalla", "inicio", "--selector", ".nav", "--selector", ".card"])
    assert args.selector == [".nav", ".card"]


def test_build_parser_tema_y_dist(tmp_path):
    dist = tmp_path / "dist"
    args = app_check.build_parser().parse_args(
        ["--pantalla", "buscar", "--tema", "oscuro", "--dist", str(dist), "--anchos", "900,1200"])
    assert args.tema == "oscuro"
    assert args.dist == dist
    assert app_check.parse_widths(args.anchos) == [900, 1200]


def test_free_port_devuelve_puerto_libre():
    port = app_check.free_port()
    assert isinstance(port, int)
    assert 1024 <= port <= 65535
    # se puede volver a bindear (ya se libero)
    import socket
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", port))


def test_cleanup_ejecuta_en_orden_inverso_y_una_vez():
    c = app_check.Cleanup()
    seen = []
    c.add(lambda: seen.append("a"))
    c.add(lambda: seen.append("b"))
    c.run()
    c.run()
    assert seen == ["b", "a"]


def test_cleanup_sigue_aunque_falle_un_paso():
    c = app_check.Cleanup()
    seen = []

    def boom():
        seen.append("boom")
        raise RuntimeError("fallo")

    c.add(lambda: seen.append("ok"))
    c.add(boom)
    c.run()
    assert seen == ["boom", "ok"]


def test_rmtree_borra_carpeta_con_solo_lectura(tmp_path):
    root = tmp_path / "lib"
    root.mkdir()
    f = root / "a.txt"
    f.write_text("x", encoding="utf-8")
    os.chmod(f, stat.S_IREAD)
    app_check.rmtree(root)
    assert not root.exists()


def test_run_limpia_temporales_aunque_falle(monkeypatch, tmp_path):
    created = []
    real_mkdtemp = app_check.tempfile.mkdtemp

    def mkdtemp(prefix="app-check-"):
        d = real_mkdtemp(prefix=prefix)
        created.append(Path(d))
        return d

    monkeypatch.setattr(app_check.tempfile, "mkdtemp", mkdtemp)
    monkeypatch.setattr(app_check, "seed_library", lambda *a, **k: (_ for _ in ()).throw(RuntimeError("boom")))

    args = app_check.build_parser().parse_args([
        "--pantalla", "inicio",
        "--dist", str(tmp_path),  # existe, evita build
    ])
    # asegurar que tmp_path existe como dist
    with pytest.raises(RuntimeError, match="boom"):
        app_check.run(args)

    assert created, "no se creo ninguna carpeta temporal"
    for p in created:
        assert not p.exists(), f"quedo basura temporal: {p}"
