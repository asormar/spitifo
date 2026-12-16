"""Actualizar desde la app en Windows (update_install.py, T100 / E1).

Todo OFFLINE y sin lanzar nada: GitHub se imita con `httpx.MockTransport`, la
respuesta de `GET /api/update` con una funcion que sustituye a
`update.check()` (E3), y el instalador con una funcion que solo
anota con que ruta se habria lanzado. Las carpetas de trabajo caen dentro de
`tmp_path`: la prueba no deja nada en el temporal del sistema.

Cubre:
- solo se acepta la version ofrecida y MAYOR que la instalada; nunca una igual,
  una menor, un numero raro ni una URL del cliente;
- solo se baja de las releases de Spitifo, y las redirecciones solo a los
  dominios de GitHub por https;
- el SHA-256 es obligatorio y se compara con SHA256SUMS.txt de la misma release;
  si no coincide (o falta), no se lanza nada y se borra lo bajado;
- el flujo feliz: fases, progreso, ruta absoluta y argumentos del instalador;
- la ruta HTTP (202 / 4xx) y la limpieza de carpetas viejas.
"""
from __future__ import annotations

import hashlib
import os
import subprocess
import threading
import time
from pathlib import Path

import httpx
import pytest

from backend.app import update
from backend.app import update_install as ui

CONTENIDO = b"MZ" + b"\x00" * 5000  # un "instalador" cualquiera
SHA = hashlib.sha256(CONTENIDO).hexdigest()
VERSION = "0.14.0"
NOMBRE = ui.asset_name(VERSION)
URL = ui.asset_url(VERSION)
CDN = "https://release-assets.githubusercontent.com/github-production-release-asset/1/abc"


def _oferta(**cambios) -> dict:
    info = {
        "available": True, "current": "0.13.0", "latest": VERSION,
        "notes_url": f"https://github.com/asormar/spitifo/releases/tag/v{VERSION}",
        "asset": {"url": URL, "sha256": SHA, "size": len(CONTENIDO)},
    }
    info.update(cambios)
    return info


