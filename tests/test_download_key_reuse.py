"""Claves de publicacion ya ocupadas por la misma pista (hallazgos 1, 5 y 9).

Todo OFFLINE: la bajada es un doble y Drive es `FakeDrive`. El entorno se
parametriza local/Drive porque la eleccion de clave debe comportarse igual
en los dos adapters, con registro util y sin el.
"""
from __future__ import annotations

import asyncio
import hashlib

import httpx
import pytest

from backend.app import fileinfo
from backend.app.models import Track

BASE = "Artista/Artista - Tema.ogg"
T0 = 1_760_000_000


def _sufijo_antiguo(texto: str) -> str:
    return hashlib.sha1(texto.encode("utf-8")).hexdigest()[:6]


def _sufijo_nuevo(identidad: tuple) -> str:
    return hashlib.sha1(
        "/".join(identidad).encode("utf-8")).hexdigest()[:6]


def _con_sufijo(sufijo: str) -> str:
    return f"Artista/Artista - Tema [{sufijo}].ogg"


def _registro(storage, key: str, size: int, *, src_id=None, src_file=None,
              file: str = "jamendo") -> None:
    rec = {"verdict": "unknown", "at": T0, "bytes": size,
           "meta": file, "file": file}
    if src_id is not None:
        rec["src_id"] = src_id
    if src_file is not None:
        rec["src_file"] = src_file
    storage.save_fileinfo(key, fileinfo.clean_record(rec))


class _Tokens:
    def access_token(self) -> str:
        return "test-token"

    def invalidate(self) -> None:
        pass


class _Entorno:
    """Local o Drive falso con siembra/lectura de claves de audio."""

    def __init__(self, dl, storage, tmp_path, lib=None):
        self.dl = dl
        self.storage = storage
        self.tmp_path = tmp_path
        self.lib = lib
        self._semillas = 0

    def sembrar(self, key: str, data: bytes) -> None:
        if self.lib is not None:
            destino = self.lib / key
            destino.parent.mkdir(parents=True, exist_ok=True)
            destino.write_bytes(data)
            return
        self._semillas += 1
        src = self.tmp_path / f"semilla-{self._semillas}.ogg"
        src.write_bytes(data)
        self.storage.put_file(key, src)

    def leer(self, key: str) -> bytes | None:
        if self.lib is not None:
            destino = self.lib / key
            return destino.read_bytes() if destino.exists() else None
        try:
            return b"".join(self.storage.open_range(key))
        except Exception:
            return None

    def claves_audio(self) -> list[str]:
        if self.lib is not None:
            carpeta = self.lib / "Artista"
            if not carpeta.exists():
                return []
            return sorted(f"Artista/{p.name}" for p in carpeta.iterdir()
                          if p.is_file())
        return sorted(f.key for f in self.storage.list()
                      if f.key.endswith(".ogg"))


def _preparar(kind, tmp_path, monkeypatch, storage_temporal, contenidos):
    from backend.app import downloader as dl

    temp = tmp_path / "temp"
    temp.mkdir()
    monkeypatch.setattr(dl, "TEMP_DIR", temp)

    async def falso(url, dest, cancel=None, on_progress=None):
        dest.write_bytes(contenidos[url])
        return dest

    monkeypatch.setattr(dl, "_download_to", falso)
    if kind == "local":
        lib = tmp_path / "lib"
        return _Entorno(dl, storage_temporal(lib), tmp_path, lib=lib)
    from backend.app import storage as storage_mod
    from backend.app.cloud.drive import DriveStorage
    from fake_drive import FakeDrive

    client = httpx.Client(transport=httpx.MockTransport(FakeDrive()))
    storage = DriveStorage(_Tokens(), client, "devA",
                           journal_dir=tmp_path / "data-drive",
                           sleep=lambda _s: None)
    monkeypatch.setattr(storage_mod, "_storage", storage)
    return _Entorno(dl, storage, tmp_path)


def _pista(source_id, url, *, source="jamendo", extra=None):
    return Track(source=source, source_id=source_id, title="Tema",
                 artist="Artista", audio_url=url, extra=extra or {})


