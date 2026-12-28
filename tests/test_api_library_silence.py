"""`/api/library` con `lead_s`/`tail_s` y `GET /api/silence` (T67 B1).

OFFLINE sobre un `LocalStorage` temporal. Sin registro valido para el tamano
actual la fila sale como siempre (sin campos en la forma clasica; `null` en
la compacta), y `/api/silence` contesta 204: se reproduce sin recortar.
"""
from __future__ import annotations

import asyncio
import io
import subprocess
import threading
import time
import wave
from concurrent.futures import Future
from pathlib import Path

import pytest
from starlette.testclient import TestClient

from conftest import esperar_escaneo_inicial
from backend.app import main, silence
from backend.app.main import COMPACT_FIELDS, create_app
from backend.app.silence import clean_record
from backend.app.storage import set_storage
from backend.app.storage.local import LocalStorage

T0 = 1_760_000_000


@pytest.fixture
def api(tmp_path):
    root = tmp_path / "lib"
    root.mkdir()
    storage = LocalStorage(root, device_id="d1")
    set_storage(storage)
    try:
        with TestClient(create_app()) as client:
            esperar_escaneo_inicial(client)
            yield client, root, storage
    finally:
        set_storage(None)


def _plantar(root: Path, key: str, size: int = 8) -> None:
    path = root / key
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"x" * size)


def _registro(**over) -> dict:
    base = {"lead_s": 0.42, "tail_s": 3.1, "bytes": 8, "at": T0}
    base.update(over)
    return clean_record(base)


def _por_key(client) -> dict:
    return {f["key"]: f for f in client.get("/api/library").json()["files"]}


def test_sin_registro_no_hay_campos_nuevos(api):
    client, root, _ = api
    _plantar(root, "A/a.mp3")

    fila = _por_key(client)["A/a.mp3"]
    assert "lead_s" not in fila and "tail_s" not in fila


def test_con_registro_valido_la_forma_clasica_trae_el_recorte(api):
    client, root, storage = api
    _plantar(root, "A/a.mp3")
    storage.save_silence("A/a.mp3", _registro())

    fila = _por_key(client)["A/a.mp3"]
    assert fila["lead_s"] == 0.42 and fila["tail_s"] == 3.1


def test_un_registro_cero_cero_tambien_viaja(api):
    client, root, storage = api
    _plantar(root, "A/a.mp3")
    storage.save_silence("A/a.mp3", _registro(lead_s=0.0, tail_s=0.0))

    fila = _por_key(client)["A/a.mp3"]
    assert fila["lead_s"] == 0.0 and fila["tail_s"] == 0.0


def test_un_registro_de_otro_tamano_no_se_aplica(api):
    client, root, storage = api
    _plantar(root, "A/a.mp3", size=8)
    storage.save_silence("A/a.mp3", _registro(bytes=8))
    assert "lead_s" in _por_key(client)["A/a.mp3"]

    _plantar(root, "A/a.mp3", size=20)  # otro contenido bajo la misma clave
    # Cambio fuera de la app: se vence a mano la ventana de la firma (T84).
    client.app.state.library_state._signature_checked_at = 0.0
    fila = _por_key(client)["A/a.mp3"]
    assert "lead_s" not in fila and "tail_s" not in fila


def test_la_forma_compacta_lo_agrega_al_final(api):
    client, root, storage = api
    _plantar(root, "A/a.mp3")
    _plantar(root, "A/b.mp3")
    storage.save_silence("A/a.mp3", _registro())

    body = client.get("/api/library?shape=compact").json()
    assert body["fields"][-2:] == ["lead_s", "tail_s"]
    assert list(body["fields"]) == list(COMPACT_FIELDS)
    filas = {row[body["fields"].index("key")]: dict(zip(body["fields"], row))
             for row in body["rows"]}
    assert filas["A/a.mp3"]["lead_s"] == 0.42
    assert filas["A/a.mp3"]["tail_s"] == 3.1
    # Sin dato viaja null, no desaparece la columna.
    assert filas["A/b.mp3"]["lead_s"] is None
    assert filas["A/b.mp3"]["tail_s"] is None


