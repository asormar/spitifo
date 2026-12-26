"""Fixtures compartidas de la suite de Spitifo.

Lo importante de este archivo son tres cosas:

1. Que la RAÍZ del repo quede importable (`backend.app...`) sin depender de cómo
   se invoque pytest.
2. Que `SPITIFO_LIBRARY` apunte a una carpeta TEMPORAL **antes** de importar
   `backend.app.downloader` (que lee la variable al importarse). Si no, los tests
   de integración ensucian la biblioteca real de la persona. La biblioteca se
   sirve por el puerto `Storage`: `get_storage()` la arma con esa variable.
3. Fixtures de apoyo que no necesitan red: un WAV/MP3 sintético con ffmpeg,
   blobs ID3 armados con mutagen, y una fuente YouTube falsa.

Ninguna fixture de red: los tests que pegan a internet están en
test_*.py marcados con `@pytest.mark.integration` y llevan timeout explícito.
"""
from __future__ import annotations

import asyncio
import atexit
import io
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import pytest

# El temp REAL del sistema, leido antes de que nada lo cambie: el lifespan del
# backend (`runtime.setup_temp_dir`) deja `tempfile.tempdir` apuntando a
# `SPITIFO_TEMP_DIR`, que es una subcarpeta de la sesion.
TEMP_DEL_SISTEMA = Path(tempfile.gettempdir())
_TEMPDIR_ORIGINAL = tempfile.tempdir

# --- 1) la raiz del repo tiene que ser importable -----------------------------
RAIZ = Path(__file__).resolve().parents[1]
if str(RAIZ) not in sys.path:
    sys.path.insert(0, str(RAIZ))

# --- 2) biblioteca temporal, seteada ANTES de importar el backend --------------
# downloader.py hace LIBRARY = Path(os.getenv("SPITIFO_LIBRARY", ...)) al ser
# importado, así que esto tiene que correr antes del primer import de backend.
LIBRARY_TEMPORAL = Path(tempfile.mkdtemp(prefix="spitifo-tests-"))
os.environ["SPITIFO_LIBRARY"] = str(LIBRARY_TEMPORAL)

# --- 2b) datos del usuario tambien temporales ----------------------------------
# `get_storage()` lee `storage.json` de la carpeta de datos y, si dice "google",
# arma Drive con los tokens guardados ahi. Sin esto, una persona con Drive
# conectado en esta maquina hace que los tests de descarga suban archivos
# falsos a SU cuenta (paso el 2026-10-17). Tambien la cache de audio, y fuera
# las variables que eligen proveedor o traen client IDs reales.
DATOS_TEMPORALES = Path(tempfile.mkdtemp(prefix="spitifo-tests-data-"))
os.environ["SPITIFO_DATA_DIR"] = str(DATOS_TEMPORALES)
os.environ["SPITIFO_CACHE_DIR"] = str(DATOS_TEMPORALES / "cache")
# Las descargas trabajan en carpetas estables `partial-*` que se guardan tras
# un error para poder retomar: los tests no pueden dejarlas en el temporal
# real del usuario (paso el 2026-11-16).
os.environ["SPITIFO_TEMP_DIR"] = str(DATOS_TEMPORALES / "tmp")
for _var in ("SPITIFO_STORAGE", "SPITIFO_GOOGLE_CLIENT_ID",
             "SPITIFO_GOOGLE_CLIENT_SECRET", "SPITIFO_YTDLP_DIR",
             "SPITIFO_YTDLP_AUTOUPDATE"):
    os.environ.pop(_var, None)


# --- 2c) limpieza de las carpetas temporales -----------------------------------
# Cada ejecucion deja dos carpetas en el %TEMP% real (la de datos con ~2.200
# archivos: journals, cola, `tmp/partial-*` y el `tmp_path` de pytest, que cae
# ahi porque el lifespan redirige `tempfile`). El servicio de perfiles de
# Windows recorre %TEMP% en cada inicio de sesion: con ~1.000 carpetas el login
# tardaba de 8 a 20 minutos (2026-12-03). Se borran al terminar la sesion y,
# al empezar, las de ejecuciones cortadas (Ctrl+C, proceso matado) con mas de
# un dia: el umbral es lo que impide borrar las de otra ejecucion viva (otra
# terminal, o un worker de pytest-xdist; hoy xdist no esta instalado, pero si
# se instala cada worker importa este conftest, crea sus propias carpetas y las
# borra en su propio `pytest_sessionfinish`/`atexit`).
PREFIJO_TEMPORALES = "spitifo-tests-"
EDAD_SOBRANTES = 24 * 3600  # segundos


