"""Streaming: resolucion y proxy por rangos, TODO OFFLINE.

`yt_dlp` nunca se importa de verdad: se cambia el contextmanager del pool y el
`probe_info`. El upstream es un `httpx.MockTransport`, asi que ningun test toca
YouTube ni googlevideo.
"""
from __future__ import annotations

import asyncio
import random
import re
import time
from contextlib import contextmanager
from urllib.parse import urlencode

import httpx
import pytest
from starlette.testclient import TestClient

from backend.app import sources, stream, ytdlp_source
from backend.app.main import create_app

URL = "https://www.youtube.com/watch?v=abcdefghijk"
VID = "abcdefghijk"
TOTAL = 2 * 1024 * 1024 + 1234
PAYLOAD = bytes((i % 251) for i in range(TOTAL))
#: El de verdad: el fixture `limpio` lo cambia por uno que no hace nada.
WARM_VISITOR = stream.warm_visitor


def format_info(url=None):
    return {
        "url": url or f"https://googlevideo.test/audio.webm?expire={int(time.time()) + 3600}",
        "http_headers": {"User-Agent": "probe"},
        "ext": "webm",
        "filesize": TOTAL,
        "duration": 180,
    }


@pytest.fixture(autouse=True)
def limpio(monkeypatch):
    stream.clear()
    # El warm del lifespan no debe pegar a la red en los tests.
    async def no_op():
        return None

    monkeypatch.setattr(stream, "warm_visitor", no_op)
    yield
    stream.clear()


@pytest.fixture
def api(monkeypatch):
    monkeypatch.setenv("YTDLP_ENABLED", "1")
    with TestClient(create_app()) as c:
        yield c


def fake_pool(monkeypatch, result=None, error=None, calls=None):
    """Sustituye el pool por un YoutubeDL que devuelve `result` o levanta `error`."""
    calls = calls if calls is not None else []

    @contextmanager
    def pooled(visitor):
        class Ydl:
            def extract_info(self, url, download=False, process=True):
                calls.append((visitor, url))
                if error is not None:
                    raise error
                return result if isinstance(result, dict) else result()

        yield Ydl()

    monkeypatch.setattr(stream, "_pooled", pooled)

    async def visitor():
        return "visitor-de-prueba"

    monkeypatch.setattr(stream, "ensure_visitor", visitor)
    return calls


# ------------------------------------------------------------------ resolucion
def test_camino_rapido(monkeypatch):
    calls = fake_pool(monkeypatch, result=format_info())
    full = []

    async def probe(url, format=None):
        full.append(url)
        return format_info()

    monkeypatch.setattr(ytdlp_source, "probe_info", probe)
    info = asyncio.run(stream.resolve(URL))
    assert info.path == "fast"
    assert info.mime == "audio/webm"
    assert info.filesize == TOTAL
    assert info.duration == 180
    assert len(calls) == 1 and calls[0][0] == "visitor-de-prueba"
    assert full == []



def test_elige_el_mejor_audio_de_un_info_sin_procesar():
    base = "https://googlevideo.test/{}?expire=9999999999"
    info = {"duration": 237, "formats": [
        {"format_id": "139", "ext": "m4a", "vcodec": "none", "acodec": "mp4a.40.5",
         "quality": 2.0, "tbr": 48.8, "url": base.format(139)},
        {"format_id": "251", "ext": "webm", "vcodec": "none", "acodec": "opus",
         "quality": 3.0, "tbr": 136.4, "url": base.format(251), "filesize": 4032073},
        {"format_id": "251-dub", "ext": "webm", "vcodec": "none", "acodec": "opus",
         "quality": 3.0, "tbr": 140.0, "language_preference": -10, "url": base.format(9)},
        {"format_id": "18", "ext": "mp4", "vcodec": "avc1", "acodec": "mp4a.40.2",
         "quality": 1.0, "tbr": 600.0, "url": base.format(18)},
        {"format_id": "sb0", "ext": "mhtml", "vcodec": "none", "acodec": "none",
         "url": base.format("sb")},
    ]}
    elegido = stream.pick_audio(info)
    assert elegido["format_id"] == "251"
    assert elegido["duration"] == 237
    sale = stream._from_info(elegido, "fast")
    assert sale.mime == "audio/webm" and sale.filesize == 4032073


def test_un_info_procesado_se_usa_tal_cual():
    info = format_info()
    assert stream.pick_audio(info) is info


def test_la_calidad_elige_el_formato_de_audio():
    base = "https://googlevideo.test/{}?expire=9999999999"
    info = {"duration": 210, "formats": [
        {"format_id": "139", "ext": "m4a", "vcodec": "none", "acodec": "mp4a.40.5",
         "quality": 2.0, "tbr": 48.0, "url": base.format(139)},
        {"format_id": "251", "ext": "webm", "vcodec": "none", "acodec": "opus",
         "quality": 3.0, "tbr": 136.0, "url": base.format(251)},
        {"format_id": "141", "ext": "m4a", "vcodec": "none", "acodec": "mp4a.40.2",
         "quality": 2.0, "tbr": 256.0, "url": base.format(141)},
        {"format_id": "dub", "ext": "webm", "vcodec": "none", "acodec": "opus",
         "quality": 3.0, "tbr": 300.0, "language_preference": -10, "url": base.format("dub")},
        {"format_id": "video", "ext": "mp4", "vcodec": "avc1", "acodec": "mp4a.40.2",
         "quality": 1.0, "tbr": 600.0, "url": base.format("video")},
    ]}
    assert stream.pick_audio(info)["format_id"] == "251"          # auto, la de siempre
    assert stream.pick_audio(info, "auto")["format_id"] == "251"
    assert stream.pick_audio(info, "saver")["format_id"] == "139" # la mas ligera
    assert stream.pick_audio(info, "high")["format_id"] == "141"  # la de mas bitrate
    # El doblaje no compite aunque tenga mas bitrate: no es la grabacion pedida.
    assert stream.pick_audio(info, "high")["format_id"] != "dub"


