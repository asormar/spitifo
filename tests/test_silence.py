"""Silencio de borde (`silence.py`): barrido, libro por dispositivo y analisis.

Todo OFFLINE: el barrido se prueba directo sobre muestras, sin ffmpeg; la
integracion usa un WAV sintetico generado con `wave` de la stdlib (se salta
si no hay ffmpeg) y el Drive falso de `tests/fake_drive.py`. Nada baja un
archivo de la nube solo para analizarlo: ese es un contrato que se prueba.
"""
from __future__ import annotations

import math
import random
import shutil
import struct
import subprocess
import threading
import time
import wave
from array import array
from pathlib import Path

import httpx
import pytest

from backend.app import silence
from backend.app.silence import (MIN_SILENCE_S, SILENCE_PEAK, WINDOW_S,
                                 SilenceBook, SilenceFormatError, analyse_key,
                                 backfill_local, clean_record, detect_silence,
                                 edges_from_samples, make_record,
                                 parse_silence_file, schedule_analysis,
                                 silence_file, silence_fields,
                                 start_local_backfill, valid_record, with_silence)
from backend.app.storage.local import STATE_DIR, LocalStorage

T0 = 1_760_000_000  # 2025-10-09, UTC
MES_0 = "2025-10"
SIN_FFMPEG = shutil.which("ffmpeg") is None
requiere_ffmpeg = pytest.mark.skipif(SIN_FFMPEG, reason="ffmpeg no esta en el PATH")

RATE = 44100


def _rec(**over) -> dict:
    base = {"lead_s": 0.42, "tail_s": 3.1, "bytes": 1000, "at": T0}
    base.update(over)
    return base


# -------------------------------------------------------------- el barrido
# Una ventana son 80 muestras a 8 kHz. El barrido es puro: se prueba sin
# ffmpeg, con las mismas muestras que desarma el decode de los chunks.
PURE_RATE = 8000


def _silencio(seconds: float, rate: int = PURE_RATE) -> list[int]:
    return [0] * int(round(seconds * rate))


def _tono(seconds: float, amp: int = 12000, rate: int = PURE_RATE) -> list[int]:
    return [int(amp * math.sin(2 * math.pi * 440 * i / rate))
            for i in range(int(round(seconds * rate)))]


def test_edges_solo_silencio_al_principio():
    samples = _silencio(1.25) + _tono(2)
    assert edges_from_samples(samples, PURE_RATE) == {
        "lead_s": 1.25, "tail_s": 0.0}


def test_edges_solo_silencio_al_final():
    samples = _tono(2) + _silencio(2.5)
    assert edges_from_samples(samples, PURE_RATE) == {
        "lead_s": 0.0, "tail_s": 2.5}


def test_edges_un_silencio_en_el_medio_no_se_toca():
    samples = _tono(1) + _silencio(2) + _tono(1)
    assert edges_from_samples(samples, PURE_RATE) == {
        "lead_s": 0.0, "tail_s": 0.0}


def test_edges_ambos_bordes_y_el_medio_intacto():
    samples = (_silencio(1) + _tono(1) + _silencio(2) + _tono(1)
               + _silencio(2))
    assert edges_from_samples(samples, PURE_RATE) == {
        "lead_s": 1.0, "tail_s": 2.0}


def test_edges_tono_quieto_sobre_el_umbral_cuenta_como_sonido():
    # ~-30 dBFS de punta a punta: nunca baja de -45 dB, se toca entero.
    amp = int(32768 * 10 ** (-30 / 20))
    assert edges_from_samples(_tono(2, amp=amp), PURE_RATE) == {
        "lead_s": 0.0, "tail_s": 0.0}


def test_edges_el_umbral_es_el_pico_de_menos_45_db():
    # 10**(-45/20) * 32768 ~= 184.3: un pico de 184 es silencio, 185 suena.
    assert edges_from_samples([184] * PURE_RATE, PURE_RATE) == {
        "lead_s": 1.0, "tail_s": 1.0}
    assert edges_from_samples([185] * PURE_RATE, PURE_RATE) == {
        "lead_s": 0.0, "tail_s": 0.0}


