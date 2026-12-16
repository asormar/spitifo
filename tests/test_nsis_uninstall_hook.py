"""El hook NSIS de desinstalacion (desktop/src-tauri/windows/hooks.nsh).

Tauri deja `%LOCALAPPDATA%\\Spitifo` (ajustes, cache, sesion de Drive cifrada)
al desinstalar: su plantilla hace `RMDir "$INSTDIR"` sin `/r` y su casilla
"borrar datos" solo conoce las carpetas del identificador. El hook los borra,
con tres limites que estos tests fijan leyendo el .nsh (el desinstalador de
verdad se prueba a mano, ver docs/release.md):

- nunca la musica: la biblioteca es `Music\\Spitifo` y ninguna orden toca
  `$INSTDIR` (que el usuario puede haber puesto en cualquier carpeta) de forma
  recursiva;
- nunca al actualizar (`/UPDATE`) ni cuando el instalador corre el
  desinstalador en el sitio (`_?=`);
- solo nombres conocidos: lo que el backend escribe en su carpeta de datos.
"""
from __future__ import annotations

import re
from pathlib import Path

from backend.app import downloads, stable_port, stream_direct
from backend.app.cloud import index_journal, oauth, settings
from backend.app.cloud.tokens import default_data_dir
from backend.app.library_snapshot import DB_FILE

ROOT = Path(__file__).resolve().parent.parent
HOOKS = (ROOT / "desktop/src-tauri/windows/hooks.nsh").read_text("utf-8")
CONF = (ROOT / "desktop/src-tauri/tauri.conf.json").read_text("utf-8")
TAURI_BACKEND = (ROOT / "desktop/src-tauri/src/backend.rs").read_text("utf-8")


def _macro(name: str) -> str:
    """Cuerpo de `!macro <name> ... !macroend`, sin comentarios."""
    m = re.search(rf"^!macro {name}\b.*?^!macroend", HOOKS, re.S | re.M)
    assert m, f"falta la macro {name}"
    return "\n".join(line for line in m.group(0).splitlines()
                     if not line.lstrip().startswith(";"))


def _lines(text: str) -> list[str]:
    return [line.strip() for line in text.splitlines() if line.strip()]


def test_el_hook_esta_enchufado_en_tauri():
    assert '"installerHooks": "./windows/hooks.nsh"' in CONF
    assert "!macro NSIS_HOOK_POSTUNINSTALL" in HOOKS


def test_la_carpeta_de_datos_es_la_del_backend():
    """El .nsh y `default_data_dir()` apuntan al mismo sitio en Windows."""
    assert re.search(r'^!define SPITIFO_DATA_DIR "\$LOCALAPPDATA\\Spitifo"$',
                     HOOKS, re.M)
    # `default_data_dir` en win32 es %LOCALAPPDATA%\Spitifo.
    src = (ROOT / "backend/app/cloud/tokens.py").read_text("utf-8")
    assert 'Path(local) / "Spitifo"' in src
    assert callable(default_data_dir)


def test_borra_cada_nombre_que_el_backend_escribe():
    wipe = _macro("SPITIFO_WIPE_DATA")
    esperados = {
        # Constantes del backend: si cambian, el test falla y el hook se
        # actualiza.
        settings.STORAGE_FILE,
        stable_port.PORT_FILE,
        f"{stable_port.PORT_FILE}.tmp",
        stream_direct.STATE_FILE,
        oauth.CLIENT_CONFIG_FILE,
        DB_FILE,
        downloads.queue_path().name,
        index_journal.PREFIX,
        "device_id", "drive-merge-",
        "tokens", "cache", "snapshots", "yt-dlp", "youtube",
    }
    for nombre in esperados:
        assert nombre in wipe, f"el hook no borra {nombre!r}"