def test_dos_calidades_del_mismo_video_no_comparten_cache(monkeypatch):
    base = "https://googlevideo.test/{}?expire=9999999999"
    def info(id):
        return {"formats": [
            {"format_id": id, "ext": "webm", "vcodec": "none", "acodec": "opus",
             "quality": 3.0, "tbr": 100.0, "url": base.format(id)},
            {"format_id": "ligera", "ext": "webm", "vcodec": "none", "acodec": "opus",
             "quality": 2.0, "tbr": 48.0, "url": base.format("ligera")},
        ]}

    vistos = []
    @contextmanager
    def pooled(visitor):
        class Ydl:
            def extract_info(self, url, download=False, process=False):
                vistos.append(url)
                # Primera extraccion: la pesada es la original; segunda: es la
                # alternativa mas ligera, para que `saver` elija otra URL.
                return info("original" if len(vistos) == 1 else "ligera-dup")
        yield Ydl()

    monkeypatch.setattr(stream, "_pooled", pooled)

    async def visitor():
        return "v"

    monkeypatch.setattr(stream, "ensure_visitor", visitor)
    auto = asyncio.run(stream.resolve(URL))
    saver = asyncio.run(stream.resolve(URL, quality="saver"))
    high = asyncio.run(stream.resolve(URL, quality="high"))
    assert auto.url != saver.url
    assert stream.cache_key(VID) in stream._cache
    assert stream.cache_key(VID, "saver") in stream._cache
    assert stream.cache_key(VID, "high") in stream._cache
    assert len(vistos) == 3, "cada calidad resolvio su propio formato"
    stream.drop(VID, "saver")
    assert stream.cache_key(VID, "saver") not in stream._cache
    assert stream.cache_key(VID, "high") in stream._cache



def test_un_camino_rapido_colgado_cede_al_completo(monkeypatch):
    @contextmanager
    def colgado(visitor):
        class Ydl:
            def extract_info(self, url, download=False, process=True):
                time.sleep(0.5)
                return format_info()
        yield Ydl()

    monkeypatch.setattr(stream, "_pooled", colgado)

    async def visitor():
        return "v"

    monkeypatch.setattr(stream, "ensure_visitor", visitor)
    monkeypatch.setattr(stream, "FAST_TIMEOUT_S", 0.05)

    async def probe(url, format=None):
        return format_info()

    monkeypatch.setattr(ytdlp_source, "probe_info", probe)
    assert asyncio.run(stream.resolve(URL)).path == "full"


def test_un_camino_completo_colgado_termina_en_error(monkeypatch):
    fake_pool(monkeypatch, error=RuntimeError("muro"))
    monkeypatch.setattr(stream, "FULL_TIMEOUT_S", 0.05)

    async def probe(url, format=None):
        await asyncio.sleep(1)

    monkeypatch.setattr(ytdlp_source, "probe_info", probe)
    with pytest.raises(asyncio.TimeoutError):
        asyncio.run(stream.resolve(URL))

def test_sin_visitor_no_intenta_el_camino_rapido(monkeypatch):
    calls = fake_pool(monkeypatch, result=format_info())

    async def sin_visitor():
        return None

    monkeypatch.setattr(stream, "ensure_visitor", sin_visitor)

    async def probe(url, format=None):
        return format_info()

    monkeypatch.setattr(ytdlp_source, "probe_info", probe)
    info = asyncio.run(stream.resolve(URL))
    assert info.path == "full"
    assert calls == []


def test_si_la_home_no_contesta_no_se_reintenta_en_cada_play(monkeypatch):
    pedidos = []

    def falla():
        pedidos.append(1)
        return None

    monkeypatch.setattr(stream, "_fetch_visitor_sync", falla)
    assert asyncio.run(stream.ensure_visitor()) is None
    assert asyncio.run(stream.ensure_visitor()) is None
    assert pedidos == [1]  # el segundo play va directo al camino completo
    # Pasado el rato de espera se vuelve a probar.
    monkeypatch.setattr(stream, "_visitor_failed_at", time.time() - stream.VISITOR_BACKOFF_S - 1)
    asyncio.run(stream.ensure_visitor())
    assert pedidos == [1, 1]

def test_fallo_rapido_cae_al_completo_e_invalida_visitor(monkeypatch):
    fake_pool(monkeypatch, error=RuntimeError("muro"))
    invalidados = []
    real = stream.invalidate

    def spy(failed=None):
        invalidados.append(1)
        real(failed)

    monkeypatch.setattr(stream, "invalidate", spy)
    full = []

    async def probe(url, format=None):
        full.append((url, format))
        return format_info("https://googlevideo.test/otro.webm?expire=9999999999")

    monkeypatch.setattr(ytdlp_source, "probe_info", probe)
    info = asyncio.run(stream.resolve(URL))
    assert info.path == "full"
    assert info.expires_at == 9999999999
    assert full == [(URL, "bestaudio")]
    assert invalidados, "un fallo rapido tiene que descartar el visitor_data"


def test_cache_evita_segunda_extraccion(monkeypatch):
    calls = fake_pool(monkeypatch, result=format_info())
    uno = asyncio.run(stream.resolve(URL))
    dos = asyncio.run(stream.resolve(URL))
    assert uno is dos
    assert len(calls) == 1


def test_resoluciones_concurrentes_se_comparten(monkeypatch):
    calls = fake_pool(monkeypatch, result=format_info())

    async def tres():
        return await asyncio.gather(*[stream.resolve(URL) for _ in range(3)])

    salidas = asyncio.run(tres())
    assert salidas[0] is salidas[1] is salidas[2]
    assert len(calls) == 1


# ----------------------------------------------------------------------- rutas
def transporte(ranges, *, fallar_url=None):
    """Upstream falso: sirve exactamente el rango pedido, en trozos de 1 MiB."""

    def handler(request):
        ranges.append(request.headers.get("range"))
        if fallar_url and fallar_url in str(request.url):
            return httpx.Response(403)
        m = re.match(r"bytes=(\d+)-(\d+)$", request.headers.get("range", ""))
        if not m:
            return httpx.Response(400)
        a, b = int(m.group(1)), int(m.group(2))
        b = min(b, TOTAL - 1)
        body = PAYLOAD[a:b + 1]
        return httpx.Response(206, content=body,
                              headers={"Content-Range": f"bytes {a}-{b}/{TOTAL}"})

    return httpx.MockTransport(handler)


def sembrar(url=URL, filesize=TOTAL):
    info = stream.StreamInfo(
        url=url, headers={}, ext="webm", mime="audio/webm",
        filesize=filesize, duration=180, expires_at=time.time() + 3600, path="fast",
    )
    stream._cache[stream.video_id(url)] = info


def instalar_cliente(monkeypatch, transport):
    monkeypatch.setattr(stream, "make_client",
                        lambda: httpx.AsyncClient(transport=transport))