def test_edges_todo_silencio_devuelve_la_ventana_entera():
    # Cabeza de 6 s muda: lead 6.0 (el motor no lo recorta, su tope es 5).
    assert edges_from_samples(_silencio(silence.LEAD_WINDOW_S),
                              PURE_RATE) == {"lead_s": 6.0, "tail_s": 6.0}
    # Cola de 16 s muda: tail 16.0 (el motor no lo recorta, su tope es 15).
    assert edges_from_samples(_silencio(silence.TAIL_WINDOW_S),
                              PURE_RATE) == {"lead_s": 16.0, "tail_s": 16.0}


def test_edges_un_borde_de_menos_de_un_decimo_es_cero():
    assert edges_from_samples(_silencio(0.05) + _tono(1), PURE_RATE) == {
        "lead_s": 0.0, "tail_s": 0.0}
    assert edges_from_samples(_tono(1) + _silencio(0.05), PURE_RATE) == {
        "lead_s": 0.0, "tail_s": 0.0}


def _edges_barriendo_todo(samples, rate: int) -> dict:
    """La version anterior, que miraba TODAS las ventanas: la referencia."""
    if not rate or rate <= 0 or not samples:
        return {"lead_s": 0.0, "tail_s": 0.0}
    window = max(1, int(round(rate * WINDOW_S)))
    duration = len(samples) / rate
    first = last = None
    for start in range(0, len(samples), window):
        chunk = samples[start:start + window]
        if max(max(chunk), -min(chunk)) < SILENCE_PEAK:
            continue
        index = start // window
        first = index if first is None else first
        last = index
    if first is None:
        return {"lead_s": round(duration, 3), "tail_s": round(duration, 3)}
    lead = first * window / rate
    tail = duration - min((last + 1) * window, len(samples)) / rate
    return {"lead_s": round(0.0 if lead < MIN_SILENCE_S else lead, 3),
            "tail_s": round(0.0 if tail < MIN_SILENCE_S else tail, 3)}


def test_edges_desde_los_extremos_da_lo_mismo_que_barrer_todo():
    azar = random.Random(7)
    picos = [183, 184, 185, -184, -185, 30000, -32768, 32767]
    casos = [([], 44100), ([0] * 4410, 0), ([9000] * 10, -1),
             ([0] * 4410, 44100), ([9000] * 441, 44100), ([0], 44100),
             ([-32768], 44100), ([0] * 882 + [9000], 44100),
             ([9000] + [0] * 900, 44100), ([0, 9000, 0], 40)]
    for _ in range(2000):
        rate = azar.choice([1, 40, 100, 1000, 8000, 44100])
        samples = [0] * azar.randrange(0, 6000)
        for _ in range(azar.choice([0, 1, 2, 3, 20])):
            if samples:
                samples[azar.randrange(len(samples))] = azar.choice(picos)
        casos.append((samples, rate))
    for samples, rate in casos:
        crudo = array("h", samples)
        assert edges_from_samples(crudo, rate) == _edges_barriendo_todo(
            crudo, rate), (len(samples), rate)


def test_edges_no_mira_las_ventanas_del_medio():
    class Contadas(list):
        cortes = 0

        def __getitem__(self, item):
            type(self).cortes += 1
            return super().__getitem__(item)

    muestras = Contadas([9000] * 44100 * 10)  # 1000 ventanas, todas suenan
    edges_from_samples(muestras, 44100)
    assert Contadas.cortes == 2


# ---------------------------------------------------------------- el registro
def test_clean_record_acepta_el_cero_analizado_y_limpio():
    assert clean_record(_rec(lead_s=0, tail_s=0)) == {
        "lead_s": 0.0, "tail_s": 0.0, "bytes": 1000, "at": T0}


@pytest.mark.parametrize("campo,valor", [
    ("lead_s", -1), ("lead_s", "un rato"), ("lead_s", True),
    ("tail_s", None), ("tail_s", float("inf")), ("tail_s", float("nan")),
    ("at", "ayer"), ("at", -1), ("at", False),
    ("bytes", None), ("bytes", 1.5), ("bytes", -3),
])
def test_clean_record_rechaza_lo_que_no_es_un_registro(campo, valor):
    assert clean_record(_rec(**{campo: valor})) is None
    assert clean_record("nope") is None


