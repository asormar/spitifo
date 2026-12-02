"""X20: esperando la red, la cola no reescribe su JSON en cada comprobacion."""
from __future__ import annotations

import asyncio
import os
import time

import pytest

from backend.app import downloads as d
from backend.app import ytdlp_source as ys
from tests.test_cola_descargas import _vaciar_pool_de_storage, spec


@pytest.fixture
def escrituras(monkeypatch):
    """Cuenta los reemplazos atomicos del JSON de la cola."""
    cuenta = {"n": 0}
    real = os.replace

    def contar(src, dst):
        if os.path.basename(str(dst)) == "downloads-queue.json":
            cuenta["n"] += 1
        return real(src, dst)

    monkeypatch.setattr(d.os, "replace", contar)
    return cuenta


@pytest.mark.parametrize("fase,red", [
    ("waiting_wifi", dict(type="cellular", online=True, wifi_only=True)),
    ("waiting_network", dict(type="wifi", online=False)),
    ("waiting_roaming", dict(type="roaming", online=True, roaming_allowed=False)),
])
def test_esperar_la_red_no_reescribe_el_json(monkeypatch, escrituras, fase, red):
    """Dos descargas esperando: tras llegar a la fase, la espera no escribe."""
    monkeypatch.setenv("SPITIFO_PLATFORM", "android")
    monkeypatch.setattr(d, "NETWORK_CHECK_S", float(os.getenv("X20_CHECK_S", "0.01")))
    ventana = float(os.getenv("X20_WINDOW_S", "0.5"))
    d.reset_for_tests()
    _vaciar_pool_de_storage()
    bajadas: list[str] = []

    async def falso(self, track, fmt, **kw):
        bajadas.append(kw["job_id"])
        return {"key": None, "filename": "x.mp3"}

    monkeypatch.setattr(ys.YtDlpSource, "download", falso)

    async def correr():
        ids = [x["id"] for x in d.enqueue([spec("Uno"), spec("Dos")])]
        d.set_network(**red)

        async def hasta_fase():
            while not all(d.get_item(i)["phase"] == fase for i in ids):
                await asyncio.sleep(0.005)

        await asyncio.wait_for(hasta_fase(), 5)
        await asyncio.get_running_loop().run_in_executor(None, _vaciar_pool_de_storage)
        antes = escrituras["n"]
        t0 = time.perf_counter()
        await asyncio.sleep(ventana)
        await asyncio.get_running_loop().run_in_executor(None, _vaciar_pool_de_storage)
        espera = time.perf_counter() - t0
        extra = escrituras["n"] - antes
        print(f"\nX20 {fase}: {extra} escrituras en {espera:.2f}s "
              f"= {extra / espera * 60:.0f}/min")
        assert extra == 0
        assert bajadas == []
        # Al cambiar la red, la espera sigue funcionando: baja y termina.
        d.set_network(type="wifi", online=True, wifi_only=False,
                      roaming_allowed=True)
        for i in ids:
            assert await d.wait_item(i, timeout=5)

    asyncio.run(correr())
    assert sorted(bajadas)
