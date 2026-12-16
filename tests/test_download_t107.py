"""Restos de la revision de feat/0.13-followups (T107, hallazgos 3 y 6: yt-dlp).

Todo OFFLINE: yt-dlp es el doble de `test_downloads_pipeline` y Drive es
`FakeDrive`.
"""
from __future__ import annotations

import asyncio
import threading

import pytest

from backend.app import fileinfo
from test_download_key_reuse import _preparar
from test_downloads_pipeline import _numb, ytdlp  # noqa: F401 (fixture)

CARPETA, NOMBRE = "Linkin Park", "Linkin Park - Numb"


# ---------------------------------------------------------------- hallazgo 3
def test_cancelar_al_elegir_la_clave_borra_la_carpeta_de_trabajo(
        ytdlp, monkeypatch):
    from backend.app import downloader as dl
    from backend.app import ytdlp_source as ys

    cancel = threading.Event()

    async def cancelada(*args, **kwargs):
        cancel.set()
        dl._raise_if_cancelled(cancel)

    monkeypatch.setattr(dl, "_elegir_clave_publicacion", cancelada)
    job = ys.new_job("Numb")
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(ys.YtDlpSource().download(
            _numb(), "original", job_id=job, cancel=cancel))

    assert list(dl.TEMP_DIR.glob("partial-*")) == []
    assert ys.get_job(job)["status"] == "cancelled"


# ---------------------------------------------------------------- hallazgo 6
def _registro_yt(storage, key: str, size: int, src_file: str) -> None:
    storage.save_fileinfo(key, fileinfo.clean_record({
        "verdict": "unknown", "at": 1_760_000_000, "bytes": size,
        "meta": "youtube", "file": "youtube",
        "src_id": "abc", "src_file": src_file}))


def _elegir(env, src_file: str, tamano: int = 64) -> str:
    identidad = fileinfo.ytdlp_identity(
        _numb(), video_id="abc", src_file=src_file)

    async def correr():
        key, _ = await env.dl._elegir_clave_publicacion(
            env.storage, CARPETA, NOMBRE, ".ogg", identidad, tamano,
            sin_registro="pisar",
            identidad_antigua=f"youtube/abc/{src_file}")
        env.dl._liberar_publicando(key, identidad)
        return key

    return asyncio.run(correr())


@pytest.mark.parametrize("kind", ["local", "drive"])
def test_el_mismo_video_con_otro_nombre_saneado_no_se_duplica(
        kind, tmp_path, monkeypatch, storage_temporal):
    env = _preparar(kind, tmp_path, monkeypatch, storage_temporal, {})
    base = f"{CARPETA}/{NOMBRE}.ogg"
    env.sembrar(base, b"v" * 100)
    _registro_yt(env.storage, base, 100, "Linkin Park - Numb?.ogg")

    assert _elegir(env, "Linkin Park - Numb_.ogg") == base


@pytest.mark.parametrize("kind", ["local", "drive"])
def test_la_copia_con_sufijo_de_antes_se_reutiliza(
        kind, tmp_path, monkeypatch, storage_temporal):
    """El sufijo salia del nombre entero: con y sin registro se encuentra."""
    env = _preparar(kind, tmp_path, monkeypatch, storage_temporal, {})
    viejo = env.dl._digest_identidad(("youtube", "abc", "x.ogg"))[:6]
    base = f"{CARPETA}/{NOMBRE}.ogg"
    sufijada = f"{CARPETA}/{NOMBRE} [{viejo}].ogg"
    env.sembrar(base, b"o" * 90)
    env.sembrar(sufijada, b"v" * 100)
    env.storage.save_fileinfo(base, fileinfo.clean_record({
        "verdict": "unknown", "at": 1_760_000_000, "bytes": 90,
        "meta": "archive", "file": "archive"}))

    assert _elegir(env, "x.ogg", tamano=100) == sufijada  # sin registro
    _registro_yt(env.storage, sufijada, 100, "x.ogg")
    assert _elegir(env, "x.ogg") == sufijada  # con registro, otro tamano


def test_el_registro_sigue_guardando_el_nombre_entero():
    """Las versiones publicadas comparan el nombre: no cambia el formato."""
    rec = fileinfo.record_for_ytdlp(
        _numb(), 1, 1_760_000_000, query="numb", video_title="Numb",
        vacuous=False, video_id="abc", src_file="Numb.m4a")
    assert rec["src_file"] == "Numb.m4a"
    assert fileinfo.record_identity(rec) == ("youtube", "abc", ".m4a")