def test_make_record_arma_desde_la_medicion():
    rec = make_record({"lead_s": 1.23456, "tail_s": 2.0}, 99, T0 + 0.9)
    assert rec == {"lead_s": 1.235, "tail_s": 2.0, "bytes": 99, "at": T0}
    assert make_record(None, 99, T0) is None


def test_el_libro_vuelve_igual_y_ordena():
    uno = SilenceBook(files={"b": clean_record(_rec()),
                             "a": clean_record(_rec(bytes=5))})
    otro = SilenceBook(files={"a": clean_record(_rec(bytes=5)),
                              "b": clean_record(_rec())})
    assert uno.to_bytes() == otro.to_bytes()
    assert SilenceBook.from_bytes(uno.to_bytes()).files == uno.files


def test_una_version_desconocida_se_rechaza():
    with pytest.raises(SilenceFormatError):
        SilenceBook.from_bytes(b'{"version": 2, "files": {}}')


def test_un_registro_roto_no_tira_a_los_demas():
    import json
    data = json.dumps({"version": 1, "files": {
        "a": _rec(), "b": {"lead_s": -2}}}).encode()
    assert set(SilenceBook.from_bytes(data).files) == {"a"}


def test_merged_gana_el_at_mas_nuevo():
    viejo = SilenceBook(files={"a": clean_record(_rec(at=T0, lead_s=1.0))})
    nuevo = SilenceBook(files={"a": clean_record(_rec(at=T0 + 5, lead_s=2.0))})
    assert viejo.merged(nuevo).files["a"]["lead_s"] == 2.0
    assert nuevo.merged(viejo).files["a"]["lead_s"] == 2.0


def test_nombres_de_los_fragmentos_por_mes():
    name = silence_file("dev-1", MES_0)
    assert name == "silence-dev-1-2025-10.json"
    assert parse_silence_file(name) == ("dev-1", MES_0)
    for malo in ("silence-dev.json", "fileinfo-d-2025-10.json",
                 "listens-d-2025-10.json"):
        assert parse_silence_file(malo) is None


# --------------------------------------------------------------------- el join
def test_silence_fields_con_el_mismo_tamano():
    rec = clean_record(_rec())
    assert silence_fields(rec, {"bytes": 1000}) == {
        "lead_s": 0.42, "tail_s": 3.1}


def test_un_registro_de_otro_tamano_no_se_aplica():
    rec = clean_record(_rec())
    assert silence_fields(rec, {"bytes": 999}) == {}
    assert silence_fields(None, {"bytes": 1000}) == {}
    assert valid_record({"k": rec}, "k", 999) is None


def test_with_silence_no_muta_y_sin_registros_devuelve_lo_mismo():
    files = [{"key": "A/a.mp3", "bytes": 1000}, {"key": "A/b.mp3", "bytes": 5}]
    out = with_silence(files, {"A/a.mp3": clean_record(_rec())})
    assert out[0]["lead_s"] == 0.42 and "lead_s" not in files[0]
    assert out[1] == files[1]
    assert with_silence(files, {}) is files


# ----------------------------------------------------------- storage local
def _local(tmp_path, device="d1") -> LocalStorage:
    return LocalStorage(tmp_path, device_id=device)


def test_local_guarda_en_la_carpeta_oculta_y_roundtrip(tmp_path):
    storage = _local(tmp_path)
    (tmp_path / "A").mkdir()
    (tmp_path / "A" / "a.mp3").write_bytes(b"x" * 4)
    storage.save_silence("A/a.mp3", clean_record(_rec(bytes=4)))

    assert (tmp_path / STATE_DIR / f"silence-d1-{MES_0}.json").exists()
    assert [f.key for f in storage.list()] == ["A/a.mp3"]
    assert storage.load_silence()["A/a.mp3"] == clean_record(_rec(bytes=4))


def test_local_dos_dispositivos_se_mergean_por_at(tmp_path):
    _local(tmp_path, "d1").save_silence("k", clean_record(_rec(at=T0)))
    _local(tmp_path, "d2").save_silence(
        "k", clean_record(_rec(at=T0 + 9, lead_s=9.9)))
    _local(tmp_path, "d2").save_silence("otro", clean_record(_rec(at=T0 + 9)))

    vista = _local(tmp_path, "d3").load_silence()
    assert vista["k"]["lead_s"] == 9.9
    assert set(vista) == {"k", "otro"}