@pytest.mark.parametrize("rango,status,esperado", [
    ("bytes=0-", 206, PAYLOAD),
    ("bytes=1000-2000", 206, PAYLOAD[1000:2001]),
    (None, 200, PAYLOAD),
], ids=["desde-cero", "cerrado", "sin-rango"])
def test_proxy_por_rangos(api, monkeypatch, rango, status, esperado):
    sembrar()
    ranges = []
    instalar_cliente(monkeypatch, transporte(ranges))
    headers = {"Range": rango} if rango else {}
    r = api.get("/api/stream", params={"url": URL}, headers=headers)
    assert r.status_code == status
    assert r.content == esperado
    assert r.headers["accept-ranges"] == "bytes"
    assert r.headers["content-type"].startswith("audio/webm")
    assert r.headers["content-length"] == str(len(esperado))
    if rango:
        a, b = rango[6:].split("-")
        fin = int(b) if b else TOTAL - 1
        assert r.headers["content-range"] == f"bytes {a}-{fin}/{TOTAL}"
    assert ranges, "tiene que pedir rangos al upstream"
    for value in ranges:
        a, b = map(int, value[6:].split("-"))
        assert b - a + 1 <= stream.MAX_CHUNK


def test_403_antes_de_enviar_bytes_resuelve_una_vez_mas(api, monkeypatch):
    primera = "https://googlevideo.test/viejo.webm?expire=1"
    segunda = "https://googlevideo.test/nuevo.webm?expire=2"
    ranges = []
    instalar_cliente(monkeypatch, transporte(ranges, fallar_url=primera))
    resueltas = []

    async def resolve(url, force=False):
        resueltas.append((url, force))
        url_up = segunda if len(resueltas) > 1 else primera
        return stream.StreamInfo(
            url=url_up, headers={}, ext="webm", mime="audio/webm",
            filesize=TOTAL, duration=180, expires_at=time.time() + 3600,
            path="fast",
        )

    monkeypatch.setattr(stream, "resolve", resolve)
    r = api.get("/api/stream", params={"url": URL}, headers={"Range": "bytes=0-100"})
    assert r.status_code == 206
    assert r.content == PAYLOAD[:101]
    assert len(resueltas) == 2 and resueltas[1][1] is True
    assert len(ranges) == 2, "el primer 403 no debe contar como trozo servido"


def test_403_usa_la_url_ya_renovada_sin_re_resolver(api, monkeypatch):
    primera = "https://googlevideo.test/viejo.webm?expire=1"
    nueva = "https://googlevideo.test/nuevo.webm?expire=2"
    ranges = []
    instalar_cliente(monkeypatch, transporte(ranges, fallar_url=primera))
    fuerza = []

    async def resolve(url, force=False):
        fuerza.append(force)
        return stream.StreamInfo(
            url=primera, headers={}, ext="webm", mime="audio/webm",
            filesize=TOTAL, duration=180, expires_at=1, path="fast",
        )

    monkeypatch.setattr(stream, "resolve", resolve)
    fresca = stream.StreamInfo(
        url=nueva, headers={}, ext="webm", mime="audio/webm",
        filesize=TOTAL, duration=180, expires_at=time.time() + 3600, path="fast",
    )
    monkeypatch.setattr(stream, "fresh_for", lambda vid, antes, **kw: fresca)

    r = api.get("/api/stream", params={"url": URL}, headers={"Range": "bytes=0-100"})
    assert r.status_code == 206
    assert r.content == PAYLOAD[:101]
    assert fuerza == [False], "la URL renovada evita la resolucion forzada"
    assert len(ranges) == 2


def test_fresh_for_solo_devuelve_una_entrada_mas_nueva():
    ahora = time.time()
    vieja = stream.StreamInfo(
        "u1", {}, "webm", "audio/webm", TOTAL, 180, ahora, "fast")
    stream._cache[VID] = vieja
    assert stream.fresh_for(VID, ahora) is None
    nueva = stream.StreamInfo(
        "u2", {}, "webm", "audio/webm", TOTAL, 180, ahora + 100, "fast")
    stream._cache[VID] = nueva
    assert stream.fresh_for(VID, ahora) is nueva


def test_maybe_refresh_no_bloquea_y_no_descarta_la_entrada_actual(monkeypatch):
    calls = []

    async def resolve(url, force=False, quality=None):
        calls.append(force)

    monkeypatch.setattr(stream, "resolve", resolve)
    proxima = time.time() + stream.CACHE_MARGIN_S + stream.REFRESH_LEAD_S - 1
    stream._cache[VID] = stream.StreamInfo(
        "u", {}, "webm", "audio/webm", TOTAL, 180, proxima, "fast")
    async def escenario():
        assert stream.maybe_refresh(URL) is True
        assert stream.maybe_refresh(URL) is False, "una sola renovacion por video"
        assert stream._cache[VID].expires_at == proxima
        await asyncio.sleep(0)
        assert calls == [True]

    asyncio.run(escenario())


def test_maybe_refresh_renueva_la_clave_de_su_calidad(monkeypatch):
    calls = []

    async def resolve(url, force=False, quality=None):
        calls.append((force, quality))

    monkeypatch.setattr(stream, "resolve", resolve)
    proxima = time.time() + stream.CACHE_MARGIN_S + stream.REFRESH_LEAD_S - 1
    stream._cache[stream.cache_key(VID, "saver")] = stream.StreamInfo(
        "u", {}, "webm", "audio/webm", TOTAL, 180, proxima, "fast")

    async def escenario():
        assert stream.maybe_refresh(URL) is False, "la calidad auto no tiene entrada"
        assert stream.maybe_refresh(URL, "saver") is True
        await asyncio.sleep(0)
        assert calls == [(True, "saver")]

    asyncio.run(escenario())


def test_el_ultimo_visitor_vale_durante_el_backoff(monkeypatch):
    pedidos = []

    def falla():
        pedidos.append(1)
        return None

    monkeypatch.setattr(stream, "_fetch_visitor_sync", falla)
    # Un visitor bueno que ya vencio, tras un fallo reciente al refrescarlo.
    monkeypatch.setattr(stream, "_visitor_stale", "visitor-anterior")
    monkeypatch.setattr(stream, "_visitor", None)
    monkeypatch.setattr(stream, "_visitor_failed_at", time.time())
    assert asyncio.run(stream.ensure_visitor()) == "visitor-anterior"
    assert pedidos == []
    # Pasado el backoff se vuelve a probar: aunque falle, el ultimo bueno
    # sigue sirviendo y no se pide la home en cada play.
    monkeypatch.setattr(stream, "_visitor_failed_at", time.time() - stream.VISITOR_BACKOFF_S - 1)
    assert asyncio.run(stream.ensure_visitor()) == "visitor-anterior"
    assert len(pedidos) == 1


