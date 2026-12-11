"""Busquedas que no son de modo Musica: la respuesta se guarda 5 minutos.

Repetir la consulta ya no vuelve a lanzar yt-dlp (~1 s); una respuesta vacia
no se guarda, por si fue un fallo pasajero de la fuente.
"""
from __future__ import annotations

from backend.app import main
from backend.app.models import Track


def _fuente(monkeypatch, resultados):
    llamadas = []

    async def falso(q, limit, sources):
        llamadas.append((q, limit, sources))
        return list(resultados)

    monkeypatch.setattr(main, "search_all", falso)
    return llamadas


def _pista():
    return Track(source="archive", source_id="x1", title="Uno", artist="A",
                 audio_url="https://archive.org/x1.mp3")


def test_repetir_la_busqueda_no_vuelve_a_la_fuente(monkeypatch, cliente):
    llamadas = _fuente(monkeypatch, [_pista()])

    a = cliente.get("/api/search?q=Uno&mode=catalog").json()
    b = cliente.get("/api/search?q=%20uno%20&mode=catalog").json()
    assert len(llamadas) == 1
    assert a["results"] == b["results"]


def test_una_respuesta_vacia_no_se_guarda(monkeypatch, cliente):
    llamadas = _fuente(monkeypatch, [])
    cliente.get("/api/search?q=nada&mode=catalog")
    cliente.get("/api/search?q=nada&mode=catalog")
    assert len(llamadas) == 2


def test_caduca_a_los_cinco_minutos(monkeypatch, cliente):
    reloj = [1000.0]
    monkeypatch.setattr(main, "_breaker_clock", lambda: reloj[0])
    llamadas = _fuente(monkeypatch, [_pista()])
    cliente.get("/api/search?q=Uno&mode=catalog")
    reloj[0] += main._SEARCH_ALL_TTL_S
    cliente.get("/api/search?q=Uno&mode=catalog")
    assert len(llamadas) == 2