def test_local_un_registro_invalido_no_se_guarda(tmp_path):
    with pytest.raises(ValueError):
        _local(tmp_path).save_silence("k", {"lead_s": -1})
    assert not (tmp_path / STATE_DIR).exists()


def test_local_un_fragmento_propio_ilegible_no_se_pisa(tmp_path):
    storage = _local(tmp_path)
    path = tmp_path / STATE_DIR / f"silence-d1-{MES_0}.json"
    path.parent.mkdir(parents=True)
    path.write_bytes(b"{roto")

    with pytest.raises(RuntimeError):
        storage.save_silence("k", clean_record(_rec()))
    assert path.read_bytes() == b"{roto"


def _contar_escrituras(monkeypatch) -> list[str]:
    escrituras: list[str] = []
    real = LocalStorage._silence_write

    def contado(self, name, data, ref=None):
        escrituras.append(name)
        return real(self, name, data, ref)

    monkeypatch.setattr(LocalStorage, "_silence_write", contado)
    return escrituras


def test_local_save_silence_many_escribe_una_sola_vez_por_mes(tmp_path,
                                                              monkeypatch):
    escrituras = _contar_escrituras(monkeypatch)
    storage = _local(tmp_path)
    records = {f"A/{c}.mp3": clean_record(_rec(bytes=4)) for c in "abc"}

    assert storage.save_silence_many(records) == 3
    assert escrituras == [f"silence-d1-{MES_0}.json"]
    assert storage.load_silence() == records

    # Una tanda vacia no escribe nada.
    assert storage.save_silence_many({}) == 0
    assert escrituras == [f"silence-d1-{MES_0}.json"]


def test_local_save_silence_many_invalido_no_escribe_nada(tmp_path, monkeypatch):
    escrituras = _contar_escrituras(monkeypatch)
    with pytest.raises(ValueError):
        _local(tmp_path).save_silence_many(
            {"ok": clean_record(_rec()), "roto": {"lead_s": -1}})
    assert escrituras == []
    assert not (tmp_path / STATE_DIR).exists()


def test_local_save_silence_many_no_pisa_un_registro_mas_nuevo(tmp_path):
    storage = _local(tmp_path)
    storage.save_silence("k", clean_record(_rec(at=T0 + 9, lead_s=9.9)))

    storage.save_silence_many({
        "k": clean_record(_rec(at=T0, lead_s=1.0)),
        "otro": clean_record(_rec(at=T0)),
    })
    vista = storage.load_silence()
    assert vista["k"]["lead_s"] == 9.9
    assert "otro" in vista


# ----------------------------------------------------------------- en Drive
class _Tokens:
    def access_token(self) -> str:
        return "test-token"

    def invalidate(self) -> None:
        pass


def _drive(device: str, fake, cache=None):
    from backend.app.cloud.drive import DriveStorage

    client = httpx.Client(transport=httpx.MockTransport(fake))
    return DriveStorage(_Tokens(), client, device, cache=cache,
                        sleep=lambda _s: None)


def test_el_mismo_contrato_funciona_sobre_drive():
    from fake_drive import FakeDrive

    fake = FakeDrive()
    uno, dos = _drive("d1", fake), _drive("d2", fake)
    uno.save_silence("k", clean_record(_rec(at=T0)))
    dos.save_silence("k", clean_record(_rec(at=T0 + 9, tail_s=8.8)))

    assert _drive("d3", fake).load_silence()["k"]["tail_s"] == 8.8
    names = {f["name"] for f in fake.files.values()}
    assert {f"silence-d1-{MES_0}.json", f"silence-d2-{MES_0}.json"} <= names


def test_drive_save_silence_many_escribe_un_archivo_por_mes():
    from fake_drive import FakeDrive

    fake = FakeDrive()
    records = {f"k{i}": clean_record(_rec(at=T0)) for i in range(3)}

    assert _drive("d1", fake).save_silence_many(records) == 3
    names = [f["name"] for f in fake.files.values()
             if f["name"].startswith("silence-")]
    assert names == [f"silence-d1-{MES_0}.json"]
    assert _drive("d2", fake).load_silence() == records


