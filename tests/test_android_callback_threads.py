"""Los avisos de red de Android tienen que llegar al hilo principal.

Sin `Handler`, `ConnectivityManager` llama al callback en `ConnectivityThread`;
desde ahi `evaluateJavascript` mata la app al arrancar ("All WebView methods
must be called on the same thread"). Paso con la 0.10.0 en el Pixel
(2026-12-09). La CI no compila ni prueba el Kotlin en los PR, asi que se mira
el codigo fuente.
"""
from __future__ import annotations

import re
from pathlib import Path

KOTLIN = Path(__file__).resolve().parents[1] / "android" / "app" / "src" / "main"
CALL = re.compile(r"\.register(?:Default)?NetworkCallback\((.*)")


def test_hay_codigo_kotlin_que_mirar():
    assert list(KOTLIN.rglob("*.kt"))


def test_cada_callback_de_red_va_al_hilo_principal():
    calls = []
    for path in KOTLIN.rglob("*.kt"):
        for match in CALL.finditer(path.read_text("utf-8")):
            calls.append((path.name, match.group(1)))
    assert calls, "no se encontro ningun registro de red"
    for name, args in calls:
        assert "Looper.getMainLooper()" in args, f"{name}: {args}"