def esperar_escaneo_inicial(client, plazo: float = 10.0) -> None:
    """Espera a que termine el escaneo que lanza el arranque de la app.

    Un test que crea archivos con la app ya abierta compite con ese escaneo: si
    ve solo los primeros, esa lista a medias se reutiliza durante
    `LIBRARY_SIGNATURE_TTL_S` y el primer `/api/library` sale incompleto.
    """
    fin = time.monotonic() + plazo
    tarea = client.app.state.library_state._task
    while tarea is not None and not tarea.done():
        assert time.monotonic() < fin, "el escaneo del arranque no termino"
        time.sleep(0.001)


def _reintentar_sin_solo_lectura(func, path, exc) -> None:
    """Manejador de `shutil.rmtree`: en Windows `unlink` falla con
    PermissionError si el archivo es de solo lectura. Le quita el atributo y
    reintenta; cualquier otro error se propaga (no se oculta)."""
    if isinstance(exc, tuple):  # `onerror` (Python < 3.12) pasa exc_info
        exc = exc[1]
    if isinstance(exc, FileNotFoundError):
        return  # otro proceso ya lo borro
    if not isinstance(exc, PermissionError):
        raise exc
    os.chmod(path, stat.S_IWRITE)
    func(path)


def borrar_carpeta(carpeta: Path, intentos: int = 3) -> str | None:
    """Borra `carpeta` entera. Devuelve None si quedo borrada o el error si no.

    Reintenta un par de veces: en Windows un hilo de fondo que todavia cierra
    un archivo da un PermissionError pasajero."""
    error = None
    for intento in range(intentos):
        try:
            if sys.version_info >= (3, 12):
                shutil.rmtree(carpeta, onexc=_reintentar_sin_solo_lectura)
            else:  # pragma: no cover - el .venv es 3.12
                shutil.rmtree(carpeta, onerror=_reintentar_sin_solo_lectura)
            return None
        except FileNotFoundError:
            return None
        except OSError as exc:
            error = f"{type(exc).__name__}: {exc}"
            if intento + 1 < intentos:
                time.sleep(0.5)
    return error


def borrar_sobrantes(base: Path, edad: float = EDAD_SOBRANTES,
                     ahora: float | None = None,
                     excluir: tuple[Path, ...] = ()
                     ) -> tuple[list[Path], list[tuple[Path, str]]]:
    """Borra en `base` SOLO las carpetas `spitifo-tests-*` con mas de `edad`
    segundos sin modificar. Devuelve (borradas, [(carpeta, error)])."""
    ahora = time.time() if ahora is None else ahora
    excluidas = {os.path.normcase(str(p)) for p in excluir}
    borradas: list[Path] = []
    fallos: list[tuple[Path, str]] = []
    try:
        entradas = list(os.scandir(base))
    except OSError as exc:
        return borradas, [(base, f"{type(exc).__name__}: {exc}")]
    for entrada in entradas:
        if not entrada.name.startswith(PREFIJO_TEMPORALES):
            continue
        carpeta = Path(entrada.path)
        if os.path.normcase(str(carpeta)) in excluidas:
            continue
        try:
            if entrada.is_symlink() or not entrada.is_dir(follow_symlinks=False):
                continue
            if ahora - entrada.stat(follow_symlinks=False).st_mtime <= edad:
                continue
        except OSError:
            continue  # desaparecio mientras se listaba
        error = borrar_carpeta(carpeta)
        if error is None:
            borradas.append(carpeta)
        else:
            fallos.append((carpeta, error))
    return borradas, fallos


def _avisar(config, mensaje: str) -> None:
    """Se ve en la salida pero no hace fallar la sesion."""
    reporter = config.pluginmanager.get_plugin("terminalreporter") if config else None
    if reporter is not None:
        reporter.write_line(mensaje, yellow=True)
    else:
        print(mensaje, file=sys.stderr)


