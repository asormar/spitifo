"""El reproductor de YouTube preparado para QuickJS se guarda y se reusa.

Todo OFFLINE y con el proveedor QuickJS real de yt-dlp: solo se falsean la
descarga del reproductor, los scripts del solver y el proceso `qjs`.
"""
from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import types
from pathlib import Path

import pytest

pytest.importorskip("yt_dlp")

import yt_dlp
from yt_dlp.extractor.youtube.jsc._builtin import quickjs
from yt_dlp.extractor.youtube.jsc.provider import (
    JsChallengeProviderError,
    JsChallengeRequest,
    JsChallengeType,
    NChallengeInput,
)

from backend.app import ytdlp_source

try:
    from backend.app import ytdlp_player_cache as cache
except ImportError:  # sin el modulo, la prueba que cuenta corre igual (y falla)
    cache = None

PLAYER_URL = "https://www.youtube.com/s/player/abcdef12/player_ias.vflset/base.js"
FULL = "function player(){/* entero */}"
PREPARED = "function prepared(){/* preparado */}"
QJS = quickjs.QuickJSJCP


@pytest.fixture(autouse=True)
def _carpeta(tmp_path, monkeypatch):
    monkeypatch.setenv("SPITIFO_CACHE_DIR", str(tmp_path / "cache"))


class Motor:
    """Lo que qjs recibiria; contesta como el solver."""

    def __init__(self):
        self.full = 0
        self.prepared = 0
        self.downloads = 0
        #: que hace con un reproductor preparado: "ok", "throw", "error", "junk"
        self.on_prepared = "ok"
        self.on_full = "ok"

    def run(self, stdin: str) -> str:
        # `jsc.default(...)` o `jsc(...)`, segun la version de yt-dlp.
        llamada = stdin[stdin.index("console.log(JSON.stringify("):]
        data = json.JSONDecoder().raw_decode(llamada, llamada.index("{"))[0]
        prepared = data["type"] == "preprocessed"
        if prepared:
            self.prepared += 1
        else:
            self.full += 1
        how = self.on_prepared if prepared else self.on_full
        if how == "throw":
            raise JsChallengeProviderError("qjs: SyntaxError")
        if how == "junk":
            return "no es json"
        responses = [
            {"type": "error", "error": "Failed to extract n function"} if how == "error"
            else {"type": "result", "data": {c: c[::-1] for c in r["challenges"]}}
            for r in data["requests"]]
        out = {"type": "result", "responses": responses}
        if not prepared:
            out["preprocessed_player"] = PREPARED
        return json.dumps(out)


def script(name: str):
    return types.SimpleNamespace(code=f"// {name}", hash=f"hash-{name}")


def proveedor(motor: Motor, solver: str = "1"):
    """Un proveedor nuevo, como el de cada `YoutubeDL`."""
    ydl = yt_dlp.YoutubeDL({"quiet": True, "no_warnings": True})
    ie = ydl.get_info_extractor("Youtube")
    logger = types.SimpleNamespace(**{n: lambda *a, **k: None
                                      for n in ("debug", "info", "warning", "error", "trace")})
    p = QJS(ie, logger, {})
    p.__dict__["_lib_script"] = script("lib" + solver)
    p.__dict__["_core_script"] = script("core" + solver)

    def descarga(video_id, player_url):
        motor.downloads += 1
        return FULL

    p._get_player = descarga
    p._run_js_runtime = motor.run
    return p


def resolver(provider, url: str = PLAYER_URL):
    request = JsChallengeRequest(JsChallengeType.N, NChallengeInput(url, ["abc"]), "vid")
    return [r.response.output.results if r.response else str(r.error)
            for r in provider._real_bulk_solve([request])]


OK = [{"abc": "cba"}]


def entradas():
    d = cache.directory()
    return sorted(p for p in d.glob("player-*.js")) if d.exists() else []


# ------------------------------------------------------------- lo que se gana
def test_el_reproductor_entero_solo_va_al_motor_una_vez():
    # Lo que hace la app al arrancar. En main: 2 veces.
    ytdlp_source._import_yt_dlp_sync()
    motor = Motor()
    assert resolver(proveedor(motor)) == OK
    assert resolver(proveedor(motor)) == OK
    assert (motor.full, motor.prepared, motor.downloads) == (1, 1, 1)


@pytest.fixture
def instalada():
    assert cache.cache_prepared_player() is True
    assert cache.cache_prepared_player() is True  # dos veces no envuelve dos