# --------------------------------------------------------------- WAV sintetico
def _tone(seconds: float, amp: int = 12000) -> list[int]:
    n = int(seconds * RATE)
    return [int(amp * math.sin(2 * math.pi * 440 * i / RATE)) for i in range(n)]


def _wav(path: Path, frames: list[int]) -> bytes:
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(struct.pack("<%dh" % len(frames), *frames))
    return path.read_bytes()


def _bordes(path: Path) -> bytes:
    """1 s de silencio + 3 s de tono + 3 s de silencio."""
    return _wav(path, [0] * RATE + _tone(3) + [0] * (3 * RATE))


@requiere_ffmpeg
def test_integracion_wav_con_silencio_en_ambos_bordes(tmp_path):
    path = tmp_path / "edge.wav"
    _bordes(path)
    out = detect_silence(path)
    assert out["lead_s"] == pytest.approx(1.0, abs=0.15)
    assert out["tail_s"] == pytest.approx(3.0, abs=0.15)


@requiere_ffmpeg
def test_integracion_cola_de_agudos_suaves_no_es_silencio(tmp_path):
    """Un final que se apaga en agudos (platillos, reverb) a -32 dBFS
    suena: el remuestreo no puede filtrarlo y recortarlo antes de tiempo.
    A 8 kHz este segundo de 10 kHz desaparecia y la cola media 3 s."""
    path = tmp_path / "agudos.wav"
    agudos = [int(820 * math.sin(2 * math.pi * 10000 * i / RATE))
              for i in range(RATE)]
    _wav(path, _tone(2) + agudos + [0] * (2 * RATE))
    out = detect_silence(path)
    assert out["tail_s"] == pytest.approx(2.0, abs=0.15)


@requiere_ffmpeg
def test_integracion_silencio_en_el_medio_intacto(tmp_path):
    path = tmp_path / "middle.wav"
    _wav(path, _tone(1) + [0] * (2 * RATE) + _tone(1))
    assert detect_silence(path) == {"lead_s": 0.0, "tail_s": 0.0}


@requiere_ffmpeg
def test_integracion_fundido_sobre_el_umbral_intacto(tmp_path):
    # Tono bajito (~-30 dBFS) de punta a punta: nunca baja de -45 dB.
    path = tmp_path / "quiet.wav"
    _wav(path, _tone(3, amp=1000))
    assert detect_silence(path) == {"lead_s": 0.0, "tail_s": 0.0}


@requiere_ffmpeg
def test_integracion_mp3_con_silencio_en_ambos_bordes(tmp_path):
    wav_path = tmp_path / "edge.wav"
    _bordes(wav_path)
    mp3_path = tmp_path / "edge.mp3"
    proc = subprocess.run(
        [shutil.which("ffmpeg"), "-hide_banner", "-y", "-v", "error",
         "-i", str(wav_path), str(mp3_path)],
        capture_output=True, timeout=30)
    if proc.returncode != 0 or not mp3_path.exists():
        pytest.skip("este ffmpeg no puede producir un mp3")

    out = detect_silence(mp3_path)
    assert out["lead_s"] == pytest.approx(1.0, abs=0.2)
    assert out["tail_s"] == pytest.approx(3.0, abs=0.2)


def test_detect_silence_sobre_basura_devuelve_none(tmp_path):
    junk = tmp_path / "junk.mp3"
    junk.write_bytes(b"x" * 64)
    assert detect_silence(junk) is None
    assert detect_silence(tmp_path / "no-esta.mp3") is None


# ------------------------------------------------------------------- relleno
@requiere_ffmpeg
def test_el_relleno_local_analiza_una_sola_vez(tmp_path):
    root = tmp_path / "lib"
    path = root / "A" / "tema.wav"
    _bordes(path)
    storage = LocalStorage(root, device_id="d1")

    assert backfill_local(storage) == 1
    rec = storage.load_silence()["A/tema.wav"]
    assert rec["bytes"] == path.stat().st_size
    assert rec["lead_s"] == pytest.approx(1.0, abs=0.15)
    assert rec["tail_s"] == pytest.approx(3.0, abs=0.15)

    # Ya hay registro valido para este tamano: no se reanaliza.
    assert backfill_local(storage) == 0


