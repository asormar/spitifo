"""Carpetas de Drive que dos dispositivos crean a la vez.

Todo OFFLINE y sin `sleep`: el orden lo fuerzan barreras o el doble de red.
"""
from __future__ import annotations

import logging
import threading

import httpx
import pytest

from backend.app.cloud.drive import FOLDER_MIME, DriveStorage
from fake_drive import FakeDrive
from test_journal_accounts import Token, _bajar


# ------------------------------------------------- carpetas creadas a la vez
def _carpetas(fake: FakeDrive, nombre: str = "Spitifo") -> list[str]:
    return [i for i, f in fake.files.items()
            if f["name"] == nombre and f["mimeType"] == FOLDER_MIME
            and not f["trashed"]]


def _padres(fake: FakeDrive, nombre: str) -> set[str]:
    return {f["parents"][0] for f in fake.files.values() if f["name"] == nombre}


def _dispositivo(handler, tmp_path, nombre: str) -> DriveStorage:
    return DriveStorage(
        Token(), httpx.Client(transport=httpx.MockTransport(handler)), nombre,
        sleep=lambda _s: None, journal_dir=tmp_path / nombre)


def _es_busqueda(request: httpx.Request, nombre: str) -> bool:
    return (request.method == "GET"
            and request.url.params.get("q", "").startswith(f"name='{nombre}'"))


@pytest.mark.parametrize("carpeta", ["Spitifo", "Artista", ".art"])
def test_si_otro_crea_la_carpeta_entre_buscar_y_crear_se_usa_la_suya(
        tmp_path, carpeta):
    fake = FakeDrive()
    pc = _dispositivo(fake, tmp_path, "pc")
    for equipo in ("pc", "movil"):  # cada uno con su archivo de origen
        (tmp_path / equipo).mkdir()
    if carpeta != "Spitifo":
        pc._folder_id("")
    hecho: list[bool] = []

    def lento(request):
        respuesta = fake(request)
        if _es_busqueda(request, carpeta) and not hecho:
            # El telefono ya vio que no existe; la PC la estrena en ese hueco.
            hecho.append(True)
            _bajar(pc, tmp_path / "pc", f"{_sub(carpeta)}/pc.mp3",
                   journal=False)
        return respuesta

    movil = _dispositivo(lento, tmp_path, "movil")
    if carpeta != "Spitifo":
        movil._folder_id("")
    _bajar(movil, tmp_path / "movil", f"{_sub(carpeta)}/movil.mp3",
           journal=False)

    assert hecho
    assert _padres(fake, "pc.mp3") == _padres(fake, "movil.mp3")
    assert len(_padres(fake, "index-pc.json")
               | _padres(fake, "index-movil.json")) == 1
    nuevo = _dispositivo(fake, tmp_path, "tablet")
    for equipo in ("pc", "movil"):  # `stat` falla si la clave no esta
        assert nuevo.stat(f"{_sub(carpeta)}/{equipo}.mp3").size == 5


def _sub(carpeta: str) -> str:
    return "Artista" if carpeta == "Spitifo" else carpeta


def test_si_los_dos_crean_antes_de_volver_a_buscar_eligen_la_misma(tmp_path):
    fake = FakeDrive()
    buscaron = threading.Barrier(2, timeout=10)
    crearon = threading.Barrier(2, timeout=10)

    def con_barreras():
        primera = [True]

        def handler(request):
            respuesta = fake(request)
            if _es_busqueda(request, "Spitifo") and primera:
                primera.clear()
                buscaron.wait()
            elif (request.method == "POST"
                    and request.url.path == "/drive/v3/files"):
                crearon.wait()
            return respuesta

        return handler

    equipos = [_dispositivo(con_barreras(), tmp_path, n)
               for n in ("pc", "movil")]
    elegidas: list[str] = []
    hilos = [threading.Thread(
        target=lambda s=s: elegidas.append(s._folder_id(""))) for s in equipos]
    for h in hilos:
        h.start()
    for h in hilos:
        h.join(15)

    assert len(_carpetas(fake)) == 2  # la sobrante no se toca
    assert len(elegidas) == 2 and len(set(elegidas)) == 1
    assert _dispositivo(fake, tmp_path, "tablet")._folder_id("") == elegidas[0]


def _carpeta(fake: FakeDrive, creada: float, con: str | None = None) -> str:
    folder = fake._add("Spitifo", ["root"], FOLDER_MIME)
    fake.files[folder]["createdTime"] = creada
    if con:
        fake._add(con, [folder], "audio/mpeg", b"x")
    return folder


@pytest.mark.parametrize("vieja,nueva,gana", [
    (None, None, "vieja"),
    ("v.mp3", None, "vieja"),
    (None, "n.mp3", "nueva"),
    ("v.mp3", "n.mp3", "vieja"),
])
def test_con_dos_carpetas_ya_creadas_gana_la_que_tiene_datos_y_la_mas_vieja(
        tmp_path, caplog, vieja, nueva, gana):
    fake = FakeDrive()
    # La nueva se da de alta primero: ni el orden del listado ni el id deciden.
    ids = {"nueva": _carpeta(fake, 2000.0, nueva)}
    ids["vieja"] = _carpeta(fake, 1000.0, vieja)
    antes = {i: dict(f) for i, f in fake.files.items()}

    with caplog.at_level(logging.WARNING):
        elegida = _dispositivo(fake, tmp_path, "pc")._folder_id("")

    assert elegida == ids[gana]
    assert fake.files == antes  # ni se borra ni se mueve nada
    otra = ids["nueva" if gana == "vieja" else "vieja"]
    assert elegida in caplog.text and otra in caplog.text


def test_con_la_misma_fecha_decide_el_id(tmp_path):
    fake = FakeDrive()
    primera, segunda = _carpeta(fake, 1000.0), _carpeta(fake, 1000.0)

    assert _dispositivo(fake, tmp_path, "pc")._folder_id("") == min(
        primera, segunda)


def test_una_pagina_vacia_con_continuacion_no_crea_otra_carpeta(tmp_path):
    fake = FakeDrive()
    existente = _carpeta(fake, 1000.0)

    def cortado(request):
        if (_es_busqueda(request, "Spitifo")
                and "pageToken" not in request.url.params):
            return httpx.Response(200, json={"files": [],
                                             "nextPageToken": "0"})
        return fake(request)

    assert _dispositivo(cortado, tmp_path, "pc")._folder_id("") == existente
    assert _carpetas(fake) == [existente]


def test_si_falla_la_segunda_busqueda_no_se_cachea_ni_se_duplica(tmp_path):
    fake = FakeDrive()
    busquedas: list[int] = []

    def sin_red(request):
        if _es_busqueda(request, "Spitifo"):
            busquedas.append(1)
            if len(busquedas) == 2:
                raise httpx.ConnectError("sin red", request=request)
        return fake(request)

    storage = _dispositivo(sin_red, tmp_path, "pc")
    with pytest.raises(httpx.ConnectError):
        storage._folder_id("")
    assert storage._folders == {}

    assert storage._folder_id("") == _carpetas(fake)[0]
    assert len(_carpetas(fake)) == 1


def test_si_el_listado_aun_no_trae_la_recien_creada_se_usa_igual(tmp_path):
    fake = FakeDrive()

    def atrasado(request):
        if _es_busqueda(request, "Spitifo"):
            return httpx.Response(200, json={"files": []})
        return fake(request)

    elegida = _dispositivo(atrasado, tmp_path, "pc")._folder_id("")

    assert _carpetas(fake) == [elegida]
