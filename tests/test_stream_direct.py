"""La peticion directa a YouTube (stream_direct): formatos, respaldos y estado."""
from __future__ import annotations

import asyncio
import json
import time

import httpx
import pytest

from backend.app import stream, stream_direct

URL = "https://www.youtube.com/watch?v=abcdefghijk"
CLIENTE = {"id": "101", "context": {"clientName": "VISIONOS", "clientVersion": "1.02",
                                    "userAgent": "agente", "hl": "en"}}


def formato(itag=251, mime='audio/webm; codecs="opus"', quality="MEDIUM", rate=141550, **extra):
    return {"itag": itag, "url": f"https://googlevideo.test/{itag}?expire=9999999999",
            "mimeType": mime, "bitrate": rate + 9000, "averageBitrate": rate,
            "contentLength": "3648483", "approxDurationMs": "206201",
            "audioQuality": f"AUDIO_QUALITY_{quality}", **extra}


def respuesta(*formatos, status="OK", **details):
    return {"playabilityStatus": {"status": status},
            "videoDetails": {"lengthSeconds": "206", **details},
            "streamingData": {"adaptiveFormats": list(formatos)}}


NORMAL = respuesta(
    formato(137, "video/mp4; codecs=\"avc1\"", rate=4_000_000),
    formato(139, 'audio/mp4; codecs="mp4a.40.5"', "LOW", 48813),
    formato(140, 'audio/mp4; codecs="mp4a.40.2"', "MEDIUM", 129502),
    formato(251))


@pytest.fixture(autouse=True)
def limpio(tmp_path, monkeypatch):
    stream.clear()
    monkeypatch.setattr(stream_direct, "_path", lambda: tmp_path / "estado.json")
    yield
    stream.clear()


@pytest.fixture
def youtube(monkeypatch):
    """YouTube de mentira: `poner(cuerpo o funcion)`; guarda las peticiones."""
    class Falso:
        pedidas: list = []
        cuerpo = NORMAL

    falso = Falso()
    falso.pedidas = []

    def handler(request):
        falso.pedidas.append(request)
        c = falso.cuerpo
        if isinstance(c, Exception):
            raise c
        return c if isinstance(c, httpx.Response) else httpx.Response(200, json=c)

    cliente = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    monkeypatch.setattr(stream, "client", lambda: cliente)
    monkeypatch.setattr(stream, "_fetch_visitor_sync", lambda: "visitor-nuevo")
    stream_direct._save(client=CLIENTE)
    return falso


@pytest.fixture
def ytdlp(monkeypatch):
    """El camino de yt-dlp: cuenta cuantas veces se usa."""
    usos = []

    async def resolver(url, clave, quality):
        usos.append(url)
        return stream.StreamInfo(url="https://googlevideo.test/ytdlp", headers={}, ext="webm",
                                 mime="audio/webm", filesize=1, duration=1,
                                 expires_at=time.time() + 3600, path="fast")

    monkeypatch.setattr(stream, "_resolve_ytdlp", resolver)
    return usos


def test_una_cancion_normal_no_pasa_por_ytdlp(youtube, ytdlp):
    info = asyncio.run(stream.resolve(URL))
    assert (info.path, info.ext, info.filesize, info.duration) == ("direct", "webm", 3648483, 206)
    assert info.url.startswith("https://googlevideo.test/251")
    assert info.visitor == "visitor-nuevo" and ytdlp == []
    (r,) = youtube.pedidas
    assert r.headers["x-goog-visitor-id"] == "visitor-nuevo"
    assert json.loads(r.content)["videoId"] == "abcdefghijk"


@pytest.mark.parametrize("quality, itag", [(None, 251), ("saver", 139), ("high", 251)])
def test_la_calidad_elegida_se_respeta(youtube, ytdlp, quality, itag):
    assert f"/{itag}?" in asyncio.run(stream.resolve(URL, quality=quality)).url


@pytest.mark.parametrize("cuerpo", [
    respuesta(formato(), status="LOGIN_REQUIRED"),
    respuesta(formato(), status="UNPLAYABLE"),
    respuesta(formato(), isLive=True),
    respuesta(),
    respuesta(formato(audioTrack={"id": "en.4"})),
    respuesta(formato(drmFamilies=["WIDEVINE"])),
    respuesta({**formato(), "url": None, "signatureCipher": "s=x"}),
    respuesta(formato(quality="NUEVA")),
    respuesta({**formato(), "contentLength": None}),
    respuesta(formato(approxDurationMs="30000")),
    {"playabilityStatus": {"status": "OK"}},
])
def test_lo_que_no_es_normal_lo_resuelve_ytdlp(youtube, ytdlp, cuerpo):
    youtube.cuerpo = cuerpo
    for _ in range(stream_direct.MAX_FAILURES + 1):
        assert asyncio.run(stream.resolve(URL, force=True)).path == "fast"
    assert len(ytdlp) == stream_direct.MAX_FAILURES + 1
    # El video es raro, la peticion funciona: no se deja de usar.
    assert stream_direct.ready()