def test_url_invalida_da_400(api):
    r = api.get("/api/stream", params={"url": "https://example.com/cancion"})
    assert r.status_code == 400


def test_la_ruta_pasa_la_calidad_al_resolver(api, monkeypatch):
    sembrar()
    instalar_cliente(monkeypatch, transporte([]))
    vistos = []

    async def resolve(url, force=False, quality=None):
        vistos.append(quality)
        return stream.StreamInfo(
            url=f"https://googlevideo.test/{quality or 'auto'}.webm?expire=9999999999",
            headers={}, ext="webm", mime="audio/webm", filesize=TOTAL,
            duration=180, expires_at=time.time() + 3600, path="fast",
        )

    monkeypatch.setattr(stream, "resolve", resolve)
    assert api.get("/api/stream", params={"url": URL, "quality": "saver"}).status_code == 200
    assert vistos == ["saver"]
    # Un valor desconocido no rompe la ruta: cae a la resolucion de siempre.
    assert api.get("/api/stream", params={"url": URL, "quality": "raro"}).status_code == 200
    assert vistos[-1] is None


def test_resolve_y_stream_comparten_la_misma_extraccion(api, monkeypatch):
    """Finding #6 (time-to-audio): /api/resolve ya no hace su propia
    extraccion completa; usa el mismo cache/camino rapido de stream.resolve,
    asi el /api/stream que de verdad reproduce el toque no vuelve a extraer."""
    calls = fake_pool(monkeypatch, result=format_info())
    ranges = []
    instalar_cliente(monkeypatch, transporte(ranges))

    body = {"source": "ytdlp", "source_id": VID, "title": "Cancion",
            "artist": "Artista", "extra": {"webpage_url": URL}}
    r = api.post("/api/resolve", json=body)
    assert r.status_code == 200
    assert r.json()["audio_url"]

    r2 = api.get("/api/stream", params={"url": URL})
    assert r2.status_code == 200
    assert r2.content == PAYLOAD

    assert len(calls) == 1  # una sola extraccion para los dos toques


def test_prepare_responde_202(api, monkeypatch):
    resueltas = []

    async def resolve(url, force=False):
        resueltas.append(url)

    monkeypatch.setattr(stream, "resolve", resolve)
    r = api.post("/api/stream/prepare", json={"url": URL})
    assert r.status_code == 202
    assert r.json()["preparing"] is True
    # La tarea corre en background: puede acabar antes o despues del respuesta.
    assert resueltas == [] or resueltas == [URL]


def test_sin_ytdlp_da_204(monkeypatch):
    monkeypatch.setenv("YTDLP_ENABLED", "0")
    with TestClient(create_app()) as c:
        assert c.get("/api/stream", params={"url": URL}).status_code == 204
        assert c.post("/api/stream/prepare", json={"url": URL}).status_code == 204


def test_la_preparacion_llena_el_pool_y_calienta_una_sola_extraccion(monkeypatch):
    """El play y las dos preparaciones llegan juntos: los tres YoutubeDL tienen
    que estar construidos, y la primera extraccion del proceso (certificados,
    modulos, regex) pagada de antemano con UNA sola salida a la red."""
    creados, extraidos = [], []

    class Ydl:
        def extract_info(self, url, download=False, process=True):
            extraidos.append((url, process))
            return {}

    def nuevo(visitor):
        y = Ydl()
        creados.append(y)
        return y

    monkeypatch.setattr(stream, "_new_youtube", nuevo)
    stream._prewarm_sync("v")
    assert len(creados) == stream.POOL_SIZE
    assert extraidos == [(stream.WARM_VIDEO, False)]
    prestados = []
    for _ in range(stream.POOL_SIZE):
        cm = stream._pooled("v")
        prestados.append(cm.__enter__())
    assert set(map(id, prestados)) == set(map(id, creados))  # ninguno nuevo
    assert len(creados) == stream.POOL_SIZE


def test_un_calentamiento_fallido_igual_deja_el_pool_listo(monkeypatch):
    class Ydl:
        def extract_info(self, url, download=False, process=True):
            raise RuntimeError("sin red")

    monkeypatch.setattr(stream, "_new_youtube", lambda visitor: Ydl())
    stream._prewarm_sync("v")
    assert stream._pool.qsize() == stream.POOL_SIZE


def test_un_video_con_limite_de_edad_no_tira_el_visitor_ni_el_pool(monkeypatch):
    """Un video que no se puede ver no dice nada del camino rapido: antes se
    descartaba el visitor y el pool, y los plays siguientes pagaban la home de
    YouTube y un YoutubeDL nuevo cada uno."""
    invalidados = []
    monkeypatch.setattr(stream, "invalidate", lambda failed=None: invalidados.append(failed))
    fake_pool(monkeypatch, error=RuntimeError(
        "ERROR: [youtube] x: Sign in to confirm your age. This video may be "
        "inappropriate for some users."))

    async def probe(url, format=None):
        raise RuntimeError("tambien falla")

    monkeypatch.setattr(ytdlp_source, "probe_info", probe)
    with pytest.raises(RuntimeError):
        asyncio.run(stream.resolve(URL))
    assert invalidados == []


def test_una_instancia_sana_vuelve_al_pool_tras_un_fallo_del_video(monkeypatch):
    class Ydl:
        cerrado = False

        def close(self):
            self.cerrado = True

    y = Ydl()
    monkeypatch.setattr(stream, "_new_youtube", lambda visitor: y)
    with pytest.raises(RuntimeError):
        with stream._pooled("v"):
            raise RuntimeError("Video unavailable")
    assert not y.cerrado
    with stream._pooled("v") as otra:
        assert otra is y


def test_el_camino_rapido_no_salta_los_configs():
    """yt-dlp 2026.12.6 falla con `player_skip=configs` (UnboundLocalError)
    y cada play caia al camino completo: el salto no puede volver."""
    from backend.app import stream

    ydl = stream._new_youtube("visitor")
    skip = ydl.params["extractor_args"]["youtube"]["player_skip"]
    assert "configs" not in skip


# ------------------------------------------------------------ cache de bytes
def test_lo_ya_bajado_se_sirve_de_memoria_sin_resolver_ni_red(api, monkeypatch):
    """Volver a una pista que ya sono no resuelve ni sale a googlevideo."""
    sembrar()
    ranges = []
    instalar_cliente(monkeypatch, transporte(ranges))
    assert api.get("/api/stream", params={"url": URL}).content == PAYLOAD
    pedidos = len(ranges)

    async def no_resolver(*a, **kw):
        raise AssertionError("no tenia que resolver")

    monkeypatch.setattr(stream, "resolve", no_resolver)
    r = api.get("/api/stream", params={"url": URL}, headers={"Range": "bytes=1000-"})
    assert r.status_code == 206
    assert r.content == PAYLOAD[1000:]
    assert r.headers["content-range"] == f"bytes 1000-{TOTAL - 1}/{TOTAL}"
    assert r.headers["content-length"] == str(TOTAL - 1000)
    assert len(ranges) == pedidos


