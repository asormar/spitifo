"""Restos del cambio de cuenta durante una descarga (X17, X26).

Todo OFFLINE (un `FakeDrive` por cuenta, yt-dlp doble) y las carreras las
ordenan eventos.
"""
from __future__ import annotations

import asyncio
import threading

import pytest

from backend.app import downloader, downloads
from backend.app import ytdlp_source as ys
from backend.app.cloud import drive
from backend.app.cloud.tokens import AccountChanged, new_account_epoch
from backend.app.models import Track
from backend.app.storage import get_storage, set_storage
from test_downloads_pipeline import _encolar_pistas, ytdlp  # noqa: F401
from test_journal_accounts import (Token, _storage, api,  # noqa: F401
                                   cuentas)
from test_journal_switching import (_descargar_en_la_cola, _nombres,
                                    _una_vez, enlaces)  # noqa: F401

_AUDIO_COLA = "A - suelta0.m4a"
_AUDIO_DIRECTA = "Prueba - Tono.ogg"


@pytest.fixture(autouse=True)
def cola(monkeypatch):
    downloads.reset_for_tests()
    monkeypatch.setattr(downloads, "NETWORK_CHECK_S", 0.01)
    yield
    downloads.reset_for_tests()


def _contar_reencolados(monkeypatch) -> list[str]:
    vistos: list[str] = []
    real = downloads.retry

    def retry(item_id):
        vistos.append(item_id)
        return real(item_id)

    monkeypatch.setattr(downloads, "retry", retry)
    return vistos


class _SignInParado:
    """Un sign-in de `b` detenido en la subida previa del indice, con el
    adapter de `a` aun activo."""

    def __init__(self, api, monkeypatch, viejo) -> None:
        c, conectar = api
        self.en_flush, self.seguir = threading.Event(), threading.Event()
        self.hilo = threading.Thread(target=conectar, args=(c, "b"),
                                     daemon=True)
        _una_vez(monkeypatch, viejo, "flush_all",
                 antes=lambda: (self.en_flush.set(), self.seguir.wait(10)))

    def empezar(self) -> None:
        self.hilo.start()
        assert self.en_flush.wait(10)

    def terminar(self) -> None:
        self.seguir.set()
        self.hilo.join(10)
        assert not self.hilo.is_alive()


def _cuenta_a(api):
    c, conectar = api
    conectar(c, "a")
    viejo = get_storage()
    viejo.list()
    return viejo


# ------------------------------- X17c: la subida previa no gasta los reintentos
@pytest.mark.parametrize("momento, reintentos",
                         [("ya-en-curso", 1), ("pedida-durante", 0)])
def test_x17c_la_cola_espera_a_que_termine_el_cambio_de_cuenta(
        ytdlp, api, cuentas, monkeypatch, enlaces, momento, reintentos):
    viejo = _cuenta_a(api)
    sign_in = _SignInParado(api, monkeypatch, viejo)
    reencolados = _contar_reencolados(monkeypatch)
    real = downloads._update

    def update(item_id, **campos):
        out = real(item_id, **campos)
        # La subida previa termina cuando la cola se pone a esperar o cuando
        # ya gasto todos los reintentos contra la cuenta que se deja.
        if campos.get("phase") == "waiting_account" or (
                campos.get("status") == "error"
                and len(reencolados) >= downloads.ACCOUNT_REQUEUES):
            sign_in.seguir.set()
        return out

    monkeypatch.setattr(downloads, "_update", update)
    if momento == "ya-en-curso":
        _una_vez(monkeypatch, viejo, "put_files", antes=sign_in.empezar)
        item = _descargar_en_la_cola()
    else:
        sign_in.empezar()
        item = _descargar_en_la_cola()
    sign_in.terminar()

    assert item["status"] == "done"
    assert len(reencolados) == reintentos
    assert _AUDIO_COLA in _nombres(cuentas, "b")
    assert _AUDIO_COLA not in _nombres(cuentas, "a")
    assert enlaces == [get_storage()]


