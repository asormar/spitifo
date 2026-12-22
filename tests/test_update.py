"""GET /api/update (update.py): aviso de version nueva con su recurso.

Todo OFFLINE: `update.check` recibe un `httpx.Client` con `MockTransport` que
imita la API de GitHub (`/releases/latest`) y el SHA256SUMS.txt de la release.
La cache en disco cae en `SPITIFO_DATA_DIR`, que cada test apunta a su
`tmp_path`.
"""
from __future__ import annotations

import json
import re
from pathlib import Path

import httpx
import pytest

from backend.app import update

SHA_WIN = "a" * 64
SHA_APK = "b" * 64
DL = "https://github.com/asormar/spitifo/releases/download/v0.14.0/"


@pytest.fixture(autouse=True)
def _entorno(monkeypatch, tmp_path):
    monkeypatch.setenv("SPITIFO_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("SPITIFO_VERSION", "0.13.0")
    monkeypatch.setattr(update, "platform", lambda: "windows")


def _github(*, tag="v0.14.0", sums=None, assets=None, fail=None, registro=None):
    names = ["spitifo-0.14.0-windows-setup.exe", "spitifo-0.14.0-android.apk", "SHA256SUMS.txt"]
    if sums is None:
        sums = f"{SHA_WIN}  spitifo-0.14.0-windows-setup.exe\n{SHA_APK}  spitifo-0.14.0-android.apk\n"

    def handler(request: httpx.Request) -> httpx.Response:
        if registro is not None:
            registro.append(str(request.url))
        if fail is not None:
            raise fail
        if request.url.host == "api.github.com":
            return httpx.Response(200, json={
                "tag_name": tag,
                "html_url": f"https://github.com/asormar/spitifo/releases/tag/{tag}",
                "assets": [
                    {"name": n, "browser_download_url": DL + n, "size": 1000 + i}
                    for i, n in enumerate(names if assets is None else assets)
                ],
            })
        return httpx.Response(200, text=sums)

    return httpx.Client(transport=httpx.MockTransport(handler))


def test_version_mayor_da_el_recurso_de_windows():
    with _github() as c:
        payload = update.check(c)
    assert payload == {
        "available": True,
        "current": "0.13.0",
        "latest": "0.14.0",
        "notes_url": "https://github.com/asormar/spitifo/releases/tag/v0.14.0",
        "asset": {"url": DL + "spitifo-0.14.0-windows-setup.exe", "sha256": SHA_WIN, "size": 1000},
    }


def test_en_android_da_el_apk(monkeypatch):
    monkeypatch.setattr(update, "platform", lambda: "android")
    with _github() as c:
        payload = update.check(c)
    assert payload["asset"] == {"url": DL + "spitifo-0.14.0-android.apk", "sha256": SHA_APK, "size": 1001}


def test_la_version_del_repositorio_es_desarrollo(monkeypatch):
    monkeypatch.setenv("SPITIFO_VERSION", "0.1.0")
    registro = []
    with _github(registro=registro) as c:
        assert update.check(c) == {"available": False, "current": "0.1.0"}
    assert registro == []


def test_dev_version_es_la_que_lleva_el_repositorio():
    # Si alguien la sube sin cambiar DEV_VERSION, las compilaciones locales
    # volverian a ofrecer la release.
    raiz = Path(__file__).resolve().parent.parent
    for ruta, patron in (
        ("desktop/src-tauri/tauri.conf.json", r'"version":\s*"([^"]+)"'),
        ("android/app/build.gradle.kts", r'versionName = "([^"]+)"'),
    ):
        texto = (raiz / ruta).read_text(encoding="utf-8")
        assert re.search(patron, texto).group(1) == update.DEV_VERSION, ruta


def test_sin_version_actual_no_pregunta(monkeypatch):
    monkeypatch.delenv("SPITIFO_VERSION")
    registro = []
    with _github(registro=registro) as c:
        assert update.check(c) == {"available": False, "current": None}
    assert registro == []


@pytest.mark.parametrize("tag", ["v0.13.0", "v0.12.9"])
def test_version_igual_o_menor_no_avisa(tag):
    with _github(tag=tag) as c:
        payload = update.check(c)
    assert payload["available"] is False
    assert "asset" not in payload


def test_sin_el_recurso_de_la_plataforma():
    with _github(assets=["spitifo-0.14.0-android.apk", "SHA256SUMS.txt"]) as c:
        assert update.check(c)["available"] is False


def test_sha256sums_sin_la_linea():
    with _github(sums=f"{SHA_APK}  spitifo-0.14.0-android.apk\n") as c:
        assert update.check(c)["available"] is False


def test_sin_sha256sums():
    with _github(assets=["spitifo-0.14.0-windows-setup.exe"]) as c:
        assert update.check(c)["available"] is False


def test_url_fuera_de_las_releases_del_repo():
    def handler(request):
        return httpx.Response(200, json={"tag_name": "v0.14.0", "assets": [
            {"name": "spitifo-0.14.0-windows-setup.exe", "size": 1,
             "browser_download_url": "https://evil.example/spitifo-0.14.0-windows-setup.exe"},
        ]})
    with httpx.Client(transport=httpx.MockTransport(handler)) as c:
        assert update.check(c)["available"] is False


@pytest.mark.parametrize("fail", [
    httpx.ConnectError("caido"),
    httpx.ReadTimeout("lento"),
])
def test_github_caido_o_lento_no_rompe(fail):
    with _github(fail=fail) as c:
        assert update.check(c) == {"available": False, "current": "0.13.0", "latest": None}


def test_github_responde_error_http():
    def handler(request):
        return httpx.Response(503)
    with httpx.Client(transport=httpx.MockTransport(handler)) as c:
        assert update.check(c)["available"] is False


def test_cache_de_una_hora_en_disco():
    registro = []
    with _github(registro=registro) as c:
        update.check(c, now=1000.0)
        n = len(registro)
        assert update.check(c, now=1000.0 + 3600 - 1)["available"] is True
        assert len(registro) == n
        update.check(c, now=1000.0 + 3600 + 1)
        assert len(registro) == 2 * n
    assert json.loads(update.cache_path().read_text())["release"]["version"] == "0.14.0"


def test_un_fallo_se_guarda_solo_unos_minutos():
    registro = []
    with _github(fail=httpx.ConnectError("caido"), registro=registro) as c:
        update.check(c, now=1000.0)
        update.check(c, now=1000.0 + 299)
        assert len(registro) == 1
        update.check(c, now=1000.0 + 301)
        assert len(registro) == 2


def test_un_fallo_no_borra_la_version_que_ya_se_conocia():
    with _github() as c:
        update.check(c, now=1000.0)
    with _github(fail=httpx.ConnectError("caido")) as c:
        assert update.check(c, now=1000.0 + 3601)["available"] is True
        assert update.check(c, now=1000.0 + 3602)["available"] is True
    with _github(tag="v0.13.0") as c:   # pasados unos minutos se vuelve a mirar
        assert update.check(c, now=1000.0 + 3601 + 301)["available"] is False


def test_cache_rota_se_ignora():
    update.cache_path().parent.mkdir(parents=True)
    update.cache_path().write_text("{no es json")
    with _github() as c:
        assert update.check(c)["available"] is True


def test_ruta(cliente, monkeypatch):
    monkeypatch.setattr(update, "check", lambda: {"available": False, "current": "0.13.0"})
    r = cliente.get("/api/update")
    assert r.status_code == 200
    assert r.json() == {"available": False, "current": "0.13.0"}
