"""`append_listens` sobre Drive: viajes en serie y fallos a medias.

Todo offline: `DriveStorage` contra `FakeDrive`, con copia local de los
archivos chicos como en el telefono.
"""
from __future__ import annotations

import json
import threading
import time

import httpx
import pytest
from fake_drive import FakeDrive

from backend.app.cloud.drive import DriveStorage
from backend.app.cloud.snapshot import SmallFileSnapshot

T0 = 1_771_000_000          # 2026-02
MONTH = 31 * 86400
D1 = "dev1"
KEY = "A/A - Uno.mp3"
AGG = f"listenagg-{D1}.json"
FEB = f"listens-{D1}-2026-02.json"


class _Tokens:
    def access_token(self) -> str:
        return "test-token"

    def invalidate(self) -> None:
        pass


class _Net:
    """`FakeDrive` con latencia, cuenta de viajes en serie y subidas que fallan."""

    def __init__(self, delay: float = 0.0) -> None:
        self.fake = FakeDrive()
        self.delay = delay
        self.fail: set[str] = set()     # nombres cuya subida da error
        self.fail_deletes = False
        self.rounds = 0
        self._lock = threading.Lock()

    def __call__(self, request: httpx.Request) -> httpx.Response:
        with self._lock:
            # Una ronda mas que lo ultimo TERMINADO cuando esta arranca.
            depth = self.rounds + 1
        time.sleep(self.delay)
        name = self._upload_name(request)
        if name in self.fail:
            response = httpx.Response(400, json={"error": {"message": "x"}})
        elif self.fail_deletes and b'"trashed"' in request.content:
            response = httpx.Response(400, json={"error": {"message": "x"}})
        else:
            response = self.fake(request)
        with self._lock:
            self.rounds = max(self.rounds, depth)
        return response

    def _upload_name(self, request: httpx.Request) -> str:
        path = request.url.path
        if path.startswith("/upload/drive/v3/files/"):
            return self.fake.files[path.rsplit("/", 1)[-1]]["name"]
        if path == "/upload/drive/v3/files":
            for name in self.fail:
                if f'"{name}"'.encode() in request.content:
                    return name
        return ""

    def live(self, name: str) -> list[dict]:
        return [json.loads(f["data"]) for f in self.fake.files.values()
                if f["name"] == name and not f["trashed"]]


def _storage(net: _Net, snap, device: str = D1) -> DriveStorage:
    client = httpx.Client(transport=httpx.MockTransport(net))
    return DriveStorage(_Tokens(), client, device, sleep=lambda _s: None,
                        snapshot=SmallFileSnapshot(snap / "snap"),
                        journal_dir=snap)


def _event(t: int = T0, key: str = KEY, o: str = "play") -> dict:
    return {"t": t, "k": key, "d": 200_000, "l": 100_000, "p": 100_000,
            "r": "end", "o": o}


def _plays(storage, key: str = KEY) -> int:
    summary = storage.load_listens_summary(now=T0 + 3 * MONTH)
    return summary["tracks"].get(key, {}).get("plays", 0)


def _times(net: _Net, name: str = FEB) -> list[int]:
    (month,) = net.live(name)
    return [e["t"] for e in month["events"]]


def _append(storage, *events, now: int | None = None):
    return storage.append_listens(list(events),
                                  now=now or max(e["t"] for e in events))


# --------------------------------------------------------------- viajes
def test_un_append_tipico_son_dos_viajes_en_serie(tmp_path):
    net = _Net()
    storage = _storage(net, tmp_path)
    _append(storage, _event(T0))

    net.delay, net.rounds = 0.2, 0
    net.fake.reset_calls()
    _append(storage, _event(T0 + 10))

    # Listado y las dos subidas; ninguna descarga (la copia local sirve).
    assert len(net.fake.calls) == 3
    assert net.rounds == 2


def test_con_la_copia_invalidada_son_tres_viajes(tmp_path):
    net = _Net()
    storage = _storage(net, tmp_path)
    _append(storage, _event(T0))
    for file in net.fake.files.values():
        if file["name"] in (FEB, AGG):
            file["version"] += 1            # la copia local ya no sirve

    net.delay, net.rounds = 0.2, 0
    _append(storage, _event(T0 + 10))

    assert net.rounds == 3


# ------------------------------------------------------- fallos a medias
@pytest.mark.parametrize("broken", [[FEB], [AGG], [FEB, AGG]])
@pytest.mark.parametrize("first_use", [False, True])
def test_reintentar_tras_un_fallo_no_pierde_ni_duplica(tmp_path, broken,
                                                       first_use):
    net = _Net()
    storage = _storage(net, tmp_path)
    before = [] if first_use else [_event(T0)]
    if before:
        _append(storage, *before)

    net.fail = set(broken)
    with pytest.raises(httpx.HTTPStatusError):
        _append(storage, _event(T0 + 10))

    net.fail = set()
    # El cliente reenvia el lote junto con lo que se junto despues.
    _append(storage, _event(T0 + 10), _event(T0 + 20))

    expected = [e["t"] for e in before] + [T0 + 10, T0 + 20]
    assert _times(net) == expected
    assert _plays(storage) == len(expected)


@pytest.mark.parametrize("broken", [FEB, AGG])
def test_fallos_repetidos_del_mismo_archivo(tmp_path, broken):
    net = _Net()
    storage = _storage(net, tmp_path)
    _append(storage, _event(T0))

    net.fail = {broken}
    batch = []
    for i in (1, 2, 3):
        batch.append(_event(T0 + i))
        with pytest.raises(httpx.HTTPStatusError):
            _append(storage, *batch)
    net.fail = set()
    _append(storage, *batch)

    assert _times(net) == [T0, T0 + 1, T0 + 2, T0 + 3]
    assert _plays(storage) == 4