def test_solo_borra_bajo_la_carpeta_de_datos_o_el_identificador():
    """Toda orden destructiva apunta a una ruta conocida, nunca a $INSTDIR."""
    wipe = _macro("SPITIFO_WIPE_DATA")
    permitidos = (
        "${SPITIFO_DATA_DIR}", "$LOCALAPPDATA\\${BUNDLEID}",
        "$APPDATA\\${BUNDLEID}", "$APPDATA\\${PRODUCTNAME}", "$TEMP\\spitifo",
    )
    for line in _lines(wipe) + _lines(_macro("SPITIFO_WIPE_DIR")):
        m = re.match(r'(Delete|RMDir(?: /r)?)\s+"([^"]+)"', line)
        if not m:
            continue
        ruta = m.group(2)
        if m.group(1) == "RMDir" and ruta == "$INSTDIR":
            continue  # sin /r: solo si esta vacia
        if ruta.startswith("${path}"):  # el macro auxiliar: sus llamadas se ven abajo
            continue
        assert ruta.startswith(permitidos), f"ruta fuera de lo permitido: {line}"
    for line in _lines(wipe):
        m = re.match(r'!insertmacro SPITIFO_WIPE_DIR\s+"([^"]+)"', line)
        if m:
            assert m.group(1).startswith("${SPITIFO_DATA_DIR}\\"), line


def test_nunca_recursivo_sobre_la_instalacion_ni_la_carpeta_de_datos():
    """`RMDir /r` de $INSTDIR o de la raiz de datos se llevaria cualquier
    musica que el usuario tenga dentro (carpeta de instalacion elegida)."""
    for line in _lines(_macro("SPITIFO_WIPE_DATA")):
        assert not re.match(r'RMDir /r\s+"\$INSTDIR', line), line
        assert not re.match(r'RMDir /r\s+"\$\{SPITIFO_DATA_DIR\}"', line), line
        assert not re.match(r'Delete\s+"[^"]*\\\*"', line), line  # nada de "dir\*"
    # Las dos carpetas se quitan solo si quedan vacias.
    assert re.search(r'^\s*RMDir "\$INSTDIR"$', HOOKS, re.M)
    assert re.search(r'^\s*RMDir "\$\{SPITIFO_DATA_DIR\}"$', HOOKS, re.M)


def test_no_toca_la_biblioteca():
    """La musica vive en Music\\Spitifo (SPITIFO_LIBRARY, fijado por el shell)."""
    assert '.join("Spitifo")' in TAURI_BACKEND and "audio_dir()" in TAURI_BACKEND
    wipe = _macro("SPITIFO_WIPE_DATA")
    for needle in ("Music", "audio", "SPITIFO_LIBRARY"):
        assert needle not in wipe, needle
    assert not re.search(r'\\library["\\]', wipe)  # carpeta `library`, no el .sqlite3


def test_actualizar_y_reinstalar_no_borran_datos():
    post = _macro("NSIS_HOOK_POSTUNINSTALL")
    assert "SPITIFO_WIPE_DATA" in post
    # Entra solo si no es /UPDATE ...
    assert re.search(r"\$\{If\} \$UpdateMode <> 1", post)
    # ... y si el desinstalador no corre en el sitio por orden del instalador
    # (NSIS quita `_?=` de $CMDLINE: se nota en que $EXEDIR es $INSTDIR).
    assert '${AndIf} "$EXEDIR" != "$INSTDIR"' in post
    assert "GetOptions" not in post  # `_?=` no llega a $CMDLINE
    # ... y solo con la casilla «Borrar datos de la aplicación» marcada
    # (decisión del dueño, 2026-12-15): sin marcar, o en silencio, se guardan.
    assert "${AndIf} $DeleteAppDataCheckboxState = 1" in post
    # La limpieza de datos solo se invoca desde ahi.
    assert HOOKS.count("!insertmacro SPITIFO_WIPE_DATA") == 1


def test_el_preinstall_sigue_sin_tocar_datos():
    """La proteccion de T16: al instalar solo se vacian las cuatro carpetas de
    recursos, nunca los datos."""
    pre = _macro("NSIS_HOOK_PREINSTALL")
    llamadas = re.findall(r'SPITIFO_REMOVE_RESOURCE_DIR "(\w+)"', pre)
    assert llamadas == ["backend", "ffmpeg", "frontend", "qjs"]
    assert "SPITIFO_WIPE" not in pre
