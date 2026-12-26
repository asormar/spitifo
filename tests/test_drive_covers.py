"""Portadas en disco (`cloud/covers.py`): la segunda vez no salen a la red."""
from __future__ import annotations

import os
import time

import httpx
import pytest

from backend.app.cloud import covers as covers_mod
from backend.app.cloud.cache import AudioCache
from backend.app.cloud.covers import CoverCache
from backend.app.cloud.drive import DriveStorage
from fake_drive import FakeDrive

CLAVE = "Artista/Tema.jpg"
CONTENIDO = bytes(range(256)) * 8


class Tokens:
    def access_token(self) -> str:
        return "t"

    def invalidate(self) -> None:
        pass


class Red:
    """El Drive falso con un cable que se puede desenchufar."""

    def __init__(self) -> None:
        self.fake = FakeDrive()
        self.caida = False
        self.intentos = 0

    def __call__(self, request):
        if self.caida:
            self.intentos += 1
            raise httpx.ConnectError("sin red", request=request)
        return self.fake(request)


def _storage(red, cache=None, **kw) -> DriveStorage:
    client = httpx.Client(transport=httpx.MockTransport(red))
    return DriveStorage(Tokens(), client, kw.pop("device", "dev"),
                        cache=cache, sleep=lambda _s: None, **kw)


def _cache(tmp_path) -> AudioCache:
    return AudioCache(tmp_path / "cache", budget_bytes=1 << 30)


def _subir(storage, tmp_path, key=CLAVE, data=CONTENIDO) -> None:
    src = tmp_path / f"src-{os.urandom(4).hex()}"
    src.write_bytes(data)
    storage.put_file(key, src)


def _medias(red) -> int:
    return sum(n for k, n in red.fake.counters.items()
               if k.startswith("GET /drive/v3/files/"))


def _leer(storage, key=CLAVE, start=0, end=None) -> bytes:
    return b"".join(storage.open_range(key, start, end))


def _guardadas(storage) -> list:
    root = storage.covers.root
    return sorted(root.iterdir()) if root.is_dir() else []


def _preparar(tmp_path, data=CONTENIDO, **kw):
    """Una portada ya subida y un storage con la cache de portadas vacia."""
    red = Red()
    _subir(_storage(red), tmp_path, data=data)
    storage = _storage(red, _cache(tmp_path), **kw)
    storage.stat(CLAVE)
    red.fake.reset_calls()
    return red, storage


def test_la_segunda_vez_no_sale_a_la_red_ni_tras_reiniciar(tmp_path):
    red, storage = _preparar(tmp_path)

    assert _leer(storage) == CONTENIDO
    assert _leer(storage) == CONTENIDO
    assert _medias(red) == 1

    otra_vez = _storage(red, _cache(tmp_path))
    otra_vez.stat(CLAVE)  # el indice si se vuelve a leer
    red.fake.reset_calls()
    assert _leer(otra_vez) == CONTENIDO
    assert _medias(red) == 0
    assert _leer(otra_vez, start=10, end=19) == CONTENIDO[10:20]


def test_las_portadas_no_entran_en_el_presupuesto_del_audio(tmp_path):
    red, storage = _preparar(tmp_path)

    _leer(storage)

    assert storage.cache.size() == 0
    assert storage.covers.root.parent == storage.cache.root
    assert len(_guardadas(_storage(red, _cache(tmp_path)))) == 1, \
        "abrir la cache de audio no barre las portadas"


@pytest.mark.parametrize("nueva", [CONTENIDO[::-1], b"otra" * 10])
def test_portada_reemplazada_en_otro_dispositivo_se_ve_la_nueva(tmp_path,
                                                                nueva):
    ahora = [1000.0]
    red, storage = _preparar(tmp_path, clock=lambda: ahora[0])
    assert _leer(storage) == CONTENIDO

    ahora[0] += 3600
    _subir(_storage(red, device="otro", clock=lambda: ahora[0]), tmp_path,
           data=nueva)
    ahora[0] += 3600
    storage.list()

    assert _leer(storage) == nueva