@pytest.mark.parametrize("cuerpo", [
    httpx.Response(400, json={}), httpx.Response(200, text="<html>"),
    httpx.Response(200, json={}), httpx.Response(200, json=[]),
])
def test_si_la_peticion_deja_de_servir_se_aparta_un_rato(youtube, ytdlp, cuerpo, monkeypatch):
    youtube.cuerpo = cuerpo
    for _ in range(stream_direct.MAX_FAILURES + 3):
        assert asyncio.run(stream.resolve(URL, force=True)).path == "fast"
    assert len(youtube.pedidas) == stream_direct.MAX_FAILURES
    ahora = time.time()
    monkeypatch.setattr(stream_direct.time, "time", lambda: ahora + stream_direct.PAUSE_S + 1)
    assert stream_direct.ready()


def test_sin_red_no_se_aparta(youtube, ytdlp):
    youtube.cuerpo = httpx.ConnectError("sin red")
    for _ in range(stream_direct.MAX_FAILURES + 1):
        asyncio.run(stream.resolve(URL, force=True))
    assert stream_direct.ready()


def test_sin_datos_del_cliente_todo_sigue_como_antes(youtube, ytdlp):
    stream_direct.forget()
    assert asyncio.run(stream.resolve(URL)).path == "fast"
    assert youtube.pedidas == []


def reiniciar():
    """Otro arranque: la memoria vacia y el disco como quedo."""
    with stream._visitor_lock:
        stream._visitor = stream._visitor_stale = None
        stream._visitor_at = stream._visitor_failed_at = 0.0
    stream._cache.clear()
    stream_direct._state = None


def test_el_proximo_arranque_usa_lo_guardado(youtube, ytdlp, monkeypatch):
    asyncio.run(stream.resolve(URL))
    reiniciar()
    monkeypatch.setattr(stream, "_fetch_visitor_sync", lambda: pytest.fail("no hace falta otro"))
    info = asyncio.run(stream.resolve(URL))
    assert (info.path, info.visitor) == ("direct", "visitor-nuevo")


def test_un_visitor_guardado_vencido_o_descartado_no_vuelve(youtube, ytdlp, monkeypatch):
    stream_direct.save_visitor("viejo", time.time() - stream.VISITOR_TTL_S - 1)
    info = asyncio.run(stream.resolve(URL))
    assert info.visitor == "visitor-nuevo"
    assert stream.discard_visitor(info)
    assert stream_direct.saved_visitor() is None
    reiniciar()
    monkeypatch.setattr(stream, "_fetch_visitor_sync", lambda: "otro")
    assert asyncio.run(stream.resolve(URL)).visitor == "otro"


@pytest.mark.parametrize("texto", ["", "{", "[]", '{"v": 99, "client": {}}'])
def test_un_estado_roto_en_disco_se_ignora(texto, tmp_path):
    (tmp_path / "estado.json").write_text(texto, encoding="utf-8")
    stream_direct._state = None
    assert stream_direct.ready() is False
    assert stream_direct.saved_visitor() is None


def test_los_datos_del_cliente_salen_de_ytdlp():
    base = pytest.importorskip("yt_dlp.extractor.youtube._base")
    if stream_direct.CLIENT not in base.INNERTUBE_CLIENTS:
        pytest.skip("este yt-dlp no trae el cliente")
    assert stream_direct.learn() and stream_direct.ready()
    context = stream_direct._state["client"]["context"]
    assert context["clientName"] == "VISIONOS" and context["userAgent"]


def test_un_cliente_que_pasa_a_necesitar_js_apaga_la_peticion(monkeypatch):
    base = pytest.importorskip("yt_dlp.extractor.youtube._base")
    stream_direct._save(client=CLIENTE)
    monkeypatch.setitem(base.INNERTUBE_CLIENTS, stream_direct.CLIENT, {
        "INNERTUBE_CONTEXT": {"client": CLIENTE["context"]},
        "INNERTUBE_CONTEXT_CLIENT_NAME": 101, "REQUIRE_JS_PLAYER": True})
    assert stream_direct.learn() is False and stream_direct.ready() is False