def test_la_cabeza_guardada_sigue_por_la_red_donde_termina(api, monkeypatch):
    sembrar()
    ranges = []
    instalar_cliente(monkeypatch, transporte(ranges))
    info = stream._cache[VID]
    asyncio.run(stream.prefetch_head(VID, info, size=300_000))
    assert ranges == ["bytes=0-299999"]
    stream._client = None  # el loop de asyncio.run ya cerro
    r = api.get("/api/stream", params={"url": URL}, headers={"Range": "bytes=0-"})
    assert r.content == PAYLOAD
    assert ranges[1] == f"bytes=300000-{300000 + stream.MAX_CHUNK - 1}"
    assert stream.cached_bytes(VID).complete, "lo que sigue tambien se guarda"


def test_prepare_deja_la_cabeza_en_memoria(api, monkeypatch):
    sembrar()
    ranges = []
    instalar_cliente(monkeypatch, transporte(ranges))
    assert api.post("/api/stream/prepare", json={"url": URL}).status_code == 202
    for _ in range(100):
        if stream.cached_bytes(VID) and stream.cached_bytes(VID).have >= stream.HEAD_BYTES:
            break
        time.sleep(0.01)
    assert stream.cached_bytes(VID).have == stream.HEAD_BYTES
    assert ranges == [f"bytes=0-{stream.HEAD_BYTES - 1}"]


def test_otro_formato_no_continua_los_bytes_guardados():
    entry = stream.Bytes(TOTAL, "webm", "audio/webm")
    otro = stream.StreamInfo(url="u", headers={}, ext="m4a", mime="audio/mp4",
                             filesize=TOTAL, duration=1, expires_at=0, path="full")
    assert not entry.matches(otro)
    assert not entry.matches(stream.StreamInfo(
        url="u", headers={}, ext="webm", mime="audio/webm", filesize=TOTAL + 1,
        duration=1, expires_at=0, path="full"))


def test_solo_crece_por_el_final_y_respeta_el_tope(monkeypatch):
    monkeypatch.setattr(stream, "BYTES_BUDGET", 10)
    a = stream.bytes_entry("a", stream.StreamInfo(
        url="u", headers={}, ext="webm", mime="audio/webm", filesize=8,
        duration=1, expires_at=0, path="fast"))
    a.add(4, b"xxxx")  # hueco: se ignora
    assert a.have == 0
    a.add(0, b"0123456789")
    assert bytes(a.data) == b"01234567" and a.complete
    b = stream.bytes_entry("b", stream.StreamInfo(
        url="u", headers={}, ext="webm", mime="audio/webm", filesize=8,
        duration=1, expires_at=0, path="fast"))
    b.add(0, b"abcdefgh")
    stream.trim_bytes(b)
    assert stream.cached_bytes("a") is None and stream.cached_bytes("b") is b


def test_un_403_a_mitad_renueva_la_url_y_sigue_sin_cortar(api, monkeypatch):
    """googlevideo a veces niega el segundo MiB de una URL que sirvio el
    primero: la respuesta sigue con una URL nueva en vez de cortarse."""
    vieja = "https://googlevideo.test/viejo.webm?expire=1"
    nueva = "https://googlevideo.test/nuevo.webm?expire=2"
    ranges = []

    def handler(request):
        ranges.append((str(request.url), request.headers["range"]))
        a, b = map(int, request.headers["range"][6:].split("-"))
        if "viejo" in str(request.url) and a > 0:
            return httpx.Response(403)
        b = min(b, TOTAL - 1)
        return httpx.Response(206, content=PAYLOAD[a:b + 1],
                              headers={"Content-Range": f"bytes {a}-{b}/{TOTAL}"})

    instalar_cliente(monkeypatch, httpx.MockTransport(handler))
    sembrar(url=vieja)
    forzadas = []

    async def resolve(url, force=False, **kw):
        forzadas.append(force)
        return stream.StreamInfo(
            url=nueva if force else vieja, headers={}, ext="webm", mime="audio/webm",
            filesize=TOTAL, duration=180, expires_at=time.time() + 3600, path="fast")

    monkeypatch.setattr(stream, "resolve", resolve)
    r = api.get("/api/stream", params={"url": URL})
    assert r.status_code == 200
    assert r.content == PAYLOAD
    assert True in forzadas


def test_varios_plays_a_la_vez_piden_la_home_una_sola_vez(monkeypatch):
    llamadas = []

    def fetch():
        llamadas.append(1)
        time.sleep(0.05)
        return "visitor"

    monkeypatch.setattr(stream, "_fetch_visitor_sync", fetch)

    async def tres():
        return await asyncio.gather(*(stream.ensure_visitor() for _ in range(3)))

    assert asyncio.run(tres()) == ["visitor"] * 3
    assert len(llamadas) == 1


SW_DATA = ")]}'\n" + '[["x",null,[[["a","b",1,2,3,4,5,6,7,8,9,10,11,"Cgt2aXNpdG9yLTEyMw%3D%3D"]]]]]'


def test_el_visitor_sale_de_sw_js_data():
    assert stream._visitor_from_sw(SW_DATA) == "Cgt2aXNpdG9yLTEyMw%3D%3D"
    assert stream._visitor_from_sw("<html>no</html>") is None
    assert stream._visitor_from_sw(")]}'[[1,2,[[[\"corto\"]]]]]") is None
    assert stream._visitor_from_sw(")]}'" + '[[0,0,[[[0,0,0,0,0,0,0,0,0,0,0,0,0,"a b"]]]]]') is None


@pytest.mark.parametrize("sw,pedidas,esperado", [
    (SW_DATA, ["/sw.js_data"], "Cgt2aXNpdG9yLTEyMw%3D%3D"),
    (")]}'[]", ["/sw.js_data", "/"], "deLaHome"),
    (None, ["/sw.js_data", "/"], "deLaHome"),
], ids=["sw-vale", "sw-con-otra-forma", "sw-da-500"])
def test_el_visitor_pide_la_home_solo_si_sw_js_data_falla(monkeypatch, sw, pedidas, esperado):
    """`sw.js_data` son ~3 KB frente al ~1 MB de la home: la home queda solo
    como plan B."""
    vistas = []

    def responder(request):
        vistas.append(request.url.path)
        if request.url.path == "/sw.js_data":
            return httpx.Response(200, text=sw) if sw else httpx.Response(500)
        return httpx.Response(200, text='x "VISITOR_DATA":"deLaHome" y')

    real = httpx.Client
    monkeypatch.setattr(stream.httpx, "Client", lambda **kw: real(
        transport=httpx.MockTransport(responder), **kw))
    assert stream._fetch_visitor_sync() == esperado
    assert vistas == pedidas


