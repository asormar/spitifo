"""Cambiar de cuenta o de almacenamiento con el diario del indice a medias.

Todo OFFLINE: un `FakeDrive` por cuenta, elegido por el token de cada request.
"""
from __future__ import annotations

import asyncio
import json
import threading
import time
from urllib.parse import parse_qs

import httpx
import pytest
from starlette.testclient import TestClient

from backend.app import covers, downloader, downloads
from backend.app import ytdlp_source as ys
from backend.app.cloud import android, drive
from backend.app.cloud.drive import DriveStorage
from backend.app.cloud.snapshot import SmallFileSnapshot
from backend.app.cloud.tokens import (AccountChanged, PlainProtector,
                                      StaticTokenSource, TokenStore,
                                      account_epoch, new_account_epoch)
from backend.app.storage import get_storage, set_storage
from test_journal_accounts import (Cuentas, Token, _bajar, _post, _storage,
                                   api, cuentas)  # noqa: F401
from test_downloads_pipeline import _encolar_pistas, _numb, ytdlp  # noqa: F401


def _esperar(condicion, limite: float = 10.0) -> bool:
    fin = time.monotonic() + limite
    while not condicion():
        if time.monotonic() > fin:
            return False
        time.sleep(0.02)
    return True


def _pendientes(tmp_path) -> list[str]:
    claves: list[str] = []
    for path in (tmp_path / "data").glob("index-journal-*.jsonl"):
        claves += [json.loads(line)["k"]
                   for line in path.read_bytes().splitlines()]
    return sorted(claves)


def _nombres(cuentas, cuenta: str) -> set[str]:
    return {f["name"] for f in cuentas.drives[cuenta].files.values()}


# ------------------------------------------------ escritorio: tokens guardados
def test_conectar_b_no_deja_que_un_refresco_de_a_pise_sus_tokens(
        api, cuentas, tmp_path, monkeypatch):
    """Una descarga entra durante el sign-in de B, con el token de A vencido."""
    c, conectar = api
    conectar(c, "a")
    viejo = get_storage()
    viejo.list()
    store = TokenStore(tmp_path / "data" / "tokens", PlainProtector())
    nombre = "google"

    def refrescar(request: httpx.Request) -> httpx.Response:
        rt = parse_qs(request.content.decode())["refresh_token"][0]
        return httpx.Response(200, json={
            "access_token": "at-" + rt.rsplit("-", 1)[-1], "expires_in": 3600})

    original = Cuentas.__call__

    def handler(self, request):
        if "Authorization" not in request.headers:
            return refrescar(request)
        return original(self, request)

    monkeypatch.setattr(Cuentas, "__call__", handler)

    # Entra una descarga durante el sign-in de B y despues vence el token de A.
    from backend.app.cloud import connect
    canjear = connect.exchange_code

    def canje(*args, **kw):
        tokens = canjear(*args, **kw)
        if tokens.access_token == "at-b":
            _bajar(viejo, tmp_path, "A/durante.mp3")
            viejo.tokens._tokens = type(tokens)(
                access_token="at-a", refresh_token="rt-a", expires_at=0.0)
        return tokens

    monkeypatch.setattr(connect, "exchange_code", canje)
    conectar(c, "b")

    assert store.load(nombre).access_token == "at-b"
    assert cuentas.indice("a") == {"A/durante.mp3"}
    assert cuentas.indice("b") == set()

    # El adapter retirado ya no puede tocar los tokens guardados.
    viejo.tokens.invalidate()
    try:
        viejo._load_index(force=True)
        viejo.tokens.access_token()
    except Exception:
        pass
    assert store.load(nombre).access_token == "at-b"


