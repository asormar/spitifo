"""Las cabezas en disco: repetir tras reiniciar sin red de por medio, y los
fallos de disco, de archivo y de red. TODO OFFLINE (googlevideo de mentira)."""
from __future__ import annotations

import asyncio
import json
import os
import time
from urllib.parse import urlencode

import httpx
import pytest

from backend.app import stream

#: Sin este modulo (antes del arreglo) el primer test falla por lo que mide.
stream_heads = getattr(stream, "stream_heads", None)

from test_stream import (PAYLOAD, TOTAL, URL, VID, api, fake_pool,  # noqa: F401
                          format_info, limpio)

HEAD = stream.HEAD_BYTES


def url_de(itag="251", lmt="111"):
    return (f"https://googlevideo.test/audio.webm?expire={int(time.time()) + 3600}"
            f"&itag={itag}&lmt={lmt}&sig=SECRETO")


class Upstream:
    """googlevideo: anota los rangos pedidos; `body` es el archivo de hoy."""

    def __init__(self, monkeypatch, body=PAYLOAD, **url):
        self.body = body
        self.ranges = []
        monkeypatch.setattr(stream, "make_client", lambda: httpx.AsyncClient(
            transport=httpx.MockTransport(self)))
        monkeypatch.setattr(stream, "has_route", lambda: True, raising=False)
        self.calls = fake_pool(monkeypatch, result=lambda: {
            **format_info(url_de(**url)), "filesize": len(self.body)})

    def __call__(self, request):
        a, b = request.headers["range"][6:].split("-")
        a, b = int(a), min(int(b), len(self.body) - 1)
        self.ranges.append((a, b))
        return httpx.Response(206, content=self.body[a:b + 1], headers={
            "content-range": f"bytes {a}-{b}/{len(self.body)}"})


def play(api, rango=None):
    q = urlencode({"url": URL})
    return api.get(f"/api/stream?{q}", headers={"range": rango} if rango else {})


def reiniciar():
    """La app se cierra y se abre: queda lo del disco."""
    if stream_heads is not None:
        stream_heads.flush()
        stream._changed.clear()
    stream._bytes.clear()
    stream._cache.clear()
    stream._client = None


def guardado():
    stream_heads.flush()
    return sorted(stream_heads.directory().glob("*"))


def oir_y_reiniciar(api, monkeypatch, **url):
    Upstream(monkeypatch, **url)
    assert play(api).content == PAYLOAD
    reiniciar()


def test_repetir_tras_reiniciar_no_vuelve_a_pedir_la_cabeza(api, monkeypatch):
    oir_y_reiniciar(api, monkeypatch)
    hoy = Upstream(monkeypatch)
    r = play(api, f"bytes=0-{HEAD - 1}")
    assert r.status_code == 206 and r.content == PAYLOAD[:HEAD]
    assert r.headers["content-range"] == f"bytes 0-{HEAD - 1}/{TOTAL}"
    assert hoy.ranges == [] and hoy.calls == []          # ni red ni resolucion
    assert play(api).content == PAYLOAD
    assert hoy.ranges[0][0] == HEAD


def test_el_disco_no_guarda_url_ni_token_y_se_escribe_una_vez(api, monkeypatch):
    escrituras = []
    real = stream_heads._write
    monkeypatch.setattr(stream_heads, "_write",
                        lambda *a: (escrituras.append(len(a[3])), real(*a)))
    Upstream(monkeypatch)
    for _ in range(3):
        assert play(api).content == PAYLOAD
    reiniciar()
    assert play(api).content == PAYLOAD
    assert escrituras == [HEAD]
    [archivo] = guardado()
    crudo = archivo.read_bytes()
    for prohibido in (b"SECRETO", b"googlevideo", b"expire", b"visitor"):
        assert prohibido not in crudo
    meta = json.loads(crudo.split(b"\n", 1)[0])
    assert (meta["itag"], meta["lmt"], meta["total"]) == ("251", "111", TOTAL)
    assert len(crudo) < HEAD + 512


def test_preparar_no_escribe_en_disco(api, monkeypatch):
    Upstream(monkeypatch)
    info = asyncio.run(stream.resolve(URL))
    asyncio.run(stream.prefetch_head(VID, info))
    assert guardado() == []


@pytest.mark.parametrize("hoy", [
    {"body": bytes(reversed(PAYLOAD))},            # mismo tamano, otro itag
    {"body": PAYLOAD[::-1] + b"x" * 100},           # otro tamano
])
def test_otro_archivo_no_se_mezcla_y_se_recupera(api, monkeypatch, hoy):
    oir_y_reiniciar(api, monkeypatch)
    nuevo = Upstream(monkeypatch, itag="140", lmt="222", **hoy)
    with pytest.raises(Exception):
        play(api)                                   # cabeza vieja y corte
    assert stream.changed(VID)
    # El navegador pide el resto: se le niega, no se empalma.
    assert play(api, f"bytes={HEAD}-").status_code == 502
    # La UI reintenta desde el principio y sale entero el archivo nuevo.
    assert play(api).content == nuevo.body
    assert play(api, f"bytes={HEAD}-").content == nuevo.body[HEAD:]
    reiniciar()
    assert play(api).content == nuevo.body


def test_otro_archivo_en_un_salto_mas_alla_de_la_cabeza(api, monkeypatch):
    oir_y_reiniciar(api, monkeypatch)
    nuevo = Upstream(monkeypatch, itag="140", body=bytes(reversed(PAYLOAD)))
    assert play(api, f"bytes={HEAD + 10}-").status_code == 502
    assert stream.changed(VID)
    assert play(api).content == nuevo.body