def test_el_proxy_guarda_las_conexiones_libres_dos_minutos():
    """Con los 5 s de httpx cada cancion nueva abria otra conexion TLS con
    googlevideo, aunque fuera al mismo servidor."""
    cliente = stream.make_client()
    try:
        assert cliente._transport._pool._keepalive_expiry == stream.KEEPALIVE_S >= 60
    finally:
        asyncio.run(cliente.aclose())


def test_al_arrancar_queda_abierta_una_conexion_con_googlevideo(monkeypatch):
    rangos = []

    def responder(request):
        rangos.append((request.url.host, request.headers.get("range")))
        return httpx.Response(206, content=b"x")

    instalar_cliente(monkeypatch, httpx.MockTransport(responder))

    async def visitor():
        return "v"

    async def run(fn, *args):
        return stream._from_info(format_info(), "fast")

    monkeypatch.setattr(stream, "ensure_visitor", visitor)
    monkeypatch.setattr(stream, "PREWARM_DELAY_S", 0)
    monkeypatch.setattr(stream, "run_ytdlp", run)
    asyncio.run(WARM_VISITOR())
    assert rangos == [("googlevideo.test", "bytes=0-0")]


# ------------------------------------------------------- visitor_data malos
def visitors_en_orden(monkeypatch, *valores):
    """El camino rapido de verdad, con un visitor por visita a YouTube; la URL
    de cada cancion dice con cual se resolvio."""
    cola = list(valores)
    monkeypatch.setattr(stream, "_fetch_visitor_sync", lambda: cola.pop(0))

    @contextmanager
    def pooled(visitor):
        class Ydl:
            def extract_info(self, url, download=False, process=True):
                return format_info(
                    f"https://googlevideo.test/{visitor}.webm?expire={int(time.time()) + 3600}")

        yield Ydl()

    monkeypatch.setattr(stream, "_pooled", pooled)
    return cola


def googlevideo(monkeypatch, *, desde):
    """Niega las URL de los visitor `malo*` a partir del byte `desde`."""
    pedidas = []

    def handler(request):
        a, b = map(int, request.headers["range"][6:].split("-"))
        visitor = request.url.path[1:].split(".")[0]
        pedidas.append((visitor, a))
        if visitor.startswith("malo") and a >= desde:
            return httpx.Response(403)
        b = min(b, TOTAL - 1)
        return httpx.Response(206, content=PAYLOAD[a:b + 1],
                              headers={"Content-Range": f"bytes {a}-{b}/{TOTAL}"})

    instalar_cliente(monkeypatch, httpx.MockTransport(handler))
    return pedidas


@pytest.mark.parametrize("desde", [0, stream.MAX_CHUNK])
def test_un_visitor_malo_se_cambia_por_otro_y_la_cancion_llega_entera(api, monkeypatch, desde):
    cola = visitors_en_orden(monkeypatch, "malo-1", "malo-2", "bueno")
    googlevideo(monkeypatch, desde=desde)
    r = api.get("/api/stream", params={"url": URL})
    assert r.status_code == 200 and r.content == PAYLOAD
    assert cola == [] and stream.cached_visitor() == "bueno"


def test_la_cancion_siguiente_ya_no_usa_el_visitor_malo(api, monkeypatch):
    visitors_en_orden(monkeypatch, "malo", "bueno")
    pedidas = googlevideo(monkeypatch, desde=0)
    otra = "https://www.youtube.com/watch?v=otracancion"
    asyncio.run(stream.resolve(otra))  # en cache, con el malo
    assert api.get("/api/stream", params={"url": URL}).content == PAYLOAD
    pedidas.clear()
    assert api.get("/api/stream", params={"url": otra}).content == PAYLOAD
    assert {v for v, _ in pedidas} == {"bueno"}


def test_si_todos_los_visitor_son_malos_acaba_en_502(api, monkeypatch):
    cola = visitors_en_orden(monkeypatch, *[f"malo-{i}" for i in range(9)])
    googlevideo(monkeypatch, desde=0)
    assert api.get("/api/stream", params={"url": URL}).status_code == 502
    assert len(cola) == 9 - 1 - stream.Upstream.MAX_RENEW


def test_lo_que_sigue_a_la_cabeza_en_memoria_tambien_cambia_de_visitor(api, monkeypatch):
    visitors_en_orden(monkeypatch, "malo", "bueno")
    googlevideo(monkeypatch, desde=stream.HEAD_BYTES)

    async def cabeza():
        await stream.prefetch_head(VID, await stream.resolve(URL))

    asyncio.run(cabeza())
    stream._client = None
    assert stream.cached_bytes(VID).have == stream.HEAD_BYTES
    assert api.get("/api/stream", params={"url": URL}).content == PAYLOAD


def test_preparar_cambia_un_visitor_malo_antes_del_play(api, monkeypatch):
    visitors_en_orden(monkeypatch, "malo", "bueno")
    googlevideo(monkeypatch, desde=0)
    assert api.post("/api/stream/prepare", json={"url": URL}).status_code == 202
    limite = time.time() + 5
    while time.time() < limite and not stream.cached_bytes(VID):
        time.sleep(0.01)
    assert stream.cached_bytes(VID).have == stream.HEAD_BYTES
    assert stream.cached_visitor() == "bueno"


def test_una_url_vencida_no_descarta_el_visitor(monkeypatch):
    visitors_en_orden(monkeypatch, "bueno")
    info = asyncio.run(stream.resolve(URL))
    assert stream.discard_visitor(stream.replace(info, expires_at=time.time() - 1)) is False
    assert stream.cached_visitor() == "bueno"


def test_un_403_de_un_visitor_anterior_no_tira_el_actual(monkeypatch):
    visitors_en_orden(monkeypatch, "malo", "bueno")
    viejo = asyncio.run(stream.resolve(URL))
    assert stream.discard_visitor(viejo)
    nuevo = asyncio.run(stream.resolve(URL))
    assert stream.discard_visitor(viejo)
    assert stream.cached_visitor() == "bueno"
    assert asyncio.run(stream.resolve(URL)) is nuevo