@pytest.mark.parametrize("first, second", [(FEB, AGG), (AGG, FEB)])
def test_fallos_alternados(tmp_path, first, second):
    net = _Net()
    storage = _storage(net, tmp_path)
    _append(storage, _event(T0))
    batch = [_event(T0 + 1)]
    for broken in (first, second, first):
        net.fail = {broken}
        with pytest.raises(httpx.HTTPStatusError):
            _append(storage, *batch)
        batch.append(_event(batch[-1]["t"] + 1))
    net.fail = set()
    _append(storage, *batch)

    assert _times(net) == [T0] + [e["t"] for e in batch]
    assert _plays(storage) == 1 + len(batch)


def test_el_agregado_desfasado_se_corrige_aunque_no_haya_reintento(tmp_path):
    net = _Net()
    storage = _storage(net, tmp_path)
    _append(storage, _event(T0))
    net.fail = {AGG}
    with pytest.raises(httpx.HTTPStatusError):
        _append(storage, _event(T0 + 10))
    net.fail = set()
    assert _plays(storage) == 1

    # Se cerro la app: el lote perdido no vuelve. Otro proceso sigue.
    again = _storage(net, tmp_path)
    _append(again, _event(T0 + 20))

    assert _plays(again) == 3
    _append(again, _event(T0 + 30))
    assert _plays(again) == 4


def test_el_agregado_desfasado_se_corrige_en_el_mes_siguiente(tmp_path):
    net = _Net()
    storage = _storage(net, tmp_path)
    _append(storage, _event(T0))
    net.fail = {AGG}
    with pytest.raises(httpx.HTTPStatusError):
        _append(storage, _event(T0 + 10))
    net.fail = set()

    _append(storage, _event(T0 + MONTH))
    assert _plays(storage) == 3
    # Volver a tocar el mes viejo no recuenta nada.
    _append(storage, _event(T0 + 20), now=T0 + MONTH)
    _append(storage, _event(T0 + MONTH + 1))
    assert _plays(storage) == 5


def test_meses_viejos_no_se_recuentan(tmp_path):
    net = _Net()
    storage = _storage(net, tmp_path)
    sent = []
    for i in (0, 1, 2, 3, 0, 1, 2, 3):
        sent.append(_event(T0 + i * MONTH + len(sent)))
        _append(storage, sent[-1], now=T0 + 3 * MONTH)
    assert _plays(storage) == len(sent)


def test_el_agregado_subido_sin_el_mes_cuenta_aunque_no_vuelva(tmp_path):
    net = _Net()
    storage = _storage(net, tmp_path)
    _append(storage, _event(T0))
    net.fail = {FEB}
    with pytest.raises(httpx.HTTPStatusError):
        _append(storage, _event(T0 + 10))
    net.fail = set()

    _append(storage, _event(T0 + 20))

    assert _plays(storage) == 3
    assert _times(net) == [T0, T0 + 20]     # el mensual queda sin ese evento


def test_reenviar_un_lote_ya_guardado_no_cambia_nada(tmp_path):
    # La respuesta del POST se perdio: el cliente lo manda otra vez.
    net = _Net()
    storage = _storage(net, tmp_path)
    _append(storage, _event(T0), _event(T0 + 10))
    _append(storage, _event(T0), _event(T0 + 10))

    assert _times(net) == [T0, T0 + 10]
    assert _plays(storage) == 2


def test_plegar_sube_el_agregado_antes_de_borrar(tmp_path):
    net = _Net()
    storage = _storage(net, tmp_path)
    _append(storage, _event(T0))
    net.fail = {AGG}
    with pytest.raises(httpx.HTTPStatusError):
        _append(storage, _event(T0 + 10))
    later = T0 + 20 * MONTH
    with pytest.raises(httpx.HTTPStatusError):
        _append(storage, _event(later))
    assert _times(net) == [T0, T0 + 10]     # sin agregado no se borra nada

    net.fail = set()
    _append(storage, _event(later))

    assert net.live(FEB) == []
    assert _plays(storage) == 3


def test_un_borrado_que_falla_no_pierde_el_append_ni_recuenta(tmp_path):
    net = _Net()
    storage = _storage(net, tmp_path)
    _append(storage, _event(T0))
    later = T0 + 20 * MONTH
    net.fail_deletes = True
    assert _append(storage, _event(later)) == 1
    assert _append(storage, _event(later + 1)) == 1
    net.fail_deletes = False
    _append(storage, _event(later + 2))

    assert net.live(FEB) == []
    assert _plays(storage) == 4


# ----------------------------------------------------------- concurrencia
def test_appends_a_la_vez_en_dos_dispositivos(tmp_path):
    net = _Net(delay=0.01)
    one = _storage(net, tmp_path / "a", D1)
    two = _storage(net, tmp_path / "b", "dev2")
    errors: list[Exception] = []
    # La carpeta de la biblioteca ya existe: que no la creen los dos a la vez.
    one.load_listens_summary()
    two.load_listens_summary()

    def run(storage, start: int) -> None:
        try:
            for i in range(start, start + 4):
                _append(storage, _event(T0 + i))
        except Exception as exc:
            errors.append(exc)

    # Dos hilos por dispositivo: el candado serializa los del mismo proceso.
    threads = [threading.Thread(target=run, args=(storage, start))
               for storage, start in ((one, 0), (one, 100),
                                      (two, 200), (two, 300))]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert errors == []
    assert len(_times(net)) == 8
    assert _plays(_storage(net, tmp_path / "c", "dev3")) == 16