def test_escribir_un_registro_invalida_la_firma_de_la_instantanea(api):
    client, root, storage = api
    _plantar(root, "A/a.mp3")
    client.get("/api/library")  # instantanea servida

    antes = storage.fast_signature()
    storage.save_silence("A/a.mp3", _registro())
    assert storage.fast_signature() != antes
    # Y la lista siguiente ya muestra el recorte, sin reiniciar nada.
    assert _por_key(client)["A/a.mp3"]["lead_s"] == 0.42


# ------------------------------------------------------------- /api/silence
def test_silence_con_registro_valido_es_200(api):
    client, root, storage = api
    _plantar(root, "A/a.mp3")
    storage.save_silence("A/a.mp3", _registro())

    r = client.get("/api/silence", params={"key": "A/a.mp3"})
    assert r.status_code == 200
    assert r.json() == {"lead_s": 0.42, "tail_s": 3.1}


def test_silence_sin_registro_es_204(api):
    client, root, _ = api
    _plantar(root, "A/a.mp3")

    r = client.get("/api/silence", params={"key": "A/a.mp3"})
    assert r.status_code == 204
    assert not r.content


def test_silence_con_registro_de_otro_tamano_es_204(api):
    client, root, storage = api
    _plantar(root, "A/a.mp3", size=8)
    storage.save_silence("A/a.mp3", _registro(bytes=999))

    r = client.get("/api/silence", params={"key": "A/a.mp3"})
    assert r.status_code == 204


def test_silence_registro_cero_cero_es_200(api):
    client, root, storage = api
    _plantar(root, "A/a.mp3")
    storage.save_silence("A/a.mp3", _registro(lead_s=0.0, tail_s=0.0))

    r = client.get("/api/silence", params={"key": "A/a.mp3"})
    assert r.status_code == 200
    assert r.json() == {"lead_s": 0.0, "tail_s": 0.0}


@pytest.mark.parametrize("key", ["yt:WT-VE9OyAJk",
                                 "ia:olivia-1969/01 Olivia.mp3"])
def test_silence_id_guardado_sin_archivo_es_204(api, key):
    # El motor pide el recorte de las guardadas por streaming con su id
    # (`yt:`/`ia:`), que no es una clave de biblioteca: no hay nada que
    # medir ni que recortar, y un 400 le haria loguear un error.
    client, root, _ = api
    _plantar(root, "A/a.mp3")

    r = client.get("/api/silence", params={"key": key})
    assert r.status_code == 204
    assert not r.content


@pytest.mark.parametrize("key", ["yt:../../etc/passwd.mp3",
                                 "ia:ident/../a.mp3"])
def test_silence_id_guardado_con_traversal_es_400(api, key):
    client, root, _ = api
    _plantar(root, "A/a.mp3")

    r = client.get("/api/silence", params={"key": key})
    assert r.status_code == 400


@pytest.mark.parametrize("key", ["../A/a.mp3", "/A/a.mp3", "A/../a.mp3",
                                 "A\\a.mp3", "", "A//a.mp3"])
def test_silence_clave_invalida_es_400(api, key):
    client, root, _ = api
    _plantar(root, "A/a.mp3")

    r = client.get("/api/silence", params={"key": key})
    assert r.status_code == 400


def test_silence_sin_clave_es_400(api):
    client, _root, _ = api
    assert client.get("/api/silence").status_code == 400


def test_silence_archivo_inexistente_es_404(api):
    client, root, _ = api
    _plantar(root, "A/a.mp3")

    r = client.get("/api/silence", params={"key": "A/no-esta.mp3"})
    assert r.status_code == 404