def test_info_dice_el_formato_ya_resuelto_sin_salir_a_la_red(api, monkeypatch):
    async def nunca(*a, **k):
        raise AssertionError("info no puede resolver")
    monkeypatch.setattr(stream, "resolve", nunca)
    assert api.get("/api/stream/info", params={"url": URL}).json() == {}

    crudo = {**format_info(), "acodec": "opus", "tbr": 129.4}
    stream._cache[VID] = stream._from_info(crudo, "fast")
    assert api.get("/api/stream/info", params={"url": URL}).json() == {
        "codec": "opus", "ext": "webm", "bitrate": 129.4, "size": TOTAL, "duration": 180.0}
    # Otra calidad es otra resolucion.
    assert api.get("/api/stream/info", params={"url": URL, "quality": "saver"}).json() == {}


def test_info_sin_codec_ni_bitrate_no_inventa():
    info = stream._from_info(format_info(), "full")
    assert info.codec is None and info.bitrate is None


# ------------------------------------------------------------- cortes de red
class _Cuerpo(httpx.AsyncByteStream):
    """Un cuerpo que entrega `datos` en trozos y, si se pide, termina en error."""

    def __init__(self, datos, error=None):
        self.datos, self.error = datos, error

    async def __aiter__(self):
        for i in range(0, len(self.datos), 50_000):
            yield self.datos[i:i + 50_000]
        if self.error is not None:
            raise self.error


def cortado(pedidos, plan, *, total=TOTAL):
    """Upstream que falla segun `plan(n, a, b)`: None (bien), "caido" (no se
    conecta), ("corta", k), ("protocolo", k), ("corto", k) o un status."""

    def handler(request):
        a, b = map(int, request.headers["range"][6:].split("-"))
        b = min(b, total - 1)
        pedidos.append((a, request.extensions.get("timeout", {}), str(request.url)))
        fallo = plan(len(pedidos) - 1, a, b)
        if fallo == "caido":
            raise httpx.ConnectError("sin red")
        if isinstance(fallo, int):
            return httpx.Response(fallo)
        datos, error = PAYLOAD[a:b + 1], None
        if fallo:
            clase, k = fallo
            datos = datos[:k]
            error = {"corta": httpx.ReadError("cortado"),
                     "protocolo": httpx.RemoteProtocolError("cuerpo corto"),
                     "corto": None}[clase]
        return httpx.Response(206, stream=_Cuerpo(datos, error),
                              headers={"Content-Range": f"bytes {a}-{b}/{total}"})

    return httpx.MockTransport(handler)


@pytest.fixture
def sin_esperas(monkeypatch):
    monkeypatch.setattr(stream, "RETRY_BACKOFF_S", (0.001,), raising=False)


def _info(**kw):
    datos = dict(url=URL, headers={}, ext="webm", mime="audio/webm", filesize=TOTAL,
                 duration=180, expires_at=time.time() + 3600, path="fast")
    return stream.StreamInfo(**{**datos, **kw})


def _bajar(transport, start=0, end=None, **kw):
    async def correr():
        async with httpx.AsyncClient(transport=transport) as c:
            up = stream.Upstream(_info(), c, start, end, **{"resilient": True, **kw})
            await up.open()
            return b"".join([p async for p in up.body()])

    return asyncio.run(correr())


def test_un_corte_a_mitad_no_corta_la_respuesta(api, monkeypatch, sin_esperas):
    """El fallo de partida: la respuesta llegaba truncada y la cancion paraba."""
    sembrar()
    pedidos = []
    plan = {0: ("corta", 300_000), 1: "caido", 2: "caido"}
    instalar_cliente(monkeypatch, cortado(pedidos, lambda n, a, b: plan.get(n)))
    r = api.get("/api/stream", params={"url": URL})
    assert r.content == PAYLOAD
    assert r.headers["content-length"] == str(TOTAL)


@pytest.mark.parametrize("semilla", range(25))
def test_cortes_al_azar_no_repiten_ni_saltan_un_byte(sin_esperas, semilla):
    azar = random.Random(semilla)
    start = azar.choice([0, azar.randrange(TOTAL - 1)])
    end = azar.choice([None, azar.randrange(start, TOTAL)])

    def plan(n, a, b):
        if n > 40:
            return None
        clase = azar.choice(["bien", "caido", "corta", "protocolo", "corto"])
        if clase == "bien":
            return None
        if clase == "caido":
            return "caido"
        return (clase, azar.choice([0, 1, azar.randrange(b - a + 2)]))

    entry = stream.bytes_entry("x", _info())
    salida = _bajar(cortado([], plan), start, end, cache=entry)
    assert salida == PAYLOAD[start:None if end is None else end + 1]
    assert bytes(entry.data) == PAYLOAD[:entry.have]


def test_varias_canciones_fallando_a_la_vez_se_recuperan(sin_esperas):
    plan = cortado([], lambda n, a, b: "caido" if n < 30 else None)

    async def correr():
        async with httpx.AsyncClient(transport=plan) as c:
            async def una():
                up = stream.Upstream(_info(), c, resilient=True)
                await up.open()
                return b"".join([p async for p in up.body()])

            return await asyncio.gather(*(una() for _ in range(10)))

    assert asyncio.run(correr()) == [PAYLOAD] * 10


def test_una_preparacion_falla_a_la_primera():
    pedidos = []

    async def correr():
        async with httpx.AsyncClient(transport=cortado(pedidos, lambda *a: "caido")) as c:
            up = stream.Upstream(_info(), c, 0, 1000)
            await up.open()

    with pytest.raises(httpx.ConnectError):
        asyncio.run(correr())
    assert len(pedidos) == 1

    pedidos.clear()
    stream.clear()

    async def cabeza():
        stream._client = httpx.AsyncClient(
            transport=cortado(pedidos, lambda *a: ("corta", 100_000)))
        await stream.prefetch_head(VID, _info())

    with pytest.raises(httpx.ReadError):
        asyncio.run(cabeza())
    assert len(pedidos) == 1


def test_sin_red_y_sin_nada_mandado_el_error_sale_pronto(api, monkeypatch):
    sembrar()
    pedidos = []
    monkeypatch.setattr(stream, "RETRY_FIRST_S", 0.2)
    monkeypatch.setattr(stream, "RETRY_BACKOFF_S", (0.05,))
    instalar_cliente(monkeypatch, cortado(pedidos, lambda *a: "caido"))
    t0 = time.monotonic()
    assert api.get("/api/stream", params={"url": URL}).status_code == 502
    assert 0.2 <= time.monotonic() - t0 < 2
    assert len(pedidos) > 1