def _limpiar_carpetas_de_la_sesion(config=None) -> None:
    # `tempfile` puede seguir apuntando adentro de la carpeta que se borra.
    tempfile.tempdir = _TEMPDIR_ORIGINAL
    for carpeta in (DATOS_TEMPORALES, LIBRARY_TEMPORAL):
        if not carpeta.exists():
            continue
        error = borrar_carpeta(carpeta)
        if error is not None:
            _avisar(config, f"spitifo: no se pudo borrar {carpeta}: {error}")


# Respaldo por si la sesion no llega a `pytest_sessionfinish` (error interno,
# `pytest.exit`, o un hilo de fondo que vuelve a escribir despues). No cubre
# un proceso matado: eso lo recoge `borrar_sobrantes` en la proxima ejecucion.
atexit.register(_limpiar_carpetas_de_la_sesion)


def pytest_configure(config):
    # El `tmp_path` de pytest solo cae dentro de DATOS_TEMPORALES cuando algun
    # test arranca el backend (su lifespan redirige `tempfile`). Una suite que
    # no lo arranca (p. ej. tests/test_app_check.py) dejaba `pytest-of-<usuario>`
    # en el %TEMP% real: la base va siempre a la carpeta de la sesion.
    if not config.option.basetemp:
        config.option.basetemp = str(DATOS_TEMPORALES / "pytest")


def pytest_sessionstart(session):
    # Con xdist solo el proceso principal barre: los workers arrancan a la vez y
    # se pisarian borrando las mismas carpetas viejas.
    if os.environ.get("PYTEST_XDIST_WORKER"):
        return
    _, fallos = borrar_sobrantes(
        TEMP_DEL_SISTEMA, excluir=(LIBRARY_TEMPORAL, DATOS_TEMPORALES))
    for carpeta, error in fallos:
        _avisar(session.config,
                f"spitifo: no se pudo borrar el sobrante {carpeta}: {error}")


@pytest.hookimpl(trylast=True)
def pytest_sessionfinish(session, exitstatus):
    # `trylast`: despues de que el plugin tmpdir de pytest mire su basetemp
    # (vive adentro de DATOS_TEMPORALES/tmp).
    _limpiar_carpetas_de_la_sesion(session.config)


@pytest.fixture(autouse=True)
def _sin_client_ids_reales(monkeypatch, tmp_path):
    """El `oauth_clients.json` empaquetado (gitignoreado) puede tener los IDs
    reales de la persona: ningun test lo lee."""
    from backend.app.cloud import oauth
    monkeypatch.setattr(oauth, "BUNDLED_CONFIG", tmp_path / "no-bundled.json")


@pytest.fixture(autouse=True)
def _sin_autoupdate_de_ytdlp(monkeypatch):
    """El chequeo de fondo de yt-dlp nunca pega a GitHub en los tests.

    Los tests del actualizador lo vuelven a habilitar con `monkeypatch.setenv`
    (el cuerpo del test corre despues de esta fixture, asi que gana)."""
    monkeypatch.setenv("SPITIFO_YTDLP_AUTOUPDATE", "0")


@pytest.fixture(autouse=True)
def _sin_cache_de_itunes():
    """La cache de iTunes nunca filtra resultados de un test al siguiente."""
    from backend.app.sources import clear_itunes_cache
    clear_itunes_cache()
    yield
    clear_itunes_cache()


@pytest.fixture(autouse=True)
def _sin_alias_jp(monkeypatch):
    """El matcher NO pide alias japoneses por red en los tests.

    Son best effort y viven detras de un timeout corto, pero ningun test
    deberia golpear iTunes por ellos: los casos que los prueban inyectan el
    alias directamente o usan un `MockTransport` en `ITunesSource`.
    """
    from backend.app import matcher

    async def _sin_alias(raw):
        return {}

    monkeypatch.setattr(matcher, "_aliases_for", _sin_alias)


@pytest.fixture(autouse=True)
def _sin_cache_de_letras():
    """La cache de letras (LRCLIB) no filtra entre tests."""
    from backend.app import lyrics
    lyrics.cache_clear()
    yield
    lyrics.cache_clear()