@requiere_ffmpeg
def test_el_relleno_respeta_un_registro_ya_valido(tmp_path):
    root = tmp_path / "lib"
    path = root / "A" / "tema.wav"
    data = _bordes(path)
    storage = LocalStorage(root, device_id="d1")
    storage.save_silence("A/tema.wav", clean_record(
        _rec(lead_s=0.0, tail_s=0.0, bytes=len(data))))

    assert backfill_local(storage) == 0
    assert storage.load_silence()["A/tema.wav"]["tail_s"] == 0.0


def test_el_relleno_en_la_nube_no_toca_la_red(tmp_path):
    from backend.app.cloud.cache import AudioCache
    from fake_drive import FakeDrive

    fake = FakeDrive()
    storage = _drive("dev", fake, cache=AudioCache(tmp_path / "cache", 1 << 20))
    src = tmp_path / "src.mp3"
    src.write_bytes(b"x" * 1024)
    storage.put_file("A/x.mp3", src)
    storage.stat("A/x.mp3")  # indice tibio, como despues de un play

    fake.reset_calls()
    assert backfill_local(storage) == 0
    assert start_local_backfill(storage) is None
    assert fake.calls == [], "el relleno jamas baja archivos para analizarlos"


def test_el_relleno_guarda_por_tandas_y_no_de_a_uno(tmp_path, monkeypatch):
    """120 canciones a tandas de 50: 3 escrituras, no 120.

    Cada escritura a un `silence-*.json` invalida la firma de la biblioteca
    y la siguiente `/api/library` vuelve a recorrer la carpeta entera; el
    guardado de a uno convertiria el relleno en cientos de recorridos.
    """
    root = tmp_path / "lib"
    (root / "A").mkdir(parents=True)
    for i in range(120):
        (root / "A" / f"f{i:03}.mp3").write_bytes(b"x" * 8)
    storage = LocalStorage(root, device_id="d1")
    escrituras = _contar_escrituras(monkeypatch)
    individuales: list[str] = []
    real_save = LocalStorage.save_silence

    def contado_save(self, key, record):
        individuales.append(key)
        return real_save(self, key, record)

    monkeypatch.setattr(LocalStorage, "save_silence", contado_save)
    detectar = lambda path: {"lead_s": 0.5, "tail_s": 1.0}  # noqa: E731

    assert silence.BACKFILL_BATCH_SIZE == 50
    assert backfill_local(storage, detect=detectar) == 120
    assert len(escrituras) == 3  # ceil(120 / 50), una por tanda
    assert individuales == [], "el relleno no guarda de a una cancion"

    vista = storage.load_silence()
    assert len(vista) == 120
    assert vista["A/f000.mp3"]["lead_s"] == 0.5
    assert vista["A/f119.mp3"]["tail_s"] == 1.0

    # Segunda pasada: todo ya tiene registro valido para su tamano.
    escrituras.clear()
    assert backfill_local(storage, detect=detectar) == 0
    assert escrituras == []


class _StorageContandoListas:
    """Un storage local minimo que solo cuenta cuantos listados pidio."""

    def __init__(self, root):
        self.root = root
        self.listadas = 0

    def list(self):
        self.listadas += 1
        return []

    def load_silence(self):
        return {}


def test_el_relleno_espera_antes_de_listar_la_biblioteca(tmp_path, monkeypatch):
    """Antes de la espera el hilo del relleno no toca el storage: listar en
    local es recorrer la carpeta, y al arrancar ese recorrido ya lo hicieron
    la instantanea y la firma."""
    monkeypatch.setattr(silence, "BACKFILL_DELAY_S", 0.8)
    storage = _StorageContandoListas(tmp_path)

    hilo = start_local_backfill(storage)
    assert hilo is not None
    time.sleep(0.25)
    assert storage.listadas == 0
    hilo.join(10)
    assert not hilo.is_alive()
    assert storage.listadas == 1