def test_si_la_red_no_vuelve_se_rinde_y_el_siguiente_pedido_no_espera_igual(monkeypatch):
    monkeypatch.setattr(stream, "RETRY_MID_S", 0.3)
    monkeypatch.setattr(stream, "RETRY_FIRST_S", 0.05)
    monkeypatch.setattr(stream, "RETRY_BACKOFF_S", (0.01,))
    transport = cortado([], lambda n, a, b: ("corta", 200_000) if n == 0 else "caido")
    t0 = time.monotonic()
    with pytest.raises(httpx.ConnectError):
        _bajar(transport)
    assert time.monotonic() - t0 >= 0.3
    t0 = time.monotonic()
    with pytest.raises(httpx.ConnectError):
        _bajar(transport, start=200_000)  # lo que pide el navegador tras el corte
    assert time.monotonic() - t0 < 0.3


@pytest.mark.parametrize("fallo", [500, 404, 416])
def test_un_error_http_sigue_fallando_como_antes(sin_esperas, fallo):
    pedidos = []
    with pytest.raises(RuntimeError, match=str(fallo)):
        _bajar(cortado(pedidos, lambda n, a, b: fallo if n else None))
    assert len(pedidos) == 2


@pytest.mark.parametrize("respuesta", [
    httpx.Response(200, content=PAYLOAD),
    httpx.Response(206, content=b"x", headers={"Content-Range": f"bytes 0-0/{TOTAL + 9}"}),
], ids=["ignora-el-rango", "otro-total"])
def test_si_el_archivo_cambia_tras_el_corte_no_se_mezcla(sin_esperas, respuesta):
    normal = cortado([], lambda *a: ("corta", 200_000))
    pedidos = []

    def handler(request):
        pedidos.append(1)
        return respuesta if len(pedidos) > 1 else normal.handler(request)

    with pytest.raises(RuntimeError, match="cambiaron"):
        _bajar(httpx.MockTransport(handler))


def test_url_vencida_durante_el_corte_se_renueva_aunque_falte_la_red(sin_esperas):
    renovaciones = []

    async def renew(viejo):
        renovaciones.append(1)
        if len(renovaciones) < 6:  # todavia sin red: yt-dlp no llega a YouTube
            raise RuntimeError("Unable to download API page (caused by TransportError)")
        return _info(url="https://googlevideo.test/nuevo.webm")

    def plan(n, a, b):
        if n == 0:
            return ("corta", 200_000)
        return None if len(renovaciones) >= 6 else 403

    assert _bajar(cortado([], plan), renew=renew) == PAYLOAD
    assert len(renovaciones) == 6 > stream.Upstream.MAX_RENEW


def test_renovar_que_falla_por_el_video_no_se_reintenta(sin_esperas):
    async def renew(viejo):
        raise RuntimeError("Video unavailable")

    with pytest.raises(RuntimeError, match="unavailable"):
        _bajar(cortado([], lambda n, a, b: 403 if n else None), renew=renew)


def test_resolver_a_mitad_espera_a_la_red(monkeypatch, sin_esperas):
    errores = [asyncio.TimeoutError(), RuntimeError("urlopen error getaddrinfo failed")]

    async def resolve(url, **kw):
        if errores:
            raise errores.pop()
        return "ok"

    monkeypatch.setattr(stream, "resolve", resolve)
    assert asyncio.run(stream.resolve_patiently(URL)) == "ok"
    errores.append(RuntimeError("HTTP Error 429: Unable to download"))
    with pytest.raises(RuntimeError, match="429"):
        asyncio.run(stream.resolve_patiently(URL))


def test_la_cabeza_en_memoria_tambien_aguanta_el_corte(api, monkeypatch, sin_esperas):
    sembrar()
    pedidos = []
    instalar_cliente(monkeypatch, cortado(
        pedidos, lambda n, a, b: "caido" if n in (1, 2, 3) else None))
    asyncio.run(stream.prefetch_head(VID, stream._cache[VID], size=300_000))
    stream._client = None
    assert api.get("/api/stream", params={"url": URL}).content == PAYLOAD


def test_una_lectura_colgada_se_corta_antes_en_el_reproductor():
    pedidos = []
    _bajar(cortado(pedidos, lambda *a: None))
    assert pedidos[0][1]["read"] == stream.READ_TIMEOUT_S


@pytest.mark.parametrize("antes_de_la_respuesta", [False, True],
                         ids=["a-mitad", "antes-de-la-respuesta"])
def test_si_el_cliente_se_va_durante_el_corte_se_deja_de_insistir(
        monkeypatch, antes_de_la_respuesta):
    """Saltar de cancion o cerrar durante el corte no deja reintentos sueltos."""
    monkeypatch.setenv("YTDLP_ENABLED", "1")
    monkeypatch.setattr(stream, "RETRY_BACKOFF_S", (0.02,))
    sources._register_ytdlp()  # sin lifespan nadie registra la fuente
    sembrar()
    pedidos, enviados = [], []

    def plan(n, a, b):
        return ("corta", 200_000) if n == 0 and not antes_de_la_respuesta else "caido"

    instalar_cliente(monkeypatch, cortado(pedidos, plan))
    rango = b"bytes=1000-" if antes_de_la_respuesta else b"bytes=0-"
    scope = {
        "type": "http", "asgi": {"version": "3.0", "spec_version": "2.3"},
        "http_version": "1.1", "method": "GET", "scheme": "http",
        "path": "/api/stream", "raw_path": b"/api/stream", "root_path": "",
        "query_string": urlencode({"url": URL}).encode(),
        "headers": [(b"host", b"test"), (b"range", rango)],
        "client": ("127.0.0.1", 1), "server": ("test", 80),
    }

    async def correr():
        fuera = asyncio.Event()
        primero = [{"type": "http.request", "body": b"", "more_body": False}]

        async def receive():
            if primero:
                return primero.pop()
            await fuera.wait()
            return {"type": "http.disconnect"}

        async def send(message):
            enviados.append(message["type"])

        tarea = asyncio.create_task(create_app()(scope, receive, send))
        await asyncio.sleep(0.4)
        assert len(pedidos) > 3, "seguia insistiendo"
        fuera.set()
        await asyncio.wait_for(tarea, 2)
        vistos = len(pedidos)
        await asyncio.sleep(0.2)
        assert len(pedidos) == vistos
        assert len(asyncio.all_tasks()) == 1, "ninguna tarea suelta"

    asyncio.run(correr())
