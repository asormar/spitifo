"""Un solo contexto TLS para todos los YoutubeDL del proceso.

Cada `YoutubeDL` construye su propio `ssl.SSLContext` la primera vez que sale a
la red, y cargar los certificados (certifi o el almacen de Windows) cuesta
~230 ms de CPU en el PC y bastante mas en un telefono. La app crea muchos
(el pool del streaming, cada busqueda, cada descarga) y, peor, varios a la vez
justo al dar play: tres resoluciones simultaneas tardaban ~1,5 s cada una.

Un `SSLContext` no guarda estado de ninguna conexion y se puede compartir entre
hilos, asi que se memoiza por sus parametros. Si una version futura de yt-dlp
cambia ese metodo, no se toca nada y todo sigue como antes (solo mas lento).
"""
from __future__ import annotations

import logging
import threading

log = logging.getLogger("spitifo.ytdlp")

_lock = threading.Lock()
_contexts: dict = {}


def share_ssl_contexts() -> bool:
    """Instala la memoizacion una vez; True si quedo instalada."""
    try:
        from yt_dlp.networking.common import RequestHandler
    except Exception:  # pragma: no cover - yt-dlp sin ese modulo
        return False
    original = getattr(RequestHandler, "_make_sslcontext", None)
    if original is None:
        return False
    if getattr(original, "_spitifo_shared", False):
        return True

    def _make_sslcontext(self, legacy_ssl_support=None):
        cert = getattr(self, "_client_cert", None) or {}
        if cert:
            # Un certificado de cliente es raro y propio: sin compartir.
            return original(self, legacy_ssl_support)
        legacy = (legacy_ssl_support if legacy_ssl_support is not None
                  else getattr(self, "legacy_ssl_support", False))
        key = (bool(getattr(self, "verify", True)), bool(legacy),
               bool(getattr(self, "prefer_system_certs", False)))
        with _lock:
            ctx = _contexts.get(key)
        if ctx is None:
            ctx = original(self, legacy_ssl_support)
            with _lock:
                ctx = _contexts.setdefault(key, ctx)
        return ctx

    _make_sslcontext._spitifo_shared = True
    RequestHandler._make_sslcontext = _make_sslcontext
    return True