def test_portada_borrada_no_se_sirve_de_la_cache(tmp_path):
    red, storage = _preparar(tmp_path)
    _leer(storage)

    storage.delete_files([CLAVE])

    with pytest.raises(FileNotFoundError):
        storage.open_range(CLAVE)


def test_archivo_cortado_se_vuelve_a_bajar(tmp_path):
    red, storage = _preparar(tmp_path)
    _leer(storage)
    [archivo] = _guardadas(storage)
    archivo.write_bytes(CONTENIDO[:100])
    red.fake.reset_calls()

    assert _leer(storage) == CONTENIDO
    assert _medias(red) == 1
    assert archivo.read_bytes() == CONTENIDO


def test_disco_lleno_sirve_igual_y_no_deja_temporales(tmp_path, monkeypatch):
    red, storage = _preparar(tmp_path)

    def lleno(*_a):
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(covers_mod.os, "replace", lleno)

    assert _leer(storage) == CONTENIDO
    assert _leer(storage) == CONTENIDO
    assert _medias(red) == 2
    assert _guardadas(storage) == []


def test_carpeta_donde_no_se_puede_escribir_baja_de_la_nube(tmp_path):
    red, storage = _preparar(tmp_path)
    storage.covers.root.write_text("no soy una carpeta")

    assert _leer(storage) == CONTENIDO
    assert _leer(storage) == CONTENIDO
    assert _medias(red) == 2


def test_temporal_de_una_app_matada_no_se_sirve_y_se_barre(tmp_path):
    red, storage = _preparar(tmp_path)
    storage.covers.root.mkdir(parents=True)
    viejo = storage.covers.root / "abandonado.part"
    viejo.write_bytes(b"a medias")
    hace_mucho = time.time() - 2 * 3600
    os.utime(viejo, (hace_mucho, hace_mucho))

    assert _leer(storage) == CONTENIDO
    assert not viejo.exists()


def test_una_bajada_incompleta_no_se_guarda(tmp_path, monkeypatch):
    red, storage = _preparar(tmp_path)
    monkeypatch.setattr(storage, "_open_stream",
                        lambda *_a: iter((CONTENIDO[:50],)))

    assert _leer(storage) == CONTENIDO[:50]
    assert _guardadas(storage) == []


def test_sin_red_salen_las_guardadas_y_las_otras_fallan_al_primer_intento(
        tmp_path):
    red = Red()
    subidor = _storage(red)
    _subir(subidor, tmp_path)
    _subir(subidor, tmp_path, key="Artista/Otra.jpg")
    storage = _storage(red, _cache(tmp_path))
    _leer(storage)
    red.caida = True

    assert _leer(storage) == CONTENIDO
    assert red.intentos == 0
    with pytest.raises(httpx.ConnectError):
        storage.open_range("Artista/Otra.jpg")
    assert red.intentos == 1


def test_una_imagen_enorme_no_se_guarda(tmp_path):
    red, storage = _preparar(tmp_path,
                             data=b"x" * (covers_mod.MAX_COVER_BYTES + 1))

    _leer(storage)

    assert _guardadas(storage) == []


def test_el_tope_borra_las_menos_usadas(tmp_path):
    cache = CoverCache(tmp_path / "covers", budget_bytes=1000)
    for i in range(10):
        cache.put(f"id{i}", "1", b"x" * 100)
        # Orden explicito: en 1 ms caben varias escrituras.
        marca = time.time() - 1000 + i
        os.utime(cache._file(f"id{i}", "1"), (marca, marca))

    # Leerla la pone al final de la cola de borrado.
    os.utime(cache._file("id0", "1"), (1.0, 1.0))
    assert cache.get("id0", "1", 100)
    cache.put("nueva", "1", b"x" * 100)

    total = sum(p.stat().st_size for p in (tmp_path / "covers").iterdir())
    assert total <= 900
    assert cache.get("id0", "1", 100)
    assert cache.get("nueva", "1", 100)
    assert cache.get("id1", "1", 100) is None


def test_guardar_no_espera_a_que_otro_hilo_termine_de_recortar(tmp_path):
    cache = CoverCache(tmp_path / "covers")
    with cache._lock:
        cache.put("id", "1", b"xx")
        assert cache.get("id", "1", 2) == b"xx"