# ------------------------------------------------- analisis a pedido (sin relleno)
@pytest.fixture
def procesos(monkeypatch):
    """Cada ffmpeg/ffprobe que arranca el analisis, contado y sin ejecutar."""
    lanzados: list[str] = []
    wav = io.BytesIO()
    with wave.open(wav, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(1000)
        w.writeframes(b"\0\0" * 2000 + b"\x10\x27" * 4000)

    def run(command, **_kwargs):
        lanzados.append(Path(command[0]).name)
        salida = b"200.0\n" if command[0] == "ffprobe" else wav.getvalue()
        return subprocess.CompletedProcess(command, 0, salida, b"")

    monkeypatch.setattr(silence.shutil, "which", lambda name: name)
    monkeypatch.setattr(silence.subprocess, "run", run)
    return lanzados


def test_al_arrancar_no_se_analiza_la_biblioteca(tmp_path, monkeypatch,
                                                 procesos):
    """Antes el arranque media TODAS las canciones sin registro (3 procesos
    por cancion, 30.000 en una carpeta de 10.000), se fueran a oir o no."""
    root = tmp_path / "lib"
    root.mkdir()
    for i in range(5):
        _plantar(root, f"A/{i}.mp3")
    monkeypatch.setattr(silence, "BACKFILL_DELAY_S", 0.0, raising=False)
    set_storage(LocalStorage(root, device_id="d1"))
    try:
        with TestClient(create_app()) as client:
            assert client.get("/api/library").status_code == 200
            time.sleep(0.5)
            assert procesos == []
    finally:
        set_storage(None)


def test_silence_sin_registro_mide_en_el_momento(api, procesos):
    client, root, storage = api
    _plantar(root, "A/a.mp3")
    _plantar(root, "A/b.mp3")

    r = client.get("/api/silence", params={"key": "A/a.mp3"})
    assert r.status_code == 200
    assert r.json() == {"lead_s": 2.0, "tail_s": 0.0}
    # Solo la pedida: ffprobe, cabeza y cola. La otra ni se toca.
    assert len(procesos) == 3
    assert list(storage.load_silence()) == ["A/a.mp3"]

    assert client.get("/api/silence",
                      params={"key": "A/a.mp3"}).status_code == 200
    assert len(procesos) == 3


def test_silence_registro_de_otro_tamano_se_vuelve_a_medir(api, procesos):
    client, root, storage = api
    _plantar(root, "A/a.mp3", size=8)
    storage.save_silence("A/a.mp3", _registro(bytes=999))

    r = client.get("/api/silence", params={"key": "A/a.mp3"})
    assert r.status_code == 200 and len(procesos) == 3
    assert storage.load_silence()["A/a.mp3"]["bytes"] == 8


@pytest.mark.parametrize("key", ["../fuera.mp3", "A/cover.jpg", "A/no.mp3",
                                 "yt:WT-VE9OyAJk"])
def test_silence_no_mide_lo_que_no_es_audio_de_la_biblioteca(api, procesos, key):
    client, root, _ = api
    _plantar(root, "A/cover.jpg")
    (root.parent / "fuera.mp3").write_bytes(b"x")

    assert client.get("/api/silence",
                      params={"key": key}).status_code in (204, 400, 404)
    assert procesos == []


def test_silence_si_tarda_contesta_204_y_guarda_igual(api, procesos,
                                                       monkeypatch):
    client, root, storage = api
    _plantar(root, "A/a.mp3")
    suelta = threading.Event()
    real = silence.detect_silence
    monkeypatch.setattr(silence, "detect_silence",
                        lambda p: suelta.wait(10) and real(p))
    monkeypatch.setattr(main, "SILENCE_WAIT_S", 0.1)

    assert client.get("/api/silence",
                      params={"key": "A/a.mp3"}).status_code == 204
    suelta.set()
    assert silence.analyse_on_demand(storage, "A/a.mp3").result(5)
    assert client.get("/api/silence",
                      params={"key": "A/a.mp3"}).status_code == 200
    assert len(procesos) == 3


def test_silence_deja_de_esperar_si_el_cliente_se_va(monkeypatch):
    pendiente: Future = Future()
    monkeypatch.setattr(silence, "analyse_on_demand", lambda *a: pendiente)

    class Ido:
        async def is_disconnected(self) -> bool:
            return True

    empieza = time.monotonic()
    assert asyncio.run(main._measure_silence(Ido(), None, "A/a.mp3")) is None
    assert time.monotonic() - empieza < 2
    assert not pendiente.cancelled()  # el analisis sigue y guarda igual