def test_x17c_cancelar_mientras_espera_el_cambio_no_descarga(
        ytdlp, api, cuentas, monkeypatch):
    viejo = _cuenta_a(api)
    sign_in = _SignInParado(api, monkeypatch, viejo)
    real = downloads._update

    def update(item_id, **campos):
        out = real(item_id, **campos)
        if campos.get("phase") == "waiting_account":
            downloads.cancel(item_id)
            sign_in.seguir.set()
        elif campos.get("status") == "error":
            sign_in.seguir.set()
        return out

    monkeypatch.setattr(downloads, "_update", update)
    sign_in.empezar()
    item = _descargar_en_la_cola()
    sign_in.terminar()

    assert item["status"] == "cancelled"
    assert ys.get_job(item["id"])["status"] == "cancelled"
    assert _AUDIO_COLA not in _nombres(cuentas, "a") | _nombres(cuentas, "b")


def test_x17c_un_adapter_que_nadie_reemplaza_no_deja_la_cola_esperando(
        ytdlp, cuentas, tmp_path, monkeypatch):
    storage = _storage(cuentas, tmp_path, Token("a"))
    set_storage(storage)
    storage.list()
    new_account_epoch()
    monkeypatch.setattr(downloads, "ACCOUNT_SWITCH_WAIT_S", 0.05,
                        raising=False)
    reencolados = _contar_reencolados(monkeypatch)

    item = _descargar_en_la_cola()
    set_storage(None)

    assert item["status"] == "error"
    assert len(reencolados) == downloads.ACCOUNT_REQUEUES


# ------------------------------------------------ X17d: las descargas directas
@pytest.fixture
def directa(monkeypatch, tmp_path):
    """`download_track` sin red: la fuente "publica" 64 bytes."""
    async def bajar(url, dest, progress=None):
        dest.write_bytes(b"OggS" + b"\x00" * 60)
        return dest

    temp = tmp_path / "temp"
    temp.mkdir()
    monkeypatch.setattr(downloader, "_download_to", bajar)
    monkeypatch.setattr(downloader, "TEMP_DIR", temp)
    return temp


def _pista() -> Track:
    return Track(source="archive", source_id="x", title="Tono",
                 artist="Prueba", audio_url="https://example.org/tono.ogg")


@pytest.mark.parametrize("momento", [
    "antes-de-subir", "al-empezar-a-enviar", "durante-la-subida-previa"])
def test_x17d_la_directa_cortada_por_la_cuenta_se_repite_en_la_nueva(
        directa, api, cuentas, monkeypatch, momento):
    viejo = _cuenta_a(api)
    c, conectar = api
    sign_in = _SignInParado(api, monkeypatch, viejo)
    if momento == "antes-de-subir":
        sign_in.seguir.set()
        _una_vez(monkeypatch, viejo, "put_files",
                 antes=lambda: conectar(c, "b"))
    elif momento == "al-empezar-a-enviar":
        sign_in.seguir.set()
        _una_vez(monkeypatch, viejo, "_upload",
                 antes=lambda: conectar(c, "b"))
    else:
        _una_vez(monkeypatch, viejo, "put_files", antes=sign_in.empezar)
    real = getattr(downloads, "account_switching", None)
    if real is not None:
        def mirar() -> bool:
            en_cambio = real()
            if en_cambio:  # ya espera: la subida previa puede terminar
                sign_in.seguir.set()
            return en_cambio

        monkeypatch.setattr(downloads, "account_switching", mirar)

    r = c.post("/api/download", json={"source": "archive",
                                      "track": _pista().to_dict()})
    if momento == "durante-la-subida-previa":
        sign_in.terminar()

    assert r.status_code == 200, r.text
    assert _AUDIO_DIRECTA in _nombres(cuentas, "b")
    assert _AUDIO_DIRECTA not in _nombres(cuentas, "a")
    assert list(directa.iterdir()) == [], "sin temporales"