# ----------------------------------------------------- Android: token del host
@pytest.fixture
def movil(monkeypatch, tmp_path, cuentas):
    monkeypatch.setenv("SPITIFO_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("SPITIFO_LIBRARY", str(tmp_path / "library"))
    monkeypatch.setenv("SPITIFO_PLATFORM", "android")
    monkeypatch.delenv("SPITIFO_STORAGE", raising=False)
    monkeypatch.setattr(android, "_tokens", None)
    monkeypatch.setattr(android, "_flow", None)

    def adapter() -> DriveStorage:
        client = httpx.Client(transport=httpx.MockTransport(cuentas))
        return DriveStorage(
            android.android_tokens(), client, "dev", sleep=lambda _s: None,
            snapshot=SmallFileSnapshot(tmp_path / "snapshot"))

    monkeypatch.setattr(drive, "drive_storage_from_env", adapter)
    from backend.app import main as main_mod
    monkeypatch.setattr(main_mod, "_connect_flow", None)
    set_storage(None)

    def empujar(cuenta: str) -> None:
        android.set_token(f"tok-{cuenta}", time.time() + 3000)

    try:
        with TestClient(main_mod.create_app()) as c:
            yield c, empujar
    finally:
        set_storage(None)
        main_mod._connect_flow = None


def _pedir(c) -> None:
    assert c.post("/api/storage/connect",
                  json={"provider": "google"}).status_code == 202


def test_en_android_lo_pendiente_de_a_no_sale_con_el_token_de_b(
        movil, cuentas, tmp_path):
    c, empujar = movil
    _pedir(c)
    empujar("a")
    viejo = get_storage()
    viejo.list()
    _pedir(c)
    _bajar(viejo, tmp_path, "A/durante.mp3")  # entra durante el sign-in

    empujar("b")

    assert cuentas.indice("b") == set()
    assert cuentas.indice("a") == {"A/durante.mp3"}
    assert get_storage() is not viejo
    assert c.get("/api/storage").json()["connect"]["state"] == "connected"


def test_una_descarga_a_medias_del_adapter_retirado_falla_sin_tocar_b(
        movil, cuentas, tmp_path):
    c, empujar = movil
    _pedir(c)
    empujar("a")
    viejo = get_storage()
    viejo.list()
    _pedir(c)
    empujar("b")
    antes = _pendientes(tmp_path)

    with pytest.raises(RuntimeError) as error:
        _bajar(viejo, tmp_path, "A/tarde.mp3")

    assert type(error.value).__name__ == "AccountChanged"
    assert cuentas.drives["b"].files == {}
    assert _pendientes(tmp_path) == antes


def test_lo_ya_subido_por_el_retirado_se_anota_en_su_diario_sin_releer(
        movil, cuentas, tmp_path, monkeypatch):
    c, empujar = movil
    _pedir(c)
    empujar("a")
    viejo = get_storage()
    viejo.list()
    _pedir(c)
    subir = viejo._upload

    def subir_y_cambiar(*args, **kw):
        out = subir(*args, **kw)
        viejo._index_at = float("-inf")  # el indice en memoria ya vencio
        empujar("b")
        return out

    monkeypatch.setattr(viejo, "_upload", subir_y_cambiar)
    with pytest.raises(AccountChanged):  # no cuenta como hecho
        _bajar(viejo, tmp_path, "A/justo.mp3")

    assert _pendientes(tmp_path) == ["A/justo.mp3"]
    assert cuentas.drives["b"].files == {}


def test_el_token_pinchado_sigue_los_refrescos_hasta_que_cambia_la_cuenta():
    fuente = StaticTokenSource()
    fuente.set("tok-a", time.time() + 100)
    pinchado = fuente.pinned()
    fuente.set("tok2-a", time.time() + 100)
    assert pinchado.access_token() == "tok2-a"

    fuente.new_epoch()  # un cambio de cuenta, aun sin el token nuevo
    with pytest.raises(AccountChanged):
        pinchado.access_token()
    fuente.set("tok-b", time.time() + 100)
    with pytest.raises(AccountChanged):
        pinchado.access_token()


def test_el_token_pinchado_sin_token_no_toma_el_que_llegue_despues():
    fuente = StaticTokenSource()
    pinchado = fuente.pinned()
    fuente.set("tok-b", time.time() + 100)
    with pytest.raises(AccountChanged):
        pinchado.access_token()


def test_el_token_pinchado_no_invalida_el_de_la_cuenta_nueva():
    fuente = StaticTokenSource()
    fuente.set("tok-a", time.time() + 100)
    pinchado = fuente.pinned()
    assert pinchado.access_token() == "tok-a"
    fuente.set("tok-b", time.time() + 100)
    pinchado.invalidate()
    assert fuente.access_token() == "tok-b"


# ------------------------------------------------ la tanda de un grupo
def test_la_pista_reencolada_no_entra_en_la_tanda_del_adapter_retirado(
        cuentas, tmp_path):
    downloads.reset_for_tests()
    a = _storage(cuentas, tmp_path, Token("a"))
    set_storage(a)
    a.list()
    vieja = downloads._group_batch_enter("g")  # el album empieza en A
    a.retire(wait=0)
    b = _storage(cuentas, tmp_path, Token("b"))
    set_storage(b)
    b.list()
    nueva = downloads._group_batch_enter("g")  # pista reencolada, ya en B
    _bajar(b, tmp_path, "B/pista.mp3")

    downloads._group_batch_exit(nueva)  # cierra el grupo en B

    assert b.journal_stats()["pending"] == 0
    assert cuentas.indice("b") == {"B/pista.mp3"}
    downloads._group_batch_exit(vieja)
    assert downloads._BATCHES == {}
    set_storage(None)


def test_dos_pistas_que_abren_la_tanda_a_la_vez_cuentan_las_dos(
        cuentas, tmp_path, monkeypatch):
    downloads.reset_for_tests()
    storage = _storage(cuentas, tmp_path, Token("a"))
    set_storage(storage)
    storage.list()
    real = storage.batch_index_writes
    otras: list = []

    def con_otra_en_medio():
        if not otras:
            otras.append(None)
            # La otra pista del grupo abre su tanda antes que esta.
            otras[0] = downloads._group_batch_enter("g")
        return real()

    monkeypatch.setattr(storage, "batch_index_writes", con_otra_en_medio)
    esta = downloads._group_batch_enter("g")
    _bajar(storage, tmp_path, "A/pista.mp3")

    downloads._group_batch_exit(otras[0])
    assert cuentas.indice("a") == set(), "queda una pista en el grupo"
    downloads._group_batch_exit(esta)

    assert cuentas.indice("a") == {"A/pista.mp3"}
    assert downloads._BATCHES == {}
    set_storage(None)


def test_en_android_un_refresco_de_la_misma_cuenta_no_tumba_al_retirado(
        movil, cuentas, tmp_path):
    """Retirado sin dejar la cuenta: sigue siendo la suya."""
    c, empujar = movil
    _pedir(c)
    empujar("a")
    viejo = get_storage()
    viejo.list()
    viejo.retire(wait=0)

    android.set_token("tok2-a", time.time() + 3000)  # refresco silencioso
    _bajar(viejo, tmp_path, "A/en-curso.mp3")

    assert _pendientes(tmp_path) == ["A/en-curso.mp3"]


@pytest.mark.parametrize("antes_a_local", [False, True],
                         ids=["con-drive-activo", "con-local-activa"])
def test_en_android_desconectar_tumba_al_retirado_aunque_haya_refresco(
        movil, cuentas, tmp_path, antes_a_local):
    c, empujar = movil
    _pedir(c)
    empujar("a")
    viejo = get_storage()
    viejo.list()
    if antes_a_local:
        _post(c, "use", "local")
    epoca = account_epoch()
    _post(c, "disconnect")
    assert account_epoch() > epoca
    antes = set(cuentas.drives["a"].files)

    android.set_token("tok2-a", time.time() + 3000)  # refresco silencioso

    with pytest.raises(RuntimeError) as error:
        _bajar(viejo, tmp_path, "A/tarde.mp3")
    assert type(error.value).__name__ == "AccountChanged"
    with pytest.raises(AccountChanged):
        viejo.tokens.access_token()
    assert set(cuentas.drives["a"].files) == antes
    assert _pendientes(tmp_path) == []


@pytest.mark.parametrize("destinos", [("local",), ("google",),
                                      ("local", "google")],
                         ids=["pasar-a-local", "rearmar-drive", "ir-y-volver"])
def test_en_android_cambiar_de_almacenamiento_no_corta_al_retirado(
        movil, cuentas, tmp_path, destinos):
    c, empujar = movil
    _pedir(c)
    empujar("a")
    viejo = get_storage()
    viejo.list()
    epoca = account_epoch(), android.android_tokens()._epoch
    for destino in destinos:
        _post(c, "use", destino)

    android.set_token("tok2-a", time.time() + 3000)  # refresco silencioso
    _bajar(viejo, tmp_path, "A/en-curso.mp3")

    assert (account_epoch(), android.android_tokens()._epoch) == epoca
    assert "en-curso.mp3" in _nombres(cuentas, "a")


@pytest.mark.parametrize("con_local", [False, True],
                         ids=["con-drive-activo", "con-local-activa"])
def test_en_escritorio_desconectar_deja_al_retirado_sin_token(
        api, cuentas, tmp_path, con_local):
    c, conectar = api
    conectar(c, "a")
    viejo = get_storage()
    viejo.list()
    if con_local:
        _post(c, "use", "local")
        assert viejo.tokens.access_token() == "at-a"
    else:
        viejo.retire(wait=0)
    epoca = account_epoch()
    antes = set(cuentas.drives["a"].files)

    _post(c, "disconnect")

    assert account_epoch() > epoca
    with pytest.raises(AccountChanged):
        viejo.tokens.access_token()
    with pytest.raises(AccountChanged):
        _bajar(viejo, tmp_path, "A/tarde.mp3")
    assert set(cuentas.drives["a"].files) == antes


@pytest.mark.parametrize("cuenta", ["a", "b"], ids=["la-misma", "otra"])
def test_en_escritorio_iniciar_sesion_sube_la_epoca(
        api, cuentas, tmp_path, cuenta):
    c, conectar = api
    conectar(c, "a")
    viejo = get_storage()
    viejo.list()
    _post(c, "use", "local")
    epoca = account_epoch()

    conectar(c, cuenta)

    assert account_epoch() > epoca
    with pytest.raises(AccountChanged):
        viejo.tokens.access_token()


def test_en_android_iniciar_sesion_sube_la_epoca(movil):
    c, empujar = movil
    _pedir(c)
    empujar("a")
    pinchado = android.android_tokens().pinned()
    epoca = account_epoch()
    _pedir(c)
    assert account_epoch() == epoca, "pedir el enlace aun no cambia nada"

    empujar("a")

    assert account_epoch() > epoca
    with pytest.raises(AccountChanged):
        pinchado.access_token()


def test_cambiar_de_cuenta_aborta_la_subida_en_el_bloque_siguiente(
        cuentas, tmp_path, monkeypatch):
    monkeypatch.setattr(drive, "UPLOAD_BLOCK", 4)
    storage = _storage(cuentas, tmp_path, Token("a"))
    storage.list()
    src = tmp_path / "largo"
    src.write_bytes(b"x" * 40)
    avisos: list[int] = []

    def on_bytes(done: int, total: int) -> None:
        avisos.append(done)
        if done:
            new_account_epoch()

    with pytest.raises(AccountChanged):
        storage.put_files([("A/largo.mp3", src)], journal=True,
                          on_bytes=on_bytes)

    assert "largo.mp3" not in _nombres(cuentas, "a")
    assert _pendientes(tmp_path) == []
    assert max(avisos[:-1]) < 40


# ------------------------------------------- la cola durante un cambio
def _descargar_en_la_cola(durante=None) -> dict:
    """Encola una pista y corre sus workers (y el reencolado) hasta el final."""
    downloads.reset_for_tests()
    # En Android la cola espera a que la UI informe la conexion.
    downloads.set_network(type="wifi", online=True)
    estado: dict = {}

    async def correr() -> None:
        (item_id,) = _encolar_pistas([0])
        loop = asyncio.get_running_loop()
        while True:
            workers = [t for t in downloads._BG_TASKS
                       if t.get_loop() is loop and not t.done()
                       and t.get_coro().__name__ == "_worker"]
            if not workers:
                break
            await asyncio.gather(*workers)
        estado.update(downloads.get_item(item_id))

    asyncio.run(correr())
    return estado


@pytest.fixture
def enlaces(monkeypatch) -> list:
    """El storage en cuyo registro se enlazo cada descarga terminada."""
    from backend.app import main as main_mod
    vistos: list = []
    monkeypatch.setattr(main_mod, "link_saved_download",
                        lambda track, key, storage=None: vistos.append(storage))
    return vistos


def _una_vez(monkeypatch, objeto, nombre, antes=None, despues=None) -> list:
    """La primera llamada a `objeto.nombre` va rodeada por `antes`/`despues`."""
    real = getattr(objeto, nombre)
    hecho: list = []

    def envuelta(*args, **kw):
        primera = not hecho
        hecho.append(True)
        if primera and antes is not None:
            antes()
        out = real(*args, **kw)
        if primera and despues is not None:
            despues()
        return out

    monkeypatch.setattr(objeto, nombre, envuelta)
    return hecho


@pytest.mark.parametrize("momento", [
    "antes-de-subir", "al-empezar-a-enviar", "ya-enviada",
    "durante-la-subida-previa"])
def test_cambiar_de_cuenta_durante_la_descarga_la_reencola_en_la_nueva(
        ytdlp, api, cuentas, monkeypatch, enlaces, momento):
    c, conectar = api
    conectar(c, "a")
    viejo = get_storage()
    viejo.list()
    en_flush, seguir = threading.Event(), threading.Event()
    sign_in = threading.Thread(target=conectar, args=(c, "b"), daemon=True)

    def cambiar() -> None:
        conectar(c, "b")

    def empezar_a_cambiar() -> None:
        sign_in.start()
        assert en_flush.wait(10)  # B ya firmo; el adapter aun no se retiro

    if momento == "antes-de-subir":
        _una_vez(monkeypatch, viejo, "put_files", antes=cambiar)
    elif momento == "al-empezar-a-enviar":
        _una_vez(monkeypatch, viejo, "_upload", antes=cambiar)
    elif momento == "ya-enviada":
        _una_vez(monkeypatch, viejo, "_upload", despues=cambiar)
    else:
        _una_vez(monkeypatch, viejo, "flush_all",
                 antes=lambda: (en_flush.set(), seguir.wait(10)))
        real = viejo.put_files

        def durante(*args, **kw):
            empezar_a_cambiar()
            try:
                return real(*args, **kw)
            finally:
                seguir.set()
                sign_in.join(10)

        monkeypatch.setattr(viejo, "put_files", durante)

    item = _descargar_en_la_cola()

    audio = "Linkin Park - suelta0.m4a"
    nuevo = get_storage()
    assert nuevo is not viejo
    assert item["status"] == "done"
    assert audio.replace("Linkin Park", "A") in _nombres(cuentas, "b")
    assert enlaces == [nuevo], "solo termino la de B"
    if momento != "ya-enviada":
        assert not any(n.endswith(".m4a") for n in _nombres(cuentas, "a"))
        assert not any(k.endswith(".m4a") for k in cuentas.indice("a"))


def _pasar_a_local(monkeypatch, c, viejo, momento, extra=lambda: None) -> None:
    def cambiar() -> None:
        _post(c, "use", "local")
        extra()

    if momento == "bajando":
        _una_vez(monkeypatch, downloader, "_write_tags", antes=cambiar)
    else:
        _una_vez(monkeypatch, viejo, "_upload", antes=cambiar)


@pytest.mark.parametrize("momento", ["bajando", "subiendo"])
def test_pasar_a_local_durante_una_descarga_la_termina_en_drive(
        ytdlp, api, cuentas, tmp_path, monkeypatch, enlaces, momento):
    c, conectar = api
    conectar(c, "a")
    viejo = get_storage()
    viejo.list()
    epoca = account_epoch()
    _pasar_a_local(monkeypatch, c, viejo, momento)

    item = _descargar_en_la_cola()

    assert account_epoch() == epoca
    assert item["status"] == "done"
    assert "A - suelta0.m4a" in _nombres(cuentas, "a")
    assert list(get_storage().list()) == [], "nada en la biblioteca local"
    assert item["id"] not in downloads._REQUEUED
    assert enlaces == [viejo]


@pytest.mark.parametrize("momento", ["bajando", "subiendo"])
def test_en_android_pasar_a_local_durante_una_descarga_la_termina_en_drive(
        ytdlp, movil, cuentas, monkeypatch, enlaces, momento):
    c, empujar = movil
    _pedir(c)
    empujar("a")
    viejo = get_storage()
    viejo.list()
    epoca = account_epoch()
    _pasar_a_local(monkeypatch, c, viejo, momento, extra=lambda: android.set_token(
        "tok2-a", time.time() + 3000))

    item = _descargar_en_la_cola()

    assert account_epoch() == epoca
    assert item["status"] == "done"
    assert "A - suelta0.m4a" in _nombres(cuentas, "a")
    assert list(get_storage().list()) == []


def test_desconectar_con_la_descarga_aun_bajando_la_deja_en_local(
        ytdlp, api, cuentas, monkeypatch, enlaces):
    c, conectar = api
    conectar(c, "a")
    get_storage().list()
    _una_vez(monkeypatch, downloader, "_write_tags",
             antes=lambda: (_post(c, "use", "local"), _post(c, "disconnect")))

    item = _descargar_en_la_cola()

    assert item["status"] == "done"
    assert [f.key for f in get_storage().list()] == ["A/A - suelta0.m4a"]
    assert not any(n.endswith(".m4a") for n in _nombres(cuentas, "a"))


def test_un_cambio_de_cuenta_no_pasa_por_un_fallo_de_portadas(
        ytdlp, cuentas, tmp_path, monkeypatch):
    """Con portadas, un `put_files` fallido se mira con `stat`: el adapter
    viejo ve el audio en memoria y daria la descarga por hecha."""
    storage = _storage(cuentas, tmp_path, Token("a"))
    set_storage(storage)
    storage.list()

    async def portadas(url, work):
        out = work / "g.jpg", work / "c.jpg"
        for path in out:
            path.write_bytes(b"\xff\xd8")
        return out

    monkeypatch.setattr(covers, "fetch_itunes_covers", portadas)
    _una_vez(monkeypatch, storage, "_upload", despues=new_account_epoch)
    track = _numb()
    track.artwork_url = "https://is1-ssl.mzstatic.com/a/100x100bb.jpg"
    track.extra["from_itunes"] = True

    with pytest.raises(AccountChanged):
        asyncio.run(ys.YtDlpSource().download(track, "original"))
    set_storage(None)


def test_un_cambio_de_cuenta_durante_la_miniatura_no_da_el_video_por_hecho(
        ytdlp, cuentas, tmp_path, monkeypatch):
    storage = _storage(cuentas, tmp_path, Token("a"))
    set_storage(storage)
    storage.list()

    async def miniatura(*args):
        new_account_epoch()
        return None

    monkeypatch.setattr(ys, "fetch_thumb", miniatura)

    with pytest.raises(AccountChanged):
        asyncio.run(ys.YtDlpSource().download(
            _numb(), "original", media="video"))
    set_storage(None)


def test_en_android_desconectar_tumba_a_un_adapter_retirado_antes(movil):
    """`disconnect` con otro almacenamiento activo no rearma nada: la epoca la
    sube el propio flujo."""
    c, empujar = movil
    _pedir(c)
    empujar("a")
    pinchado = android.android_tokens().pinned()

    android._current_flow().disconnect("google")
    android.set_token("tok2-a", time.time() + 3000)

    with pytest.raises(AccountChanged):
        pinchado.access_token()


def test_en_android_un_sign_in_posterior_tumba_a_los_ya_retirados(
        movil, cuentas, tmp_path):
    c, empujar = movil
    _pedir(c)
    empujar("a")
    viejo = get_storage()
    viejo.list()
    viejo.retire(wait=0)
    _pedir(c)
    empujar("b")

    with pytest.raises(RuntimeError) as error:
        _bajar(viejo, tmp_path, "A/tarde.mp3")

    assert type(error.value).__name__ == "AccountChanged"
    assert cuentas.drives["b"].files == {}


def test_en_android_un_consentimiento_sin_connect_pendiente_cambia_la_cuenta(
        movil, cuentas, tmp_path):
    """El connect se dio por fallido y despues se acepto la otra cuenta."""
    c, empujar = movil
    _pedir(c)
    empujar("a")
    viejo = get_storage()
    viejo.list()
    viejo.retire(wait=0)
    _pedir(c)
    android.connect_failed("fallo el refresco silencioso")

    android.set_token("tok-b", time.time() + 3000, interactive=True)

    with pytest.raises(RuntimeError) as error:
        _bajar(viejo, tmp_path, "A/tarde.mp3")
    assert type(error.value).__name__ == "AccountChanged"
    assert cuentas.drives["b"].files == {}
    body = c.get("/api/storage").json()
    assert body["connect"] == {"state": "connected", "provider": "google",
                               "error": None}
    assert body["active"] == "google"
    assert get_storage() is not viejo


# --------------------------------------------------- un diario por archivo
def test_el_adapter_viejo_y_el_nuevo_comparten_el_diario(cuentas, tmp_path):
    viejo = _storage(cuentas, tmp_path, Token())
    viejo.list()
    viejo.retire()
    nuevo = _storage(cuentas, tmp_path, Token())
    nuevo.list()
    _bajar(nuevo, tmp_path, "A/uno.mp3")
    subir = nuevo._store_small

    def con_rezagada(name, data, ref=None):
        if name.startswith("index-"):
            _bajar(viejo, tmp_path, "A/rezagada.mp3")
        return subir(name, data, ref)

    nuevo._store_small = con_rezagada
    nuevo.compact_index_journal()

    assert viejo._journal is nuevo._journal
    assert _pendientes(tmp_path) == ["A/rezagada.mp3"]


def test_una_subida_abandonada_no_pisa_la_del_adapter_nuevo(cuentas, tmp_path):
    viejo = _storage(cuentas, tmp_path, Token())
    _bajar(viejo, tmp_path, "A/uno.mp3")
    dentro, soltar = threading.Event(), threading.Event()
    subir = viejo._create_file

    def lenta(name, data):
        dentro.set()
        assert soltar.wait(10)
        return subir(name, data)

    viejo._create_file = lenta
    hilo_viejo = threading.Thread(target=viejo.flush_all)
    hilo_viejo.start()
    assert dentro.wait(10)
    empezo = time.monotonic()
    viejo.retire(wait=0.1)
    assert time.monotonic() - empezo < 5

    nuevo = _storage(cuentas, tmp_path, Token())
    nuevo.list()
    _bajar(nuevo, tmp_path, "A/dos.mp3")
    hilo_nuevo = threading.Thread(target=nuevo.compact_index_journal)
    hilo_nuevo.start()
    hilo_nuevo.join(0.5)
    soltar.set()
    hilo_viejo.join(10)
    hilo_nuevo.join(10)
    nuevo.flush_all()

    vistas = {f.key for f in _storage(cuentas, tmp_path / "x", Token()).list()}
    assert vistas == {"A/uno.mp3", "A/dos.mp3"}
    indices = [f for f in cuentas.drives["a"].files.values()
               if f["name"] == "index-dev.json"]
    assert len(indices) == 1


# ----------------------------------------------------- volver a la biblioteca
@pytest.mark.parametrize("vuelta", ["usar", "conectar"])
def test_al_volver_a_una_biblioteca_se_sube_lo_pendiente(
        api, cuentas, tmp_path, monkeypatch, vuelta):
    monkeypatch.setattr(downloads, "COMPACT_CHECK_S", 0.05)
    c, conectar = api
    conectar(c, "a")
    _bajar(get_storage(), tmp_path, "A/x.mp3")
    cuentas.caidas.add("a")
    _post(c, "use", "local")
    cuentas.caidas.clear()
    assert cuentas.indice("a") == set()

    if vuelta == "usar":
        _post(c, "use", "google")
    else:
        conectar(c, "a")

    assert _esperar(lambda: cuentas.indice("a") == {"A/x.mp3"}, 5)


def test_volver_con_el_vigilante_en_marcha_tambien_sube_lo_pendiente(
        monkeypatch):
    """El aviso de la vuelta no se pierde si ya habia un vigilante."""
    pedidas: list[bool] = []

    def revisar(leftover=False):
        pedidas.append(leftover)
        return len(pedidas) < 2

    monkeypatch.setattr(downloads, "_compact_if_due", revisar)
    monkeypatch.setattr(downloads, "COMPACT_CHECK_S", 0.01)
    downloads.reset_for_tests()

    async def correr():
        downloads.compact_when_due()
        downloads.compact_when_due(leftover=True)
        await asyncio.wait_for(downloads._COMPACTOR, 5)

    asyncio.run(correr())

    assert pedidas[0] is True


# ------------------------------------------------------- tope de la subida
@pytest.mark.parametrize("ruta", ["disconnect", "use", "connect"])
def test_la_subida_previa_al_cambio_tiene_tope(
        api, cuentas, tmp_path, monkeypatch, ruta):
    c, conectar = api
    conectar(c, "a")
    _bajar(get_storage(), tmp_path, "A/x.mp3")
    from backend.app import main as main_mod
    monkeypatch.setattr(main_mod, "FLUSH_CAP_S", 0.3, raising=False)
    soltar = threading.Event()
    original = Cuentas.__call__

    def colgada(self, request):
        if (request.headers["Authorization"].endswith("-a")
                and request.url.path.startswith("/upload/")):
            soltar.wait(8)
            raise httpx.ConnectError("sin red", request=request)
        return original(self, request)

    monkeypatch.setattr(Cuentas, "__call__", colgada)
    empezo = time.monotonic()
    if ruta == "connect":
        assert c.post("/api/storage/connect",
                      json={"provider": "google"}).status_code == 202
        assert c.post("/api/storage/connect/cancel").status_code == 200
    else:
        _post(c, ruta, "local" if ruta == "use" else "google")
    tardo = time.monotonic() - empezo
    soltar.set()

    assert tardo < 4
    assert _pendientes(tmp_path) == ["A/x.mp3"]


# ------------------------------------------------------ conectar y errores
def test_pedir_el_enlace_no_espera_a_subir_lo_pendiente(api, monkeypatch):
    """La subida previa va al llegar el token, no antes de dar el enlace."""
    c, conectar = api
    from backend.app import main as main_mod
    real = main_mod._flush_storage
    estados: list[str] = []

    def flush():
        estados.append(main_mod._connect_flow.status()["state"])
        return real()

    monkeypatch.setattr(main_mod, "_flush_storage", flush)
    conectar(c, "a")

    assert estados and set(estados) == {"pending"}


def test_en_android_conectar_en_frio_no_espera_al_primer_token(
        movil, cuentas, tmp_path, monkeypatch):
    from backend.app.cloud import settings
    monkeypatch.setattr(android, "STARTUP_TOKEN_WAIT_S", 3.0)
    settings.set_google_connected(True)  # el refresco silencioso no llega
    settings.set_active_storage("google")
    c, empujar = movil
    # Lo que dejo el proceso anterior: el vigilante lo sube y espera al token.
    from backend.app.cloud.index_journal import IndexJournal, journal_path
    from test_journal_files import _entrada
    IndexJournal(journal_path(tmp_path / "data", "dev")).append(
        [_entrada("A/previa.mp3")])
    _pedir(c)
    set_storage(None)  # el arranque ya armo el adapter local
    viejo = get_storage()

    def compactar() -> None:
        try:
            viejo.compact_index_journal()
        except RuntimeError:
            pass  # retirado sin token de su cuenta: lo deja en su diario

    vigilante = threading.Thread(target=compactar, daemon=True)
    vigilante.start()
    time.sleep(0.2)
    assert vigilante.is_alive()  # esperando el primer token
    empezo = time.monotonic()

    empujar("a")

    assert time.monotonic() - empezo < 2.0
    vigilante.join(5)
    assert c.get("/api/storage").json()["connect"]["state"] == "connected"


def test_un_cambio_de_cuenta_a_mitad_de_peticion_pide_reintentar():
    from starlette.routing import Route

    from backend.app import main as main_mod
    from backend.app.cloud.base import LibraryChanged
    from backend.app.cloud.tokens import AccountChanged

    def ruta(path, exc):
        async def endpoint(request):
            raise exc
        return Route(path, endpoint)

    app = main_mod.create_app()
    app.router.routes[:0] = [ruta("/x/cuenta", AccountChanged("otra")),
                             ruta("/x/carpeta", LibraryChanged("otra"))]
    c = TestClient(app, raise_server_exceptions=False)
    for path in ("/x/cuenta", "/x/carpeta"):
        r = c.get(path)
        assert (r.status_code, r.json()["code"]) == (503, "account_changed")


def test_la_tanda_del_adapter_retirado_no_frena_al_activo(
        cuentas, tmp_path, monkeypatch):
    downloads.reset_for_tests()
    a = _storage(cuentas, tmp_path, Token("a"))
    set_storage(a)
    a.list()
    vieja = downloads._group_batch_enter("g")  # album a medias en A
    a.retire(wait=0)
    b = _storage(cuentas, tmp_path, Token("b"))
    set_storage(b)
    b.list()
    monkeypatch.setattr(b._journal, "_compact_entries", 1)
    _bajar(b, tmp_path, "B/suelta.mp3")

    downloads._compact_if_due()

    assert cuentas.indice("b") == {"B/suelta.mp3"}
    downloads._group_batch_exit(vieja)
    set_storage(None)