# ---------------------------------------------------------------- hallazgo 1
@pytest.mark.parametrize("kind", ["local", "drive"])
def test_sufijo_antiguo_sin_registro_no_duplica_al_rebajar(
        kind, tmp_path, monkeypatch, storage_temporal):
    """La pista ya estaba en «Tema [antiguo].ogg» (sin identidad guardada).

    La base la ocupa otra pista mas grande con un registro viejo sin
    identidad: al rebajar, el tamano manda y encuentra su copia antigua en
    vez de crear la copia con el sufijo nuevo.
    """
    nuevo = b"OggS" + b"n" * 60
    env = _preparar(kind, tmp_path, monkeypatch, storage_temporal,
                    {"https://example.org/x.ogg": nuevo})
    vieja = _con_sufijo(_sufijo_antiguo("jamendo/x"))
    env.sembrar(BASE, b"v" * 124)
    env.sembrar(vieja, b"v" * len(nuevo))
    _registro(env.storage, BASE, 124)  # registro viejo, sin identidad

    res = asyncio.run(env.dl.download_track(
        _pista("x", "https://example.org/x.ogg"), "original"))

    assert res["key"] == vieja
    assert env.leer(vieja) == nuevo
    assert env.leer(BASE) == b"v" * 124
    assert env.claves_audio() == sorted([BASE, vieja])


@pytest.mark.parametrize("kind", ["local", "drive"])
def test_sufijo_antiguo_de_url_sin_source_id_no_duplica(
        kind, tmp_path, monkeypatch, storage_temporal):
    """Sin `source_id`, el sufijo antiguo salia de la URL entera."""
    nuevo = b"OggS" + b"n" * 60
    url = "https://example.org/tema-x.ogg"
    env = _preparar(kind, tmp_path, monkeypatch, storage_temporal,
                    {url: nuevo})
    vieja = _con_sufijo(_sufijo_antiguo(f"jamendo/{url}"))
    env.sembrar(BASE, b"v" * 124)
    env.sembrar(vieja, b"v" * len(nuevo))

    res = asyncio.run(env.dl.download_track(
        _pista("", url), "original"))

    assert res["key"] == vieja
    assert env.leer(vieja) == nuevo
    assert env.leer(BASE) == b"v" * 124
    assert env.claves_audio() == sorted([BASE, vieja])


@pytest.mark.parametrize("kind", ["local", "drive"])
def test_sufijo_antiguo_con_identidad_manda_sobre_el_tamano(
        kind, tmp_path, monkeypatch, storage_temporal):
    """Con registro de la misma identidad en la clave antigua, se reutiliza
    aunque el archivo nuevo pese distinto (las etiquetas cambian el tamano).
    """
    nuevo = b"OggS" + b"n" * 60
    env = _preparar(kind, tmp_path, monkeypatch, storage_temporal,
                    {"https://example.org/x.ogg": nuevo})
    vieja = _con_sufijo(_sufijo_antiguo("jamendo/x"))
    env.sembrar(BASE, b"v" * 124)
    env.sembrar(vieja, b"v" * 100)
    _registro(env.storage, vieja, 100, src_id="x", src_file="x.ogg")

    res = asyncio.run(env.dl.download_track(
        _pista("x", "https://example.org/x.ogg"), "original"))

    assert res["key"] == vieja
    assert env.leer(vieja) == nuevo
    assert env.leer(BASE) == b"v" * 124
    assert env.claves_audio() == sorted([BASE, vieja])


def test_sufijo_antiguo_de_otro_tamano_sin_registro_no_se_pisa(
        tmp_path, monkeypatch, storage_temporal):
    """Sin identidad y con otro tamano, la clave antigua no es prueba de que
    sea la misma pista: no se pisa y la descarga entra con el sufijo nuevo.
    """
    nuevo = b"OggS" + b"n" * 60
    env = _preparar("local", tmp_path, monkeypatch, storage_temporal,
                    {"https://example.org/x.ogg": nuevo})
    vieja = _con_sufijo(_sufijo_antiguo("jamendo/x"))
    env.sembrar(BASE, b"v" * 124)
    env.sembrar(vieja, b"v" * 100)

    res = asyncio.run(env.dl.download_track(
        _pista("x", "https://example.org/x.ogg"), "original"))

    assert res["key"] == _con_sufijo(
        _sufijo_nuevo(("jamendo", "x", "x.ogg")))
    assert env.leer(vieja) == b"v" * 100
    assert env.leer(BASE) == b"v" * 124
    assert env.claves_audio() == sorted([BASE, vieja, res["key"]])