def test_un_reproductor_nuevo_se_prepara_una_vez(instalada):
    motor = Motor()
    otro = PLAYER_URL.replace("abcdef12", "99999999")
    for url in (PLAYER_URL, otro, PLAYER_URL, otro):
        assert resolver(proveedor(motor), url) == OK
    assert (motor.full, motor.prepared, len(entradas())) == (2, 2, 2)


def test_otro_solver_u_otra_version_de_yt_dlp_no_reusan(instalada, monkeypatch):
    motor = Motor()
    resolver(proveedor(motor))
    resolver(proveedor(motor, solver="2"))
    assert (motor.full, motor.prepared) == (2, 0)

    # El actualizador dejo otra version: la clase es otra y se vuelve a instalar.
    envuelto = QJS._real_bulk_solve
    original = next(c.cell_contents for c in envuelto.__closure__
                    if getattr(c.cell_contents, "__name__", "") == "_real_bulk_solve")
    monkeypatch.setattr(QJS, "_real_bulk_solve", original)
    monkeypatch.setattr("yt_dlp.version.__version__", "2999.01.01")
    assert cache.cache_prepared_player() is True
    resolver(proveedor(motor))
    assert (motor.full, motor.prepared) == (3, 0)


# ------------------------------------------------- una entrada mala no atasca
@pytest.mark.parametrize("danar", [
    lambda b: b[:len(b) // 2],          # cortada
    lambda b: b"",                      # vacia
    lambda b: b"\x00" * len(b),         # basura
    lambda b: b.replace(b"prepared", b"PREPARED"),  # un byte cambiado
    lambda b: b"\xff\xfe\n\xff",
], ids=["cortada", "vacia", "ceros", "alterada", "binaria"])
def test_una_entrada_danada_se_ignora_y_se_rehace(instalada, danar):
    motor = Motor()
    resolver(proveedor(motor))
    (entrada,) = entradas()
    buena = entrada.read_bytes()
    entrada.write_bytes(danar(buena))
    assert resolver(proveedor(motor)) == OK
    assert (motor.full, motor.prepared) == (2, 0)
    assert entrada.read_bytes() == buena


@pytest.mark.parametrize("fallo", ["throw", "error", "junk"])
def test_si_el_guardado_no_sirve_al_solver_se_resuelve_con_el_completo(instalada, fallo):
    motor = Motor()
    resolver(proveedor(motor))
    motor.on_prepared = fallo
    assert resolver(proveedor(motor)) == OK       # en la misma llamada
    assert (motor.full, motor.prepared, motor.downloads) == (2, 1, 2)
    motor.on_prepared = "ok"
    assert resolver(proveedor(motor)) == OK       # y la entrada quedo rehecha
    assert (motor.full, motor.prepared) == (2, 2)


def test_un_solver_roto_no_deja_nada_guardado(instalada):
    motor = Motor()
    resolver(proveedor(motor))
    motor.on_prepared = motor.on_full = "error"
    assert resolver(proveedor(motor)) == ["Failed to extract n function"]
    assert entradas() == []


@pytest.mark.parametrize("fallo", ["throw", "error", "junk"])
def test_un_fallo_con_el_completo_sale_igual_y_no_se_guarda(instalada, fallo):
    motor = Motor()
    motor.on_full = fallo
    if fallo == "error":
        assert resolver(proveedor(motor)) == ["Failed to extract n function"]
    else:
        with pytest.raises((JsChallengeProviderError, ValueError)):
            resolver(proveedor(motor))
    assert (motor.full, entradas()) == (1, [])


def test_el_proveedor_queda_como_estaba(instalada):
    provider = proveedor(Motor())
    ie = provider.ie
    resolver(provider)
    resolver(provider)
    assert provider.ie is ie
    assert provider._ENABLE_PREPROCESSED_PLAYER_CACHE is False


def test_la_cache_de_yt_dlp_no_recibe_el_reproductor(instalada, monkeypatch):
    provider = proveedor(Motor())
    usos = []
    real = types.SimpleNamespace(
        load=lambda *a, **k: usos.append(a[1]),
        store=lambda *a, **k: usos.append(a[1]))
    monkeypatch.setattr(type(provider.ie), "cache", property(lambda self: real))
    resolver(provider)
    resolver(provider)
    assert not [k for k in usos if str(k).startswith("player:")]


# ------------------------------------------------------------------- el disco
def test_solo_se_podan_los_archivos_propios(instalada):
    carpeta = cache.directory()
    carpeta.mkdir(parents=True)
    ajeno = carpeta / "player-notas.js"
    ajeno.write_text("de otro")
    viejo_tmp, nuevo_tmp = carpeta / "player-abc.tmp", carpeta / "player-def.tmp"
    viejo_tmp.write_text("x")
    nuevo_tmp.write_text("x")
    os.utime(viejo_tmp, (1, 1))
    claves = [f"{i:064x}" for i in range(cache.KEEP + 2)]
    for i, clave in enumerate(claves):
        cache.save(clave, "codigo")
        os.utime(carpeta / f"player-{clave}.js", (1000 + i, 1000 + i))
    assert cache.load(claves[2]) == "codigo"          # usarla la rejuvenece
    cache.save("f" * 64, "codigo")
    quedan = {p.name for p in carpeta.iterdir()}
    assert quedan == {"player-notas.js", "player-def.tmp", f"player-{'f' * 64}.js",
                      f"player-{claves[2]}.js", f"player-{claves[-1]}.js"}


def test_una_entrada_enorme_no_se_guarda(instalada, monkeypatch):
    monkeypatch.setattr(cache, "MAX_BYTES", 3)
    cache.save("a" * 64, "demasiado")
    assert entradas() == []


def test_carpeta_imposible_de_escribir(instalada, tmp_path, monkeypatch):
    (tmp_path / "archivo").write_text("")
    monkeypatch.setenv("SPITIFO_CACHE_DIR", str(tmp_path / "archivo"))
    motor = Motor()
    assert resolver(proveedor(motor)) == OK
    assert resolver(proveedor(motor)) == OK
    assert motor.full == 2


@pytest.mark.parametrize("donde", ["fdopen", "replace"])
def test_disco_lleno_no_deja_restos(instalada, monkeypatch, donde):
    real = os.fdopen

    class Lleno:
        def __init__(self, fd, mode):
            self.f = real(fd, mode)

        def __enter__(self):
            return self

        def __exit__(self, *a):
            self.f.close()

        def write(self, data):
            raise OSError(28, "No space left on device")

    def sin_sitio(*a):
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(cache.os, donde, Lleno if donde == "fdopen" else sin_sitio)
    assert resolver(proveedor(Motor())) == OK
    assert list(cache.directory().iterdir()) == []


def test_dos_escrituras_a_la_vez(instalada):
    codigo = "x" * 2_000_000
    hilos = [threading.Thread(target=cache.save, args=("b" * 64, codigo)) for _ in range(8)]
    for h in hilos:
        h.start()
    for h in hilos:
        h.join()
    assert cache.load("b" * 64) == codigo
    assert [p.name for p in cache.directory().iterdir()] == [f"player-{'b' * 64}.js"]


def test_un_temporal_de_un_proceso_matado_se_borra_despues(instalada):
    carpeta = cache.directory()
    carpeta.mkdir(parents=True)
    resto = carpeta / "player-muerto.tmp"
    resto.write_bytes(b"a medias")
    os.utime(resto, (time.time() - 3600,) * 2)
    cache.save("c" * 64, "codigo")
    assert not resto.exists()


def test_en_android_va_a_la_cache_del_sistema(tmp_path, monkeypatch):
    monkeypatch.delenv("SPITIFO_CACHE_DIR")
    monkeypatch.setenv("SPITIFO_PLATFORM", "android")
    monkeypatch.setenv("TMPDIR", str(tmp_path))
    assert cache.directory() == tmp_path / "yt-player"


# --------------------------------------------- otro yt-dlp: todo como siempre
@pytest.fixture
def sin_instalar(monkeypatch):
    """La clase como la trae yt-dlp, aunque otro test ya la haya envuelto."""
    actual = QJS.__dict__.get("_real_bulk_solve")
    if actual is not None:
        monkeypatch.delattr(QJS, "_real_bulk_solve")
    return QJS._real_bulk_solve


def test_sin_el_modulo(monkeypatch):
    monkeypatch.setitem(sys.modules, "yt_dlp.extractor.youtube.jsc._builtin.quickjs", None)
    assert cache.cache_prepared_player() is False


@pytest.mark.parametrize("falta", ["_ENABLE_PREPROCESSED_PLAYER_CACHE", "_CACHE_SECTION",
                                   "_real_bulk_solve", "QuickJSJCP"])
def test_sin_un_atributo(sin_instalar, monkeypatch, falta):
    if falta == "QuickJSJCP":
        monkeypatch.delattr(quickjs, falta)
    else:
        base = next(c for c in QJS.__mro__ if falta in c.__dict__)
        monkeypatch.delattr(base, falta)
    assert cache.cache_prepared_player() is False


@pytest.mark.parametrize("otro", [
    # otra firma
    lambda self, requests, player=None: self._ENABLE_PREPROCESSED_PLAYER_CACHE
    and self.ie.cache.load() and self.ie.cache.store(),
    # ya no usa `self.ie.cache`
    lambda self, requests: self._ENABLE_PREPROCESSED_PLAYER_CACHE,
], ids=["firma", "cuerpo"])
def test_un_metodo_distinto_no_se_toca(sin_instalar, monkeypatch, otro):
    monkeypatch.setattr(QJS, "_real_bulk_solve", otro)
    assert cache.cache_prepared_player() is False
    assert QJS._real_bulk_solve is otro


def test_sin_los_scripts_del_solver(instalada):
    # Instalacion nueva: no hay `yt_dlp_ejs`; yt-dlp rechaza como siempre.
    motor = Motor()
    provider = proveedor(motor)
    del provider.__dict__["_lib_script"], provider.__dict__["_core_script"]

    class SinScripts(Exception):
        pass

    def sin_script(kind):
        raise SinScripts()

    provider._get_script = sin_script
    with pytest.raises(SinScripts):
        resolver(provider)
    assert entradas() == []


# ------------------------------------------------- el archivo que carga qjs
LIB = "const lib = {nombre: 'lib'};"
CORE = ("function jsc(d) { return {type: 'result', responses: d.requests.map(r => "
        "({type: 'result', data: Object.fromEntries(r.challenges.map(c => "
        "[c, d.preprocessed_player + lib.nombre + c]))}))}; }")
RARO = 'function p(){ return "comillas, \\ barra, \u00f1 \u2028 \U0001f600" }\n'


class Lanzador:
    """Hace de `_run_js_runtime` y de `qjs -I`: apunta que se cargo."""

    def __init__(self, motor, monkeypatch):
        self.motor, self.temporales, self.cargados = motor, 0, []
        self.falla = None
        monkeypatch.setattr(cache, "_run_file", self.con_archivo, raising=False)

    def temporal(self, stdin):
        self.temporales += 1
        return self.motor.run(stdin)

    def con_archivo(self, qjs, path, call):
        archivo = path.read_bytes()
        self.cargados.append((archivo, call))
        if self.falla is not None:
            if isinstance(self.falla, BaseException):
                raise self.falla
            return self.falla
        literal = archivo.splitlines()[-1].decode().split(" = ", 1)[1][:-1]
        assert call.count("globalThis.__spitifo_pp") == 1
        return self.motor.run(call.replace("globalThis.__spitifo_pp", literal))


@pytest.fixture
def lanzador(instalada, monkeypatch):
    monkeypatch.setattr(cache, "_split_off", False, raising=False)
    monkeypatch.setattr(cache, "_WINDOWS", True, raising=False)
    monkeypatch.setattr(QJS, "runtime_info", types.SimpleNamespace(path="qjs"))
    return Lanzador(Motor(), monkeypatch)


def pedir(lanzador, **kwargs):
    p = proveedor(lanzador.motor, **kwargs)
    p._run_js_runtime = lanzador.temporal
    salida = resolver(p)
    assert p._run_js_runtime == lanzador.temporal  # queda como estaba
    return salida


def test_con_el_guardado_no_se_vuelve_a_escribir_el_reproductor(lanzador, monkeypatch):
    # En main: un temporal con el reproductor entero por extraccion.
    escritos = []
    real = getattr(cache, "_write", None)
    monkeypatch.setattr(cache, "_write", raising=False, value=lambda path, data:
                        escritos.append(len(data)) or real(path, data))
    assert [pedir(lanzador) for _ in range(5)] == [OK] * 5
    assert (lanzador.temporales, len(escritos), len(lanzador.cargados)) == (1, 1, 4)
    assert all(len(call) < 400 and PREPARED not in call
               for _, call in lanzador.cargados)


def test_fuera_de_windows_qjs_se_lanza_como_siempre(lanzador, monkeypatch):
    monkeypatch.setattr(cache, "_WINDOWS", False)
    assert [pedir(lanzador) for _ in range(3)] == [OK] * 3
    assert (lanzador.motor.full, lanzador.temporales, lanzador.cargados) == (1, 3, [])


@pytest.mark.parametrize("fallo", [
    OSError(13, "bloqueado"), RuntimeError("qjs 1: unknown option '-I'"),
    subprocess.TimeoutExpired("qjs", 15), "", "no es json", '{"type": "error"}',
], ids=["bloqueado", "sin-I", "colgado", "mudo", "basura", "error"])
def test_si_qjs_no_puede_con_el_archivo_va_como_siempre(lanzador, fallo):
    pedir(lanzador)
    lanzador.falla = fallo
    assert pedir(lanzador) == OK                       # en la misma llamada
    assert (lanzador.motor.full, lanzador.temporales, len(entradas())) == (1, 2, 1)
    assert pedir(lanzador) == OK                       # y no lo vuelve a probar
    assert len(lanzador.cargados) == 1


def test_un_reproductor_rechazado_no_apaga_el_archivo(lanzador):
    pedir(lanzador)
    lanzador.motor.on_prepared = "error"
    assert pedir(lanzador) == OK
    assert (lanzador.motor.full, cache._split_off) == (2, False)


@pytest.mark.parametrize("danar", [
    lambda p: p.unlink(),
    lambda p: p.write_bytes(p.read_bytes()[:40]),
    lambda p: p.write_bytes(p.read_bytes().replace(b"core1", b"CORE1")),
], ids=["borrado", "cortado", "alterado"])
def test_qjs_solo_carga_lo_que_iria_en_el_temporal(lanzador, monkeypatch, danar):
    pedir(lanzador)
    (entrada,) = entradas()
    buena = entrada.read_bytes()
    real = cache._load

    def y_luego_cambia(key):              # entre leerlo y lanzar qjs
        leido = real(key)
        danar(entrada)
        return leido

    monkeypatch.setattr(cache, "_load", y_luego_cambia)
    assert pedir(lanzador) == OK
    assert [a for a, _ in lanzador.cargados] == [buena]


@pytest.mark.skipif(os.name != "nt", reason="solo Windows lo impide")
def test_mientras_qjs_corre_no_se_puede_reemplazar_ni_borrar(lanzador, monkeypatch):
    pedir(lanzador)
    (entrada,) = entradas()
    otro = entrada.with_name("otro")
    otro.write_bytes(b"otro")
    visto = []

    def intentar(qjs, path, call):
        for cambiar in (lambda: os.replace(otro, path), path.unlink):
            with pytest.raises(OSError):
                cambiar()
        visto.append(True)
        return lanzador.con_archivo(qjs, path, call)

    monkeypatch.setattr(cache, "_run_file", intentar)
    assert pedir(lanzador) == OK
    assert visto


def test_no_se_puede_escribir_el_archivo_pero_se_resuelve(lanzador, monkeypatch):
    pedir(lanzador)
    (entrada,) = entradas()
    vieja = entrada.read_bytes().splitlines()[-1].split(b" = ", 1)[1][:-1]
    cuerpo = json.loads(vieja).encode()
    entrada.write_bytes(hashlib.sha256(cuerpo).hexdigest().encode() + b"\n" + cuerpo)
    monkeypatch.setattr(cache, "_write", lambda *a: False)   # disco lleno
    assert pedir(lanzador) == OK
    assert (lanzador.cargados, lanzador.temporales, cache._split_off) == ([], 2, False)


def test_una_entrada_del_formato_anterior_se_convierte(lanzador):
    pedir(lanzador)
    (entrada,) = entradas()
    nueva = entrada.read_bytes()
    cuerpo = PREPARED.encode()
    entrada.write_bytes(hashlib.sha256(cuerpo).hexdigest().encode() + b"\n" + cuerpo)
    assert pedir(lanzador) == OK
    assert (lanzador.motor.full, entradas()) == (1, [entrada])
    assert entrada.read_bytes() == nueva
    assert [a for a, _ in lanzador.cargados] == [nueva]


@pytest.mark.parametrize("cambio", [
    lambda self, stdin, extra=None: self.runtime_info and "--script",
    lambda self, stdin: self.runtime_info and "--otra",
    lambda self, stdin: "--script",
], ids=["firma", "orden", "runtime"])
def test_si_yt_dlp_lanza_qjs_de_otra_forma_no_se_imita(sin_instalar, monkeypatch, cambio):
    monkeypatch.setattr(QJS, "_run_js_runtime", cambio)
    assert cache._can_split(QJS) is False
    assert cache.cache_prepared_player() is True
    monkeypatch.setattr(cache, "_run_file",
                        lambda *a: pytest.fail("no debia lanzar qjs"))
    motor = Motor()
    assert [resolver(proveedor(motor)) for _ in range(2)] == [OK] * 2
    assert (motor.full, motor.prepared) == (1, 1)


def test_yt_dlp_de_hoy_se_puede_imitar():
    assert cache._can_split(QJS) is True


# ----------------------------------------------------------- con un qjs de verdad
RAIZ = Path(__file__).resolve().parents[1]
QJS_REAL = next((str(p) for p in (os.getenv("SPITIFO_QJS"), RAIZ / "desktop/qjs/qjs.exe")
                 if p and Path(p).is_file()), None)


@pytest.mark.skipif(QJS_REAL is None, reason="sin qjs")
@pytest.mark.parametrize("carpeta", ["con espacios", "Jos\u00e9 Nu\u00f1ez (1) & 100%"])
def test_qjs_da_lo_mismo_con_el_archivo_que_con_el_temporal(
        instalada, monkeypatch, tmp_path, carpeta):
    monkeypatch.setattr(cache, "_split_off", False)
    monkeypatch.setattr(cache, "_WINDOWS", True)
    monkeypatch.setenv("SPITIFO_CACHE_DIR", str(tmp_path / carpeta / "cache"))
    monkeypatch.setattr(QJS, "runtime_info",
                        types.SimpleNamespace(path=QJS_REAL, name="quickjs-ng",
                                              version_tuple=(0, 17, 0)))
    head = f"{LIB}\n{CORE}\n"
    peticiones = [{"type": "n", "challenges": ["abc", "d\u00e9"]},
                  {"type": "sig", "challenges": ["xyz"]}]
    llamada = "console.log(JSON.stringify(jsc(%s)));\n        " % json.dumps(
        {"type": "preprocessed", "preprocessed_player": RARO, "requests": peticiones})
    cache.save("a" * 64, RARO, head)
    p = proveedor(Motor())
    del p.__dict__["_run_js_runtime"]
    real = p._run_js_runtime
    hoy = real(head + llamada)

    class Guardado:
        head, literal = "", cache._load("a" * 64)[1]

    run = cache._runner(p, lambda stdin: pytest.fail("cayo al temporal"),
                        Guardado(), "a" * 64)
    assert run(head + llamada) == hoy
    assert cache._split_off is False


def test_varios_a_la_vez_mientras_otro_la_reescribe(lanzador):
    pedir(lanzador)
    (entrada,) = entradas()
    clave, salidas = entrada.stem.removeprefix("player-"), []
    hilos = [threading.Thread(target=lambda: salidas.append(pedir(lanzador)))
             for _ in range(8)]
    hilos += [threading.Thread(target=cache.save, args=(clave, PREPARED, "// lib1\n"))
              for _ in range(4)]
    for h in hilos:
        h.start()
    for h in hilos:
        h.join()
    assert salidas == [OK] * 8
    assert (lanzador.motor.full, cache._split_off) == (1, False)
    assert [p.name for p in cache.directory().iterdir()] == [entrada.name]


@pytest.mark.skipif(QJS_REAL is None, reason="sin qjs")
@pytest.mark.parametrize("head", ["while (true) {}\n", "esto no es js(\n"],
                         ids=["colgado", "no-carga"])
def test_un_qjs_de_verdad_que_falla_o_se_cuelga_se_mata(
        instalada, monkeypatch, tmp_path, head):
    monkeypatch.setattr(cache, "_split_off", False)
    monkeypatch.setattr(cache, "_WINDOWS", True)
    monkeypatch.setattr(cache, "RUN_TIMEOUT_S", 1)
    monkeypatch.setattr(QJS, "runtime_info", types.SimpleNamespace(path=QJS_REAL))
    temporales = tmp_path / "tmp"
    temporales.mkdir()
    monkeypatch.setattr(tempfile, "tempdir", str(temporales))
    cache.save("a" * 64, "p", head)
    bien = json.dumps({"type": "result", "responses": []})

    class Guardado:
        head, literal = "", cache._load("a" * 64)[1]

    run = cache._runner(proveedor(Motor()), lambda stdin: bien, Guardado(), "a" * 64)
    assert run(head + 'console.log(JSON.stringify("p"))') == bien
    assert cache._split_off is True
    assert list(temporales.iterdir()) == []
