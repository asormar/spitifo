"""Pruebas de scripts/dev/app-check.py (sin navegador)."""
from __future__ import annotations

import importlib.util
import json
import os
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]


def _load():
    path = ROOT / "scripts" / "dev" / "app-check.py"
    spec = importlib.util.spec_from_file_location("app_check", path)
    mod = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


app_check = _load()


@pytest.fixture
def temp_del_sistema(monkeypatch, tmp_path):
    """Un %TEMP% propio, para ver que queda en el."""
    system = tmp_path / "TEMP"
    system.mkdir()
    for name in ("TEMP", "TMP", "TMPDIR"):
        monkeypatch.setenv(name, str(system))
    monkeypatch.setattr(tempfile, "tempdir", None)
    return system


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


@pytest.mark.parametrize("status,body", [
    (401, "unauthorized"),
    (None, "unauthorized"),
    (404, '{"detail":"Not Found"}'),
    (200, "Not Found"),
    (500, "Internal Server Error"),
])
def test_page_problem_detecta_paginas_de_error(status, body):
    assert app_check.page_problem(status, body)


def test_page_problem_deja_pasar_la_app():
    assert app_check.page_problem(200, "Inicio\nBuscar\nTu biblioteca") is None
    # Una cancion que se llame asi no es una pagina de error.
    largo = "Tu biblioteca\n" + "Not Found - Unauthorized\n" * 10
    assert app_check.page_problem(200, largo) is None


def test_theme_script_es_una_sentencia_que_guarda_el_tema():
    # Playwright ejecuta el texto tal cual: una funcion sin llamar no hace nada.
    assert app_check.theme_script("oscuro") == "localStorage.setItem('spitifo-theme', \"dark\");"
    assert '"light"' in app_check.theme_script("claro")


def test_rmtree_borra_carpeta_con_solo_lectura(tmp_path):
    root = tmp_path / "lib"
    root.mkdir()
    f = root / "a.txt"
    f.write_text("x", encoding="utf-8")
    os.chmod(f, stat.S_IREAD)
    app_check.rmtree(root)
    assert not root.exists()


def test_work_dir_borra_todo_y_devuelve_el_entorno(temp_del_sistema):
    with pytest.raises(RuntimeError):
        with app_check.work_dir() as work:
            assert os.environ["TEMP"] == str(work / "temp")
            (work / "temp" / "playwright-artifacts-x").mkdir()
            raise RuntimeError("boom")
    assert os.environ["TEMP"] == str(temp_del_sistema)
    assert list(temp_del_sistema.iterdir()) == []


@pytest.mark.parametrize("ya_existia", [False, True])
def test_el_backend_no_toca_temp_spitifo(temp_del_sistema, ya_existia):
    shared = temp_del_sistema / "spitifo"
    if ya_existia:
        shared.mkdir()
        (shared / "de-la-app-real").write_text("x", encoding="utf-8")
    with app_check.work_dir() as work:
        # downloader.py crea su carpeta temporal al importarse.
        subprocess.run([sys.executable, "-c", "import backend.app.downloader"],
                       cwd=ROOT, env=app_check.child_env(work), check=True)
        assert (work / "temp" / "spitifo").is_dir()
    assert shared.exists() == ya_existia
    if ya_existia:
        assert [p.name for p in shared.iterdir()] == ["de-la-app-real"]


def test_child_env_no_hereda_la_app_real(monkeypatch, tmp_path):
    monkeypatch.setenv("SPITIFO_STORAGE", "drive")
    monkeypatch.setenv("SPITIFO_CACHE_DIR", "C:/cache-real")
    env = app_check.child_env(tmp_path)
    assert "SPITIFO_STORAGE" not in env
    assert env["SPITIFO_CACHE_DIR"] == str(tmp_path / "cache")


def test_add_albums_etiqueta_y_ajusta_los_veredictos(tmp_path):
    id3 = pytest.importorskip("mutagen.id3")
    folder = tmp_path / "Perf Artist 03"
    folder.mkdir()
    audio = bytes([0xFF, 0xFB, 0x90, 0x00]) + bytes(100)
    # Con una etiqueta previa, como la de ffmpeg: se sustituye, no se apila.
    old_tag = b"ID3" + bytes([4, 0, 0, 0, 0, 0, 5]) + b"XXXXX"
    (folder / "a.mp3").write_bytes(old_tag + audio)
    shard = tmp_path / ".spitifo" / "fileinfo-perf-seed-2026-10.json"
    shard.parent.mkdir()
    shard.write_text(json.dumps({"version": 1, "files": {"Perf Artist 03/a.mp3": {"bytes": 1}}}),
                     encoding="utf-8")

    app_check.add_albums(tmp_path)

    tags = id3.ID3(folder / "a.mp3")
    assert str(tags["TALB"]) == "Disco 03"
    assert str(tags["TRCK"]) == "1"
    data = (folder / "a.mp3").read_bytes()
    assert data.endswith(audio) and b"XXXXX" not in data
    record = json.loads(shard.read_text(encoding="utf-8"))["files"]["Perf Artist 03/a.mp3"]
    assert record["bytes"] == len(data)


def test_wait_ready_lee_el_puerto(tmp_path):
    out, err = tmp_path / "out", tmp_path / "err"
    out.write_text("SPITIFO_READY port=51234\n", encoding="utf-8")
    err.write_text("", encoding="utf-8")
    proc = subprocess.Popen([sys.executable, "-c", ""])
    proc.wait()
    assert app_check.wait_ready(proc, out, err, 5) == 51234


def test_wait_ready_vence_aunque_el_backend_calle(tmp_path):
    out, err = tmp_path / "out", tmp_path / "err"
    out.write_text("", encoding="utf-8")
    err.write_text("colgado importando", encoding="utf-8")
    proc = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
    try:
        with pytest.raises(RuntimeError, match=r"no quedo listo[\s\S]*colgado importando"):
            app_check.wait_ready(proc, out, err, 0.2)
    finally:
        proc.kill()
        proc.wait()


def test_run_limpia_temporales_aunque_falle(monkeypatch, temp_del_sistema, tmp_path):
    def boom(*args, **kwargs):
        assert list(temp_del_sistema.iterdir()), "no se creo ninguna carpeta temporal"
        raise RuntimeError("boom")

    monkeypatch.setattr(app_check, "seed_library", boom)
    args = app_check.build_parser().parse_args(["--pantalla", "inicio", "--dist", str(tmp_path)])
    with pytest.raises(RuntimeError, match="boom"):
        app_check.run(args)
    assert list(temp_del_sistema.iterdir()) == []