def test_si_googlevideo_dice_otro_tamano_tampoco_se_mezcla(api, monkeypatch):
    """El resolve no da el tamano: lo delata el Content-Range."""
    oir_y_reiniciar(api, monkeypatch)
    nuevo = Upstream(monkeypatch, body=PAYLOAD + b"yy")
    fake_pool(monkeypatch, result={**format_info(url_de()), "filesize": None})
    with pytest.raises(Exception):
        play(api)
    assert stream.changed(VID)
    assert play(api).content == nuevo.body


def test_sin_red_falla_enseguida_como_antes(api, monkeypatch):
    oir_y_reiniciar(api, monkeypatch)
    Upstream(monkeypatch)
    monkeypatch.setattr(stream, "has_route", lambda: False)

    async def sin_red(url, **_):
        raise httpx.ConnectError("sin red")

    real = stream.resolve
    monkeypatch.setattr(stream, "resolve", sin_red)
    assert play(api).status_code == 502
    assert len(guardado()) == 1                     # la cabeza sigue ahi
    monkeypatch.setattr(stream, "resolve", real)
    monkeypatch.setattr(stream, "has_route", lambda: True)
    assert play(api).content == PAYLOAD


def rompe(como):
    def aplicar(archivo):
        crudo = archivo.read_bytes()
        archivo.write_bytes({
            "cortado": crudo[:len(crudo) // 2],
            "vacio": b"",
            "basura": b"\x00" * 500,
            "bit cambiado": crudo[:-1] + bytes([crudo[-1] ^ 1]),
            "json ajeno": b'{"v": 9}\nabc',
            "cabecera rara": b"[1]\nabc",
        }[como])
    return aplicar


@pytest.mark.parametrize("como", ["cortado", "vacio", "basura", "bit cambiado",
                                  "json ajeno", "cabecera rara"])
def test_un_archivo_roto_se_ignora_y_se_borra(api, monkeypatch, como):
    oir_y_reiniciar(api, monkeypatch)
    rompe(como)(guardado()[0])
    hoy = Upstream(monkeypatch)
    assert play(api).content == PAYLOAD
    assert hoy.ranges[0][0] == 0
    reiniciar()
    assert stream_heads.load(VID) is not None       # se guardo de nuevo


@pytest.mark.parametrize("donde", ["mkstemp", "replace", "carpeta"])
def test_disco_lleno_o_de_solo_lectura(api, monkeypatch, donde, tmp_path):
    def lleno(*a, **k):
        raise OSError(28, "No space left on device")

    if donde == "carpeta":                           # no se puede ni crear
        estorbo = tmp_path / "archivo"
        estorbo.write_bytes(b"")
        monkeypatch.setattr(stream_heads, "directory", lambda: estorbo / "heads")
    else:
        modulo = stream_heads.tempfile if donde == "mkstemp" else stream_heads.os
        monkeypatch.setattr(modulo, donde, lleno)
    Upstream(monkeypatch)
    assert play(api).content == PAYLOAD
    stream_heads.flush()
    stream._bytes.clear()
    assert play(api).content == PAYLOAD
    if donde != "carpeta":
        assert guardado() == []                      # ni el temporal


def test_la_app_muere_a_media_escritura(api, monkeypatch):
    oir_y_reiniciar(api, monkeypatch)
    [archivo] = guardado()
    resto = archivo.parent / "abc.part"
    archivo.replace(resto)                           # nunca llego el rename
    os.utime(resto, (1, 1))
    Upstream(monkeypatch)
    assert play(api).content == PAYLOAD
    stream_heads._total_of = None                    # como al arrancar
    stream_heads.save("otra", {"total": 3, "ext": "webm", "mime": "a"}, b"abc")
    stream_heads.flush()
    assert not resto.exists()


def test_el_tope_en_disco_saca_las_mas_viejas(monkeypatch):
    monkeypatch.setattr(stream_heads, "BUDGET", 10_000)
    stream_heads._total_of = None
    meta = {"total": 3000, "ext": "webm", "mime": "audio/webm"}
    for i in range(8):
        stream_heads.save(f"k{i}", meta, bytes(3000))
        stream_heads.flush()
        archivo = stream_heads._file(stream_heads.directory(), f"k{i}")
        os.utime(archivo, (time.time() - 100 + i,) * 2)
    assert sum(f.stat().st_size for f in guardado()) <= 10_000
    assert stream_heads.load("k7") and stream_heads.load("k6")
    assert stream_heads.load("k0") is None


def test_en_android_va_al_cache_del_sistema(monkeypatch, tmp_path):
    monkeypatch.delenv("SPITIFO_CACHE_DIR")
    monkeypatch.setenv("SPITIFO_PLATFORM", "android")
    monkeypatch.setenv("TMPDIR", str(tmp_path))
    assert stream_heads.directory() == tmp_path / "stream-heads"


def test_una_mezcla_larga_no_echa_a_las_demas():
    """Con 100 MiB de una sola pista, las otras seis siguen en memoria."""
    info = stream.StreamInfo(url="u", headers={}, ext="webm", mime="audio/webm",
                             filesize=200 << 20, duration=None,
                             expires_at=time.time() + 100, path="direct")
    for i in range(6):
        stream.bytes_entry(f"s{i}", info).add(0, bytes(stream.HEAD_BYTES))
    mix = stream.bytes_entry("mix", info)
    piece = bytes(1 << 20)
    for i in range(100):
        mix.add(mix.have, piece)
        stream.trim_bytes(mix)
    assert mix.have == stream.ENTRY_MAX
    assert len(stream._bytes) == 7
