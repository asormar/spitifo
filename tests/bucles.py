"""Cierra cada cliente httpx en el bucle que lo uso.

La app guarda sus clientes async en globales del modulo. En produccion hay un
solo bucle, pero en la suite conviven varios `TestClient`, cada uno con el suyo
en otro hilo: al salir de uno, su apagado cerraba conexiones abiertas por el de
la sesion (`cliente`). En Windows eso cancela una lectura desde el hilo
equivocado y, si coincide con su final, asyncio levanta `InvalidStateError`
dentro del bucle y lo mata: todo lo que usaba `cliente` despues fallaba con
"This portal is not running".
"""
from __future__ import annotations

import asyncio

import httpx


def instalar(monkeypatch) -> None:
    send, aclose = httpx.AsyncClient.send, httpx.AsyncClient.aclose

    async def _send(self, *args, **kwargs):
        self.__dict__.setdefault("_bucle", asyncio.get_running_loop())
        return await send(self, *args, **kwargs)

    async def _aclose(self):
        bucle = self.__dict__.get("_bucle")
        if bucle in (None, asyncio.get_running_loop()) or not bucle.is_running():
            return await aclose(self)
        await asyncio.wait_for(asyncio.wrap_future(
            asyncio.run_coroutine_threadsafe(aclose(self), bucle)), 10)

    monkeypatch.setattr(httpx.AsyncClient, "send", _send)
    monkeypatch.setattr(httpx.AsyncClient, "aclose", _aclose)