class Github:
    """`MockTransport` que imita las descargas de una release con su redirect."""

    def __init__(self, contenido=CONTENIDO, sumas=None, cdn=CDN, **extra):
        self.contenido = contenido
        self.sumas = sumas if sumas is not None else f"{SHA}  {NOMBRE}\n"
        self.cdn = cdn
        self.pedidos: list[str] = []
        self.extra = extra

    def __call__(self, request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        self.pedidos.append(url)
        if url == URL or url == ui.sums_url(VERSION):
            return httpx.Response(302, headers={"location": self.cdn + (
                "-sums" if url.endswith("SHA256SUMS.txt") else "")})
        if url == self.cdn:
            return httpx.Response(200, content=self.contenido)
        if url == self.cdn + "-sums":
            return httpx.Response(200, content=self.sumas.encode())
        return httpx.Response(404)


class Instalador:
    """El proceso del instalador: sigue vivo hasta que se le hace salir."""

    def __init__(self):
        self.fin = threading.Event()
        self.matado = False

    def wait(self, timeout=None):
        if not self.fin.wait(timeout):
            raise subprocess.TimeoutExpired("instalador", timeout)
        return 0

    def poll(self):
        return 0 if self.fin.is_set() else None

    def salir(self):
        self.fin.set()

    def kill(self):
        self.matado = True
        self.fin.set()


def _terminar_hilos():
    for hilo in threading.enumerate():
        if hilo.name == "spitifo-update":
            hilo.join(5)


@pytest.fixture(autouse=True)
def entorno(monkeypatch, tmp_path):
    """Windows, 0.13.0 instalada, oferta de 0.14.0, carpetas en tmp_path."""
    ui.reset()
    monkeypatch.setenv("SPITIFO_VERSION", "0.13.0")
    monkeypatch.setattr(ui, "_is_windows", lambda: True)
    monkeypatch.setattr(ui, "_latest", lambda: _oferta())
    trabajo = tmp_path / "temporal"
    trabajo.mkdir()
    contador = iter(range(1000))

    def nueva() -> Path:
        carpeta = trabajo / f"{ui.WORKDIR_PREFIX}{next(contador)}"
        carpeta.mkdir()
        return carpeta

    monkeypatch.setattr(ui, "_new_workdir", nueva)
    monkeypatch.setattr(ui, "cleanup_stale", lambda *a, **k: 0)
    lanzados: list[Path] = []
    procesos: list[Instalador] = []

    def lanzar(ruta):
        lanzados.append(Path(ruta))
        procesos.append(Instalador())
        return procesos[-1]

    monkeypatch.setattr(ui, "_launch", lanzar)
    monkeypatch.setattr(ui, "_stuck", None, raising=False)
    entorno_ = type("E", (), {"trabajo": trabajo, "lanzados": lanzados,
                              "procesos": procesos})
    yield entorno_
    for proceso in procesos:
        proceso.salir()
    _terminar_hilos()
    ui.reset()


def _con_github(monkeypatch, github: Github) -> Github:
    monkeypatch.setattr(ui, "_client", lambda: httpx.Client(
        transport=httpx.MockTransport(github), follow_redirects=False))
    return github


def _esperar_fin(timeout=10.0) -> dict:
    limite = time.monotonic() + timeout
    while time.monotonic() < limite:
        estado = ui.status()
        if estado["phase"] in ("install", "error"):
            time.sleep(0.05)  # deja salir al hilo (borrado de la carpeta)
            return ui.status()
        time.sleep(0.01)
    raise AssertionError(f"la actualizacion no termino: {ui.status()}")


def _esperar_error(timeout=5.0) -> dict:
    limite = time.monotonic() + timeout
    while time.monotonic() < limite:
        if ui.status()["phase"] == "error":
            _terminar_hilos()
            return ui.status()
        time.sleep(0.01)
    raise AssertionError(f"no paso a error: {ui.status()}")


def _carpetas(entorno) -> list[Path]:
    return sorted(entorno.trabajo.iterdir())


# ----------------------------------------------------------- versiones
@pytest.mark.parametrize("texto,esperado", [
    ("0.14.0", (0, 14, 0)), ("10.2.30", (10, 2, 30)),
    ("v0.14.0", None), ("0.14", None), ("0.14.0-rc1", None), ("0.14.0 ", None),
    ("", None), (None, None), (14, None), ("0.14.0\n", None),
])
def test_parse_version(texto, esperado):
    assert ui.parse_version(texto) == esperado


def test_sumas_se_leen_en_modo_texto_y_binario():
    otro = "b" * 64
    sumas = ui.parse_sums(f"{SHA.upper()}  {NOMBRE}\r\n{otro} *spitifo-0.14.0-android.apk\n"
                          "basura\n" + "c" * 63 + "  corto\n")
    assert sumas == {NOMBRE: SHA, "spitifo-0.14.0-android.apk": otro}


# ------------------------------------------------------ rechazos de begin()
@pytest.mark.parametrize("version", [None, 14, "", "v0.14.0", "0.14", "../0.14.0",
                                     "0.14.0/../../x", {"v": 1}])
def test_version_con_forma_rara_es_400(version):
    codigo, cuerpo = ui.begin(version)
    assert codigo == 400 and cuerpo["error"] == "other"
    assert ui.status()["phase"] == "idle"


def test_fuera_de_windows_no_se_instala(monkeypatch):
    monkeypatch.setattr(ui, "_is_windows", lambda: False)
    assert ui.begin(VERSION)[0] == 501


@pytest.mark.parametrize("env", [None, "", "dev", "0.13"])
def test_sin_version_actual_valida_no_se_instala(monkeypatch, env):
    if env is None:
        monkeypatch.delenv("SPITIFO_VERSION")
    else:
        monkeypatch.setenv("SPITIFO_VERSION", env)
    assert ui.begin(VERSION)[0] == 409


@pytest.mark.parametrize("actual", ["0.14.0", "0.14.1", "0.15.0", "1.0.0", "0.99.99"])
def test_nunca_una_version_igual_o_menor(monkeypatch, actual):
    monkeypatch.setenv("SPITIFO_VERSION", actual)
    codigo, cuerpo = ui.begin(VERSION)
    assert codigo == 409 and "igual o menor" in cuerpo["detail"]
    assert ui.status()["phase"] == "idle"


def test_una_version_distinta_de_la_ofrecida_se_rechaza(monkeypatch):
    # El cliente pide 0.99.0 pero la oferta es 0.14.0: el numero no manda.
    assert ui.begin("0.99.0")[0] == 409


@pytest.mark.parametrize("oferta", [
    {"available": False},
    {"available": "yes", "latest": VERSION},
    None,
    "no soy un dict",
])
def test_sin_oferta_no_se_instala(monkeypatch, oferta):
    monkeypatch.setattr(ui, "_latest", lambda: oferta)
    assert ui.begin(VERSION)[0] == 409


def test_si_falla_la_consulta_de_la_oferta_es_502(monkeypatch):
    def rota():
        raise OSError("sin red")

    monkeypatch.setattr(ui, "_latest", rota)
    assert ui.begin(VERSION)[0] == 502


@pytest.mark.parametrize("url", [
    "https://evil.example/releases/download/v0.14.0/" + NOMBRE,
    "http://github.com/asormar/spitifo/releases/download/v0.14.0/" + NOMBRE,
    "https://github.com/otro/spitifo/releases/download/v0.14.0/" + NOMBRE,
    "https://github.com.evil.example/asormar/spitifo/releases/download/v0.14.0/" + NOMBRE,
    "https://github.com/asormar/spitifo/releases/download/v0.13.0/" + NOMBRE,
    "https://github.com/asormar/spitifo/releases/download/v0.14.0/otro.exe",
    "https://github.com/asormar/spitifo/releases/download/v0.14.0/" + NOMBRE + "?x=1",
    "",
    None,
])
def test_la_url_de_la_oferta_tiene_que_ser_la_del_recurso(monkeypatch, url):
    monkeypatch.setattr(ui, "_latest", lambda: _oferta(asset={"url": url, "sha256": SHA}))
    assert ui.begin(VERSION)[0] == 409


def test_una_actualizacion_en_marcha_rechaza_otra(monkeypatch):
    ui._set("download", 0.5)
    codigo, cuerpo = ui.begin(VERSION)
    assert codigo == 409 and "en marcha" in cuerpo["detail"]
    assert ui.status() == {"phase": "download", "progress": 0.5}


# ---------------------------------------------------------- flujo completo
def test_flujo_feliz(monkeypatch, entorno):
    github = _con_github(monkeypatch, Github())
    codigo, cuerpo = ui.begin(VERSION)
    assert (codigo, cuerpo["started"]) == (202, True)
    assert ui.status()["phase"] in ("download", "verify", "install")
    estado = _esperar_fin()
    assert estado == {"phase": "install", "progress": 1.0}
    # Se lanzo exactamente un instalador, por ruta absoluta y con el nombre del recurso.
    assert len(entorno.lanzados) == 1
    ruta = entorno.lanzados[0]
    assert ruta.is_absolute() and ruta.name == NOMBRE
    assert ruta.parent.parent == entorno.trabajo
    assert ruta.read_bytes() == CONTENIDO
    # Pidio solo el instalador y las sumas, de la release correcta, y siguio el redirect.
    assert sorted(github.pedidos) == sorted(
        [URL, CDN, ui.sums_url(VERSION), CDN + "-sums"])


def test_el_progreso_sube_durante_la_descarga(monkeypatch, entorno):
    visto: list[tuple[str, float]] = []
    original = ui._set

    def espia(fase, progreso=0.0, error=None):
        visto.append((fase, progreso))
        original(fase, progreso, error)

    monkeypatch.setattr(ui, "_set", espia)
    grande = b"MZ" + os.urandom(300_000)
    sha = hashlib.sha256(grande).hexdigest()
    monkeypatch.setattr(ui, "_latest", lambda: _oferta(
        asset={"url": URL, "sha256": sha, "size": len(grande)}))
    _con_github(monkeypatch, Github(grande, sumas=f"{sha}  {NOMBRE}\n"))
    assert ui.begin(VERSION)[0] == 202
    assert _esperar_fin()["phase"] == "install"
    fases = [f for f, _ in visto]
    assert fases.index("download") < fases.index("verify") < fases.index("install")
    descarga = [p for f, p in visto if f == "download"]
    assert all(0.0 <= p < 1.0 for p in descarga) and max(descarga) > 0.0


def test_sin_sha_ofrecido_vale_el_de_las_sumas(monkeypatch, entorno):
    monkeypatch.setattr(ui, "_latest", lambda: _oferta(asset={"url": URL}))
    _con_github(monkeypatch, Github())
    assert ui.begin(VERSION)[0] == 202
    assert _esperar_fin()["phase"] == "install"
    assert len(entorno.lanzados) == 1


def _falla(monkeypatch, entorno, github, esperado):
    _con_github(monkeypatch, github)
    assert ui.begin(VERSION)[0] == 202
    estado = _esperar_fin()
    assert estado == {"phase": "error", "progress": 0.0, "error": esperado}, estado
    assert entorno.lanzados == []
    assert _carpetas(entorno) == []  # lo bajado se borra


def test_archivo_manipulado_no_se_lanza(monkeypatch, entorno):
    _falla(monkeypatch, entorno, Github(contenido=CONTENIDO[:-1] + b"X"), "checksum")


def test_las_sumas_sin_el_instalador_no_se_lanza(monkeypatch, entorno):
    _falla(monkeypatch, entorno,
           Github(sumas=f"{SHA}  spitifo-0.14.0-android.apk\n"), "checksum")


def test_las_sumas_vacias_no_se_lanza(monkeypatch, entorno):
    _falla(monkeypatch, entorno, Github(sumas=""), "checksum")


def test_el_sha_ofrecido_distinto_de_las_sumas_no_se_lanza(monkeypatch, entorno):
    # Las sumas y el archivo son coherentes entre si, pero E3 ofrecia otro hash.
    monkeypatch.setattr(ui, "_latest", lambda: _oferta(
        asset={"url": URL, "sha256": "e" * 64, "size": len(CONTENIDO)}))
    _falla(monkeypatch, entorno, Github(), "checksum")


def test_el_archivo_y_las_sumas_de_otro_instalador(monkeypatch, entorno):
    # Un atacante que cambia el binario Y el hash ofrecido, pero no las sumas.
    otro = b"MZ" + b"evil" * 1000
    monkeypatch.setattr(ui, "_latest", lambda: _oferta(asset={
        "url": URL, "sha256": hashlib.sha256(otro).hexdigest(), "size": len(otro)}))
    _falla(monkeypatch, entorno, Github(contenido=otro), "checksum")


def test_descarga_mas_grande_de_lo_ofrecido(monkeypatch, entorno):
    _falla(monkeypatch, entorno, Github(contenido=CONTENIDO + b"extra"), "checksum")


def test_sin_red_es_un_error_de_red(monkeypatch, entorno):
    def sin_red(request):
        raise httpx.ConnectError("sin red")

    _falla(monkeypatch, entorno, sin_red, "network")


def test_un_404_es_un_error_de_red(monkeypatch, entorno):
    _falla(monkeypatch, entorno, lambda request: httpx.Response(404), "network")


def test_un_fallo_al_lanzar_es_other_y_se_limpia(monkeypatch, entorno):
    def rota(ruta):
        raise OSError("no arranca")

    monkeypatch.setattr(ui, "_launch", rota)
    _con_github(monkeypatch, Github())
    assert ui.begin(VERSION)[0] == 202
    estado = _esperar_fin()
    assert estado["phase"] == "error" and estado["error"] == "other"
    assert _carpetas(entorno) == []


def test_tras_un_error_se_puede_reintentar(monkeypatch, entorno):
    _con_github(monkeypatch, Github(contenido=b"MZ-malo"))
    assert ui.begin(VERSION)[0] == 202
    assert _esperar_fin()["phase"] == "error"
    _con_github(monkeypatch, Github())
    assert ui.begin(VERSION)[0] == 202
    assert _esperar_fin()["phase"] == "install"


def test_si_el_instalador_sale_sin_cerrar_la_app_es_un_error(monkeypatch, entorno):
    _con_github(monkeypatch, Github())
    assert ui.begin(VERSION)[0] == 202
    assert _esperar_fin()["phase"] == "install"
    entorno.procesos[0].salir()  # la app (y esta prueba) sigue viva
    assert _esperar_error() == {"phase": "error", "progress": 0.0, "error": "other"}
    assert _carpetas(entorno) == []
    assert ui.begin(VERSION)[0] == 202
    assert _esperar_fin()["phase"] == "install"
    assert len(entorno.lanzados) == 2


def test_un_instalador_colgado_caduca_y_se_puede_reintentar(monkeypatch, entorno):
    monkeypatch.setattr(ui, "INSTALL_TIMEOUT_S", 0.3, raising=False)
    _con_github(monkeypatch, Github())
    assert ui.begin(VERSION)[0] == 202
    assert _esperar_error()["error"] == "other"
    colgado = entorno.procesos[0]
    assert not colgado.matado  # si solo va lento, aun puede terminar
    assert len(_carpetas(entorno)) == 1  # esta corriendo desde ahi

    monkeypatch.setattr(ui, "INSTALL_TIMEOUT_S", 60.0, raising=False)
    assert ui.begin(VERSION)[0] == 202
    assert _esperar_fin()["phase"] == "install"
    assert colgado.matado  # nunca dos instaladores a la vez
    assert len(entorno.lanzados) == 2


def test_la_version_del_repositorio_no_instala(monkeypatch, entorno):
    # Una compilacion local lleva la version sin tocar: es desarrollo.
    monkeypatch.setenv("SPITIFO_VERSION", "0.1.0")
    monkeypatch.setattr(ui, "_latest", update.check)
    monkeypatch.setattr(update, "platform", lambda: "windows")
    monkeypatch.setattr(update, "latest", lambda *a, **k: {
        "version": VERSION, "notes_url": "", "sums": {NOMBRE: SHA},
        "assets": {NOMBRE: {"url": URL, "size": len(CONTENIDO)}}})
    assert ui.begin(VERSION)[0] == 409
    assert ui.status()["phase"] == "idle" and entorno.lanzados == []


# --------------------------------------------------- redirecciones y hosts
@pytest.mark.parametrize("destino", [
    "https://evil.example/x",
    "http://release-assets.githubusercontent.com/x",         # sin https
    "https://release-assets.githubusercontent.com:8443/x",   # otro puerto
    "https://user:pw@release-assets.githubusercontent.com/x",
    "https://github.com.evil.example/x",
    "file:///C:/Windows/System32/cmd.exe",
])
def test_una_redireccion_fuera_de_github_se_corta(monkeypatch, entorno, destino):
    github = _con_github(monkeypatch, Github(cdn=destino))
    assert ui.begin(VERSION)[0] == 202
    estado = _esperar_fin()
    assert estado["phase"] == "error" and estado["error"] == "other"
    assert entorno.lanzados == []
    # Ni siquiera llego a pedir el destino ajeno.
    assert all(p.startswith(ui.ALLOWED_PREFIX) for p in github.pedidos)


@pytest.mark.parametrize("host", ["objects.githubusercontent.com",
                                  "release-assets.githubusercontent.com"])
def test_las_redirecciones_de_github_se_siguen(monkeypatch, entorno, host):
    _con_github(monkeypatch, Github(cdn=f"https://{host}/x/abc"))
    assert ui.begin(VERSION)[0] == 202
    assert _esperar_fin()["phase"] == "install"


def test_redireccion_relativa_a_github(monkeypatch, entorno):
    # Un Location sin host se resuelve contra la URL actual (sigue en github.com).
    destino = "/asormar/spitifo/releases/download/v0.14.0/" + NOMBRE
    llamadas = []

    def manejador(request):
        llamadas.append(str(request.url))
        if str(request.url) == URL and len(llamadas) == 1:
            return httpx.Response(302, headers={"location": destino + "?r=1"})
        if str(request.url).startswith(URL):
            return httpx.Response(200, content=CONTENIDO)
        return httpx.Response(200, content=f"{SHA}  {NOMBRE}\n".encode())

    _con_github(monkeypatch, manejador)
    assert ui.begin(VERSION)[0] == 202
    assert _esperar_fin()["phase"] == "install"


def test_bucle_de_redirecciones(monkeypatch, entorno):
    _con_github(monkeypatch, lambda r: httpx.Response(302, headers={"location": str(r.url)}))
    assert ui.begin(VERSION)[0] == 202
    estado = _esperar_fin()
    assert estado["phase"] == "error" and estado["error"] == "network"


# ----------------------------------------------------------- lanzamiento
def test_se_lanza_con_ruta_absoluta_sin_shell(monkeypatch, tmp_path):
    visto = {}

    class Falso:
        def __init__(self, args, **kwargs):
            visto["args"], visto["kwargs"] = args, kwargs

    monkeypatch.undo()  # esta prueba usa _launch de verdad
    monkeypatch.setattr(ui.subprocess, "Popen", Falso)
    instalador = tmp_path / NOMBRE
    instalador.write_bytes(CONTENIDO)
    ui._launch(instalador)
    assert visto["args"][0] == str(instalador.resolve())
    assert Path(visto["args"][0]).is_absolute()
    assert visto["args"][1:] == ["/UPDATE", "/P", "/R"]
    assert visto["kwargs"]["shell"] is False
    if os.name == "nt":
        assert visto["kwargs"]["creationflags"] & 0x01000000  # sale del trabajo del shell


def test_si_no_puede_salir_del_trabajo_no_lanza(monkeypatch, tmp_path):
    if os.name != "nt":
        pytest.skip("solo Windows")
    llamadas = []

    class Falso:
        def __init__(self, args, **kwargs):
            llamadas.append(kwargs["creationflags"])
            if kwargs["creationflags"] & 0x01000000:
                raise PermissionError("el trabajo no admite breakaway")

    monkeypatch.undo()
    monkeypatch.setattr(ui.subprocess, "Popen", Falso)
    instalador = tmp_path / NOMBRE
    instalador.write_bytes(CONTENIDO)
    with pytest.raises(ui._Fail) as fallo:
        ui._launch(instalador)
    assert fallo.value.code == "other"
    assert len(llamadas) == 1  # ni un segundo intento dentro del trabajo


def test_lanzar_un_instalador_que_no_existe_falla(monkeypatch, tmp_path):
    monkeypatch.undo()
    with pytest.raises(ui._Fail):
        ui._launch(tmp_path / "no-esta.exe")


# ------------------------------------------------------------- limpieza
def test_cleanup_stale_real(tmp_path, monkeypatch):
    monkeypatch.undo()
    viejo = tmp_path / f"{ui.WORKDIR_PREFIX}viejo"
    nuevo = tmp_path / f"{ui.WORKDIR_PREFIX}nuevo"
    ajeno = tmp_path / "otra-cosa"
    for carpeta in (viejo, nuevo, ajeno):
        carpeta.mkdir()
        (carpeta / "f.exe").write_bytes(b"x")
    ahora = time.time()
    os.utime(viejo, (ahora - 3 * 3600, ahora - 3 * 3600))
    os.utime(ajeno, (ahora - 9 * 3600, ahora - 9 * 3600))
    assert ui.cleanup_stale(tmp_path) == 1
    assert not viejo.exists() and nuevo.exists() and ajeno.exists()
    assert ui.cleanup_stale(tmp_path / "no-existe") == 0


# ------------------------------------------------------------- las rutas
def test_ruta_install_202_y_status(cliente, monkeypatch, entorno):
    _con_github(monkeypatch, Github())
    r = cliente.post("/api/update/install", json={"version": VERSION})
    assert r.status_code == 202 and r.json() == {"started": True, "version": VERSION}
    estado = _esperar_fin()
    assert cliente.get("/api/update/status").json() == estado == {
        "phase": "install", "progress": 1.0}


def test_ruta_install_rechaza_lo_que_no_es_valido(cliente, entorno):
    assert cliente.post("/api/update/install", json={"version": "0.13.0"}).status_code == 409
    assert cliente.post("/api/update/install", json={"version": "x"}).status_code == 400
    assert cliente.post("/api/update/install", json={}).status_code == 400
    assert cliente.post("/api/update/install", json=["0.14.0"]).status_code == 400
    assert cliente.post("/api/update/install", content=b"no json").status_code == 400
    assert cliente.get("/api/update/status").json() == {"phase": "idle", "progress": 0.0}


def test_ruta_install_solo_acepta_post(cliente):
    # 405 o 404 (si hay frontend compilado, su Mount atrapa lo que no encaja):
    # lo que importa es que un GET no arranque nada.
    assert cliente.get("/api/update/install").status_code in (404, 405)
    assert cliente.post("/api/update/status").status_code in (404, 405)
    assert ui.status()["phase"] == "idle"


def test_latest_pide_la_oferta_al_modulo_de_e3():
    """La instalacion vuelve a pedir la oferta a `update.check()`, la misma de
    `GET /api/update` (el resto de pruebas sustituyen `_latest`, asi que aqui
    se mira el codigo): el nombre tiene que existir de verdad."""
    import inspect
    from backend.app import update, update_install
    assert callable(update.check)
    src = inspect.getsource(update_install)
    assert "return update.check()" in src