@pytest.fixture(autouse=True)
def _sin_cache_de_match_de_pista():
    """El match suelto, los candidatos de YouTube, las pistas por consulta,
    los adelantos pendientes y el circuito no filtran entre tests."""
    from backend.app import main
    main._TRACK_MATCH_CACHE.clear()
    main._TRACK_RAW_CACHE.clear()
    main._YT_CANDIDATES_CACHE.clear()
    main._SEARCH_ALL_CACHE.clear()
    main._QUERY_TRACKS.clear()
    main._breaker_reset()
    with main._prefetch_lock:
        main._prefetch_pendientes.clear()
    yield
    main._TRACK_MATCH_CACHE.clear()
    main._TRACK_RAW_CACHE.clear()
    main._YT_CANDIDATES_CACHE.clear()
    main._SEARCH_ALL_CACHE.clear()
    main._QUERY_TRACKS.clear()
    main._breaker_reset()
    with main._prefetch_lock:
        main._prefetch_pendientes.clear()

@pytest.fixture(scope="session", autouse=True)
def _cada_cliente_en_su_bucle():
    """Un `TestClient` que se apaga no cierra conexiones de otro."""
    import bucles
    with pytest.MonkeyPatch.context() as mp:
        bucles.instalar(mp)
        yield


@pytest.fixture(scope="session", autouse=True)
def _sin_hilo_de_autoupdate():
    """El lifespan no deja un hilo de autoupdate vivo.

    Duerme 10 s y recien ahi lee el entorno: despertaba en medio de OTRO test,
    con su `SPITIFO_YTDLP_DIR` y sus parches, y salia a GitHub de verdad. Con
    `delay=` explicito (el test del hilo) corre el real."""
    from backend.app import ytdlp_update

    real = ytdlp_update.start_background_check

    def _solo_a_pedido(delay=None):
        return None if delay is None else real(delay)

    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(ytdlp_update, "start_background_check", _solo_a_pedido)
        yield


@pytest.fixture(autouse=True)
def _cola_y_actividad_aisladas(monkeypatch, tmp_path):
    """Cada test con su cola de descargas y su contador de actividad.

    Con la ruta compartida, un item que un test dejaba a medias lo reanudaba el
    lifespan de otro: descargaba con yt-dlp real y avisaba actividad."""
    from backend.app import activity, downloads

    monkeypatch.setattr(downloads, "queue_path",
                        lambda: tmp_path / "downloads-queue.json")
    monkeypatch.setattr(activity, "_listeners", list(activity._listeners))
    monkeypatch.setattr(activity, "_removed_listeners",
                        list(activity._removed_listeners))

    def _limpiar():
        downloads.reset_for_tests()
        with activity._lock:
            activity._count = 0

    _limpiar()
    yield
    _limpiar()


@pytest.fixture(autouse=True)
def _primera_biblioteca_sin_servir(monkeypatch):
    """`FIRST_LIBRARY_SERVED` es una vez por proceso: abierta por un test, cada
    lifespan posterior arrancaba el precalentado de yt-dlp (hilos y red)."""
    from backend.app import main
    monkeypatch.setattr(main, "FIRST_LIBRARY_SERVED", asyncio.Event())


def esperar_precalentado(cliente) -> None:
    """Espera el `warm_small_files` que lanza el lifespan de `cliente`.

    Va en segundo plano: sin esperarlo, su `files.list` puede caer despues del
    `reset_calls()` de un test que cuenta pedidos a Drive."""
    from backend.app import main

    async def _esperar():
        loop = asyncio.get_running_loop()
        await asyncio.gather(*[
            t for t in list(main.BG_TASKS)
            if t.get_loop() is loop
            and t.get_coro().__name__ == "_warm_storage_after_ready"])

    cliente.portal.call(_esperar)


# --- tiempo maximo para cualquier test que hable con una API externa ----------
TIMEOUT_RED = 30.0


# --------------------------------------------------------------- red / ffmpeg
def ffmpeg_disponible() -> bool:
    return shutil.which("ffmpeg") is not None and shutil.which("ffprobe") is not None


def ffprobe_duracion(path: Path | str) -> float:
    """Duracion real en segundos, medida desde disco con ffprobe.

    Un 200 en la API NO prueba que el audio sea valido: esto es el contraste
    independiente que hay que hacer siempre.
    """
    r = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration",
         "-of", "default=nw=1:nk=1", str(path)],
        capture_output=True, text=True, check=True)
    return float(r.stdout.strip())