def test_x17a_la_directa_deja_de_enviar_en_el_bloque_siguiente(
        directa, cuentas, tmp_path, monkeypatch):
    monkeypatch.setattr(drive, "UPLOAD_BLOCK", 4)
    monkeypatch.setattr(downloads, "ACCOUNT_SWITCH_WAIT_S", 0.0,
                        raising=False)
    storage = _storage(cuentas, tmp_path, Token("a"))
    set_storage(storage)
    storage.list()
    # La cuenta se deja con la peticion ya preparada y aun sin mandar entera.
    _una_vez(monkeypatch, storage, "_upload_new", antes=new_account_epoch)

    with pytest.raises(AccountChanged):
        asyncio.run(downloader.download_track(_pista(), "original"))
    set_storage(None)

    assert _AUDIO_DIRECTA not in _nombres(cuentas, "a")


def test_x17d_la_directa_no_se_repite_sin_fin(
        directa, cuentas, tmp_path, monkeypatch):
    storage = _storage(cuentas, tmp_path, Token("a"))
    set_storage(storage)
    intentos: list[bool] = []

    def put_files(items, **kw):
        intentos.append(True)
        raise AccountChanged("cambio la cuenta")

    monkeypatch.setattr(storage, "put_files", put_files)

    with pytest.raises(AccountChanged):
        asyncio.run(downloader.download_track(_pista(), "original"))
    set_storage(None)

    assert len(intentos) == 1 + downloads.ACCOUNT_REQUEUES


def test_x17d_otro_fallo_de_la_directa_no_se_repite(
        directa, cuentas, tmp_path, monkeypatch):
    storage = _storage(cuentas, tmp_path, Token("a"))
    set_storage(storage)
    intentos: list[bool] = []

    def put_files(items, **kw):
        intentos.append(True)
        raise RuntimeError("sin red al subir")

    monkeypatch.setattr(storage, "put_files", put_files)

    with pytest.raises(RuntimeError, match="sin red"):
        asyncio.run(downloader.download_track(_pista(), "original"))
    set_storage(None)

    assert len(intentos) == 1


# ------------------------------------ X26: un intento viejo no toca el nuevo
@pytest.mark.parametrize("nuevo", ["en-curso", "fallido"])
def test_x26_el_intento_reemplazado_no_reencola(ytdlp, monkeypatch, nuevo):
    """El primer intento ya figura en error, se reintenta a mano mientras aun
    corre y despues lo corta un cambio de cuenta."""
    reencolados = _contar_reencolados(monkeypatch)
    intentos: list[int] = []

    async def correr() -> tuple[dict, int | None]:
        cortar, terminar = asyncio.Event(), asyncio.Event()
        corriendo = [asyncio.Event(), asyncio.Event()]

        async def download(self, track, fmt, *, job_id, **kw):
            intentos.append(len(intentos) + 1)
            n = intentos[-1]
            if n > 2:  # un reencolado de mas
                ys._finish(job_id, status="error", error="de mas")
                raise RuntimeError("de mas")
            if n == 1:
                ys._finish(job_id, status="error", error="fallo")
                kw["on_progress"]()
                corriendo[0].set()
                await cortar.wait()
                raise AccountChanged("cambio la cuenta")
            corriendo[1].set()
            if nuevo == "en-curso":
                await terminar.wait()
            raise RuntimeError("fallo el nuevo")

        monkeypatch.setattr(ys.YtDlpSource, "download", download)
        (item_id,) = _encolar_pistas([0])
        (viejo,) = downloads._BG_TASKS
        await corriendo[0].wait()
        # El item ya llevaba un reencolado de un cambio anterior.
        downloads._REQUEUED[item_id] = 1
        downloads.retry(item_id)  # el usuario pulsa «Reintentar»
        (otro,) = downloads._BG_TASKS - {viejo}
        await corriendo[1].wait()
        if nuevo == "fallido":
            await otro
        cortar.set()
        await viejo
        contador = downloads._REQUEUED.get(item_id)
        terminar.set()
        while pendientes := {
                t for t in downloads._BG_TASKS
                if t is not downloads._COMPACTOR and not t.done()}:
            await asyncio.gather(*pendientes)
        return downloads.get_item(item_id), contador

    item, contador = asyncio.run(correr())

    assert len(reencolados) == 1, "solo el del usuario"
    assert intentos == [1, 2]
    assert contador == 1, "el contador es del intento nuevo"
    assert item["status"] == "error"
    assert item["error"] == "fallo el nuevo"