def test_el_relleno_con_delay_cero_lista_enseguida(tmp_path, monkeypatch):
    monkeypatch.setattr(silence, "BACKFILL_DELAY_S", 0)
    storage = _StorageContandoListas(tmp_path)

    hilo = start_local_backfill(storage)
    assert hilo is not None
    hilo.join(10)
    assert not hilo.is_alive()
    assert storage.listadas == 1


def test_analizar_clave_no_cacheada_no_baja_nada(tmp_path):
    from backend.app.cloud.cache import AudioCache
    from fake_drive import FakeDrive

    fake = FakeDrive()
    up = _drive("dev", fake)
    src = tmp_path / "src.mp3"
    src.write_bytes(b"x" * 1024)
    up.put_file("A/x.mp3", src)
    storage = _drive("dev", fake,
                     cache=AudioCache(tmp_path / "cache", 1 << 20))
    storage.stat("A/x.mp3")  # indice tibio; la cache sigue vacia

    fake.reset_calls()
    assert analyse_key(storage, "A/x.mp3") is False
    assert fake.calls == [], "sin cache no hay analisis (y nada se baja)"


@requiere_ffmpeg
def test_el_prefetch_dispara_el_analisis(tmp_path):
    from backend.app.cloud.cache import AudioCache
    from fake_drive import FakeDrive

    fake = FakeDrive()
    data = _bordes(tmp_path / "src.wav")
    src = tmp_path / "src.mp3"
    src.write_bytes(data)
    _drive("dev", fake).put_file("A/tema.mp3", src)
    storage = _drive("dev", fake,
                     cache=AudioCache(tmp_path / "cache", 1 << 20))
    storage.stat("A/tema.mp3")

    assert storage.prefetch("A/tema.mp3") is True
    limite = time.monotonic() + 30
    while silence.analysis_pending():
        assert time.monotonic() < limite, "el analisis no termino"
        time.sleep(0.02)

    storage._silence_cache = None  # releer el libro ya guardado
    rec = storage.load_silence()["A/tema.mp3"]
    assert rec["bytes"] == len(data)
    assert rec["lead_s"] == pytest.approx(1.0, abs=0.2)
    assert rec["tail_s"] == pytest.approx(3.0, abs=0.2)


def test_sonar_desde_la_cache_encola_el_analisis_una_vez(tmp_path,
                                                        monkeypatch):
    """Un archivo que ya estaba en la cache (bajado antes de esta version)
    suena sin descarga ni prefetch: el primer rango lo encola, los
    siguientes (cada seek) no."""
    from backend.app.cloud.cache import AudioCache
    from fake_drive import FakeDrive

    fake = FakeDrive()
    src = tmp_path / "src.m4a"
    src.write_bytes(b"x" * 4096)
    _drive("dev", fake).put_file("A/tema.m4a", src)
    storage = _drive("dev", fake,
                     cache=AudioCache(tmp_path / "cache", 1 << 20))
    entry = storage._entry("A/tema.m4a")
    copia = tmp_path / "copia.m4a"
    copia.write_bytes(b"x" * 4096)
    storage.cache.put(entry.remote_id, entry.revision, copia, ".m4a")

    encoladas: list[str] = []
    monkeypatch.setattr(storage, "_schedule_silence", encoladas.append)
    for start in (0, 1024, 2048):
        b"".join(storage.open_range("A/tema.m4a", start, start + 99))
    assert encoladas == ["A/tema.m4a"]


def test_la_cola_deduplica_la_misma_clave(tmp_path, monkeypatch):
    soltar = threading.Event()
    llamadas: list[str] = []

    def bloqueante(storage, key):
        llamadas.append(key)
        assert soltar.wait(10)

    monkeypatch.setattr(silence, "analyse_key", bloqueante)
    storage = _local(tmp_path)
    try:
        assert schedule_analysis(storage, "A/x.mp3") is True
        # Puede que el hilo tome el primero enseguida o no: encolado o en
        # analisis, el segundo pedido es duplicado.
        assert schedule_analysis(storage, "A/x.mp3") is False
    finally:
        soltar.set()
    limite = time.monotonic() + 10
    while silence.analysis_pending():
        assert time.monotonic() < limite
        time.sleep(0.01)
    assert llamadas == ["A/x.mp3"]