@pytest.fixture(scope="session")
def ffmpeg() -> None:
    if not ffmpeg_disponible():
        pytest.skip("ffmpeg/ffprobe no esta en el PATH: no se puede convertir")


@pytest.fixture(scope="session")
def wav_sintetico(ffmpeg, tmp_path_factory) -> Path:
    """WAV de 3s de un tono de 440Hz. No viene de la red, es sintetico."""
    dest = tmp_path_factory.mktemp("audio") / "tono.wav"
    subprocess.run(
        ["ffmpeg", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=3",
         "-ac", "1", "-ar", "44100", str(dest)],
        check=True, capture_output=True)
    assert dest.exists() and dest.stat().st_size > 0
    return dest


@pytest.fixture(scope="session")
def mp3_desde_wav(ffmpeg, wav_sintetico, tmp_path_factory) -> Path:
    """El mismo WAV convertido a MP3 con la MISMA ruta de ffmpeg que la app."""
    dest = tmp_path_factory.mktemp("audio") / "tono.mp3"
    subprocess.run(
        ["ffmpeg", "-y", "-i", str(wav_sintetico), "-vn", "-codec:a", "libmp3lame",
         "-q:a", "2", str(dest)],
        check=True, capture_output=True)
    return dest


# ------------------------------------------------------------------- ID3/tags
@pytest.fixture(scope="session")
def blob_id3() -> bytes:
    """Blob ID3 armado con mutagen: lo que `identify.parse_id3` tiene que leer."""
    from mutagen.id3 import ID3, TALB, TDRC, TIT2, TPE1

    tags = ID3()
    tags.add(TIT2(encoding=3, text="Numb"))
    tags.add(TPE1(encoding=3, text="Linkin Park"))
    tags.add(TALB(encoding=3, text="Hybrid Theory"))
    tags.add(TDRC(encoding=3, text="2000"))
    buf = io.BytesIO()
    tags.save(buf)
    return buf.getvalue()


# ------------------------------------------------------------ fuente YouTube
class FuenteYtDlpFalsa:
    """Doble de `YtDlpSource` que devuelve videos fijos, sin tocar la red.

    Es lo que permite testear el.matcher entero de forma offline, que es la
    cobertura que mas valor aporta: el matching es la logica mas delicada y la
    unica forma de no depender de YouTube es con un doble.
    """

    def __init__(self, videos: list[dict], disponible: bool = True) -> None:
        self.videos = videos
        self.disponible = disponible
        self.llamadas = 0

    def available(self) -> bool:
        return self.disponible

    async def search_candidates(self, q: str, limit: int = 40) -> list[dict]:
        self.llamadas += 1
        return list(self.videos)


class FuenteYtDlpRota(FuenteYtDlpFalsa):
    """La busqueda falla, como cuando YouTube no responde."""

    async def search_candidates(self, q: str, limit: int = 40) -> list[dict]:
        raise RuntimeError("yt-dlp: la API no respondio")


@pytest.fixture
def fake_ytdlp():
    """Factory: `fake_ytdlp([{...videos...}])` -> fuente doble."""
    return FuenteYtDlpFalsa


# ------------------------------------------------------------------- cliente
@pytest.fixture(scope="session")
def cliente():
    """TestClient de Starlette en proceso: no hace falta levantar el server.

    Sale del contexto para disparar el lifespan (registra yt-dlp) y cerrarlo.
    """
    from starlette.testclient import TestClient

    from backend.app.main import app

    with TestClient(app) as c:
        yield c


@pytest.fixture(scope="session")
def biblioteca() -> Path:
    """Carpeta donde los tests de integración dejan las descargas."""
    return LIBRARY_TEMPORAL


@pytest.fixture
def storage_temporal():
    """Factory: `storage_temporal(root)` instala un `LocalStorage` y lo restaura.

    Devuelve el adapter instalado. Al terminar el test vuelve al de siempre
    (`set_storage(None)`), asi que un test no le deja la biblioteca cambiada al
    siguiente.
    """
    from backend.app.storage import set_storage
    from backend.app.storage.local import LocalStorage

    def _instalar(root: Path):
        s = LocalStorage(root)
        set_storage(s)
        return s

    yield _instalar
    set_storage(None)
