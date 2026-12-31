"""`append_listens` sobre Drive: viajes en serie y fallos a medias.

Todo offline: `DriveStorage` contra `FakeDrive`, con copia local de los
archivos chicos como en el telefono.
"""
from __future__ import annotations

import json
import subprocess
import sys
import threading
import time
from pathlib import Path

import httpx
import pytest
from fake_drive import FakeDrive

from backend.app.cloud import base
from backend.app.cloud.drive import DriveStorage
from backend.app.cloud.snapshot import SmallFileSnapshot
from backend.app.cloud.tokens import new_account_epoch
from backend.app.listens import PendingListens, event_id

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
    """El POST y, enseguida, la subida que haria el temporizador."""
    now = now or max(e["t"] for e in events)
    accepted = storage.append_listens(list(events), now=now)
    storage.flush_listens(now=now)
    return accepted


class _Timer:
    """`threading.Timer` sin hilo: el test decide cuando dispara."""

    armed: list["_Timer"] = []

    def __init__(self, delay, run) -> None:
        self.delay, self.run, self.cancelled = delay, run, False

    def start(self) -> None:
        _Timer.armed.append(self)

    def cancel(self) -> None:
        self.cancelled = True

    @classmethod
    def next(cls) -> "_Timer | None":
        return next((t for t in reversed(cls.armed) if not t.cancelled), None)


@pytest.fixture(autouse=True)
def _sin_temporizadores(monkeypatch):
    _Timer.armed = []
    monkeypatch.setattr(base.CloudStorage, "_listens_new_timer", _Timer,
                        raising=False)


def _uploads(net: _Net) -> int:
    return sum(1 for _method, url in net.fake.calls if "/upload/" in str(url))


# --------------------------------------------------------------- viajes
def test_un_append_tipico_son_dos_viajes_en_serie(tmp_path):
    net = _Net()
    storage = _storage(net, tmp_path)
    _append(storage, _event(T0))

    net.delay, net.rounds = 0.2, 0
    net.fake.reset_calls()
    _append(storage, _event(T0 + 10))

    # La cuenta, el listado y las dos subidas; ninguna descarga (la copia local
    # sirve).
    assert len(net.fake.calls) == 4
    assert net.rounds == 3


def test_con_la_copia_invalidada_son_tres_viajes(tmp_path):
    net = _Net()
    storage = _storage(net, tmp_path)
    _append(storage, _event(T0))
    for file in net.fake.files.values():
        if file["name"] in (FEB, AGG):
            file["version"] += 1            # la copia local ya no sirve

    net.delay, net.rounds = 0.2, 0
    _append(storage, _event(T0 + 10))

    assert net.rounds == 4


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
    assert _plays(storage) == 2             # lo pendiente se ve en este equipo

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
    assert _times(net) == [T0, T0 + 10, T0 + 20]    # sale del diario local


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


# ---------------------------------------------------------- subida agrupada
def test_diez_canciones_no_son_veinte_subidas(tmp_path):
    net = _Net()
    storage = _storage(net, tmp_path)
    storage.append_listens([_event(T0)])
    net.fake.reset_calls()

    for i in range(1, 11):
        storage.append_listens([_event(T0 + i)])

    uploads = sum(1 for _m, url in net.fake.calls if "/upload/" in str(url))
    assert uploads <= 2
    assert _plays(storage) == 11


def _play(storage, *events) -> int:
    """Solo el POST."""
    return storage.append_listens(list(events))


def _remote_plays(net: _Net, tmp_path) -> int:
    """Lo que ve OTRO dispositivo: solo lo que ya subio."""
    return _plays(_storage(net, tmp_path / "otro", "dev9"))


def _pending(storage) -> list[int]:
    return [e["t"] for _lib, e in storage._listens_log.read()]


def test_una_sesion_no_resube_el_agregado_en_cada_cancion(tmp_path):
    net = _Net()
    storage = _storage(net, tmp_path)
    _append(storage, _event(T0))
    net.fake.reset_calls()

    for i in range(1, base.LISTENS_FLUSH_EVERY + 1):
        _play(storage, _event(T0 + i))
        if i < base.LISTENS_FLUSH_EVERY:
            assert _Timer.next().delay > 0
    assert net.fake.calls == []                     # anotar no toca la red
    assert _plays(storage) == 1 + base.LISTENS_FLUSH_EVERY  # y aqui ya se ve
    assert _Timer.next().delay == 0

    _Timer.next().run()

    assert _uploads(net) == 2                       # un mes y un agregado
    assert _pending(storage) == []
    assert _remote_plays(net, tmp_path) == 1 + base.LISTENS_FLUSH_EVERY


def test_sube_solo_al_acabar_la_sesion_o_al_cumplir_la_edad(tmp_path):
    now = [float(T0)]
    net = _Net()
    storage = _storage(net, tmp_path)
    storage._clock = lambda: now[0]
    _play(storage, _event(T0))
    assert _Timer.next().delay == base.LISTENS_IDLE_S

    now[0] = T0 + base.LISTENS_MAX_AGE_S - 30
    _play(storage, _event(T0 + 1))
    assert _Timer.next().delay == 30


def test_app_muerta_antes_de_subir_sube_al_volver(tmp_path):
    net = _Net()
    _play(_storage(net, tmp_path), _event(T0), _event(T0 + 1))
    assert net.live(FEB) == []

    again = _storage(net, tmp_path)                 # otro proceso
    assert _Timer.next().delay == base.LISTENS_START_S
    assert _plays(again) == 2
    _Timer.next().run()

    assert _times(net) == [T0, T0 + 1]
    assert _plays(again) == 2
    assert _pending(again) == []


@pytest.mark.parametrize("broken", [[], [FEB], [AGG]])
def test_app_muerta_a_mitad_de_la_subida_no_pierde_ni_duplica(
        tmp_path, broken, monkeypatch):
    net = _Net()
    storage = _storage(net, tmp_path)
    _append(storage, _event(T0))
    _play(storage, _event(T0 + 1))
    # Se corta con lo subido a medias (o entero) y el diario sin vaciar.
    net.fail = set(broken)
    with monkeypatch.context() as m:
        m.setattr(storage._listens_log, "remove", lambda *_: None)
        if broken:
            with pytest.raises(httpx.HTTPStatusError):
                storage.flush_listens()
        else:
            storage.flush_listens()
    net.fail = set()

    again = _storage(net, tmp_path)
    assert _plays(again) == 2
    again.flush_listens()

    assert _plays(again) == 2
    assert _remote_plays(net, tmp_path) == 2
    assert _times(net) == [T0, T0 + 1]


def test_sin_red_durante_dias_y_luego_con_red(tmp_path):
    net = _Net()
    _append(_storage(net, tmp_path), _event(T0))

    class _Offline:
        def __call__(self, request):
            raise httpx.ConnectError("sin red", request=request)

    offline = _storage(_Offline(), tmp_path)        # arranca sin red
    for i in range(1, 4):
        assert _play(offline, _event(T0 + i * MONTH)) == 1
    waits = []
    for _ in range(8):
        _Timer.next().run()
        waits.append(_Timer.next().delay)
    assert waits == sorted(waits)
    assert waits[0] == base.LISTENS_RETRY_S
    assert waits[-1] == base.LISTENS_RETRY_MAX_S
    assert len(_pending(offline)) == 3

    online = _storage(net, tmp_path)
    online.flush_listens(now=T0 + 3 * MONTH)

    assert _plays(online) == 4                      # cuatro meses distintos
    assert _remote_plays(net, tmp_path) == 4


def test_pendientes_de_meses_que_ya_se_pliegan(tmp_path):
    net = _Net()
    storage = _storage(net, tmp_path)
    later = T0 + 20 * MONTH
    _play(storage, _event(T0), _event(later))
    storage.flush_listens(now=later)

    assert net.live(FEB) == []                      # contado y plegado
    assert _plays(storage) == 2


def test_reenviar_el_post_no_cuenta_dos_veces(tmp_path):
    net = _Net()
    storage = _storage(net, tmp_path)
    _play(storage, _event(T0))
    _play(storage, _event(T0))
    assert _plays(storage) == 1
    storage.flush_listens()
    _play(storage, _event(T0))                      # ya subido
    assert _plays(storage) == 1
    storage.flush_listens()
    assert _plays(storage) == 1


def test_linea_cortada_en_el_diario(tmp_path):
    net = _Net()
    storage = _storage(net, tmp_path)
    _play(storage, _event(T0))
    with open(storage._listens_log.path, "ab") as f:
        f.write(b'{"v": 1, "mark": "x", "e": {"t"')
    _play(storage, _event(T0 + 1))
    storage.flush_listens()

    assert _times(net) == [T0, T0 + 1]


def test_disco_lleno_sube_en_el_acto(tmp_path, monkeypatch):
    net = _Net()
    storage = _storage(net, tmp_path)

    def full(*_):
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(storage._listens_log, "append", full)
    assert _play(storage, _event(T0)) == 1
    assert _times(net) == [T0]

    net.fail = {AGG}                                # y si tampoco hay red...
    with pytest.raises(httpx.HTTPStatusError):
        _play(storage, _event(T0 + 1))              # ...el cliente reintenta


def test_disco_lleno_al_vaciar_el_diario_no_recuenta(tmp_path, monkeypatch):
    net = _Net()
    storage = _storage(net, tmp_path)
    _play(storage, _event(T0))

    def full(*_):
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(storage._listens_log, "remove", full)
    storage.flush_listens()
    storage.flush_listens()

    assert _plays(storage) == 1
    assert _times(net) == [T0]


def test_al_apagar_o_cambiar_de_almacenamiento_sube_lo_pendiente(tmp_path):
    net = _Net()
    storage = _storage(net, tmp_path)
    _play(storage, _event(T0))

    storage.flush_all()

    assert _times(net) == [T0]
    net.fake.reset_calls()
    storage.flush_all()                             # sin pendientes, sin red
    assert net.fake.calls == []


def test_un_adapter_retirado_anota_pero_no_sube(tmp_path):
    net = _Net()
    storage = _storage(net, tmp_path)
    _play(storage, _event(T0))
    timer = _Timer.next()
    storage.retire()
    _play(storage, _event(T0 + 1))
    assert timer.cancelled
    timer.run()                                     # ya habia disparado

    assert net.live(FEB) == []
    assert _pending(storage) == [T0, T0 + 1]


class _Accounts:
    """Dos cuentas de Drive: el token dice a cual va cada request."""

    def __init__(self) -> None:
        self.drives = {"a": _Net(), "b": _Net()}
        self.drives["b"].fake = FakeDrive("b-")
        self.account = "a"
        self.offline = False

    def access_token(self) -> str:
        return self.account

    def invalidate(self) -> None:
        pass

    def __call__(self, request):
        if self.offline:
            raise httpx.ConnectError("sin red", request=request)
        return self.drives[request.headers["Authorization"][-1]](request)

    def connect(self, account: str) -> None:
        """Como la app al iniciar sesion: cambia la marca."""
        new_account_epoch()
        self.account = account

    def storage(self, path):
        return DriveStorage(
            self, httpx.Client(transport=httpx.MockTransport(self)), D1,
            sleep=lambda _s: None, journal_dir=path,
            snapshot=SmallFileSnapshot(path / "snap"))


def test_cambiar_de_cuenta_y_arrancar_sin_red_no_las_mezcla(tmp_path):
    cuentas = _Accounts()
    _append(cuentas.storage(tmp_path), _event(T0))  # "a" deja su carpeta
    _play(cuentas.storage(tmp_path), _event(T0 + 1))

    cuentas.connect("b")
    cuentas.offline = True                  # antes de listar su carpeta
    _play(cuentas.storage(tmp_path), _event(T0 + 100))
    cuentas.offline = False
    other = cuentas.storage(tmp_path)
    assert _plays(other) == 1               # la suya, no las de "a"
    other.flush_listens()

    assert _times(cuentas.drives["b"]) == [T0 + 100]
    assert _times(cuentas.drives["a"]) == [T0]
    assert _pending(other) == [T0 + 1]

    cuentas.connect("a")                    # vuelve la primera
    back = cuentas.storage(tmp_path)
    back.flush_listens()
    assert _times(cuentas.drives["a"]) == [T0, T0 + 1]
    assert _pending(back) == []


def test_sin_poder_probar_de_quien_son_se_quedan_en_disco(tmp_path):
    cuentas = _Accounts()
    cuentas.connect("b")
    cuentas.offline = True                  # nunca llego a saberse la cuenta
    _play(cuentas.storage(tmp_path), _event(T0))
    cuentas.connect("a")
    cuentas.offline = False

    other = cuentas.storage(tmp_path)
    other.flush_listens()

    assert cuentas.drives["a"].live(FEB) == []
    assert cuentas.drives["b"].live(FEB) == []
    assert _plays(other) == 0
    assert _pending(other) == [T0]


def test_el_token_de_otra_cuenta_sin_cambio_de_marca_no_sube(tmp_path):
    cuentas = _Accounts()
    storage = cuentas.storage(tmp_path)
    _play(storage, _event(T0))
    cuentas.account = "b"

    storage.flush_listens()

    assert cuentas.drives["b"].live(FEB) == []
    assert _pending(storage) == [T0]


@pytest.mark.parametrize("restart", [True, False])
def test_carpeta_borrada_del_todo_sube_a_la_nueva(tmp_path, restart):
    net = _Net()
    storage = _storage(net, tmp_path)
    _append(storage, _event(T0))
    _play(storage, _event(T0 + 1))
    old = storage._library_id()
    net.fake.files.clear()                  # tambien vaciada la papelera

    if restart:
        storage = _storage(net, tmp_path)
    try:
        storage.flush_listens()
    except (httpx.HTTPError, base.LibraryChanged):
        storage.flush_listens()             # el reintento del temporizador

    assert storage._library_id() != old
    assert _times(net) == [T0 + 1]
    assert _pending(storage) == []


def test_si_drive_no_da_el_id_de_cuenta_sube_lo_de_esta_sesion(tmp_path):
    net = _Net()

    def sin_about(request):
        if request.url.path == "/drive/v3/about":
            return httpx.Response(403, json={"error": {"message": "x"}})
        return net(request)

    storage = _storage(sin_about, tmp_path)
    _play(storage, _event(T0))
    storage.flush_listens()

    assert _times(net) == [T0]
    assert _pending(storage) == []


def test_un_aviso_de_pausa_sube_lo_pendiente(tmp_path):
    net = _Net()
    storage = _storage(net, tmp_path)
    assert storage.append_listens([]) == 0
    assert _Timer.next() is None and net.fake.calls == []
    _play(storage, _event(T0))

    assert storage.append_listens([]) == 0
    assert _Timer.next().delay == 0
    _Timer.next().run()

    assert _times(net) == [T0]


def test_dos_dispositivos_con_pendientes(tmp_path):
    net = _Net()
    one = _storage(net, tmp_path / "a", D1)
    two = _storage(net, tmp_path / "b", "dev2")
    _append(one, _event(T0))
    _append(two, _event(T0 + 1))
    _play(one, _event(T0 + 2))
    _play(two, _event(T0 + 3))
    assert _plays(one) == 3                         # lo suyo y lo ya subido
    one.flush_listens()
    two.flush_listens()

    assert _plays(one) == 4
    assert _plays(two) == 4


# ------------------------------------------ Drive real distinto del de pruebas
ABOUT = "/drive/v3/about"


def _error(status: int, reason: str = "x"):
    return httpx.Response(status, json={"error": {
        "message": reason, "errors": [{"reason": reason}]}})


def _timeout(request):
    raise httpx.ReadTimeout("lento", request=request)


def _with_about(net: _Net, answer, on: list | None = None):
    """`net`, pero `about.get` contesta lo que diga `answer`."""
    def transport(request):
        if request.url.path == ABOUT and (on is None or on[0]):
            return answer(request)
        return net(request)
    return transport


@pytest.mark.parametrize("answer", [
    lambda r: _error(403, "insufficientPermissions"),
    lambda r: _error(403, "userRateLimitExceeded"),
    lambda r: _error(404),
    lambda r: _error(429),
    lambda r: _error(500),
    lambda r: _error(503),
    lambda r: httpx.Response(200, content=b"<html>portal</html>"),
    lambda r: httpx.Response(200, content=b""),
    lambda r: httpx.Response(200, json=[]),
    lambda r: httpx.Response(200, json={}),
    lambda r: httpx.Response(200, json={"user": "x"}),
    lambda r: httpx.Response(200, json={"user": {}}),
    lambda r: httpx.Response(200, json={"user": {"permissionId": 7}}),
    _timeout,
], ids=["403-scope", "403-rate", "404", "429", "500", "503", "html", "empty",
        "list", "no-user", "user-str", "no-id", "id-int", "timeout"])
def test_about_raro_sube_una_vez_lo_de_esta_sesion(tmp_path, answer):
    net = _Net()
    storage = _storage(_with_about(net, answer), tmp_path)
    _play(storage, _event(T0))

    storage.flush_listens()
    storage.flush_listens()

    assert _times(net) == [T0]
    assert _plays(storage) == 1
    assert _pending(storage) == []
    assert storage._listens_log.owners() == {}


def test_about_401_no_sube_y_reintenta(tmp_path):
    net, caido = _Net(), [True]
    storage = _storage(_with_about(net, lambda r: _error(401), caido), tmp_path)
    _play(storage, _event(T0))

    with pytest.raises(httpx.HTTPStatusError):
        storage.flush_listens()
    assert net.live(FEB) == [] and _pending(storage) == [T0]

    caido[0] = False
    storage.flush_listens()
    assert _times(net) == [T0]


def test_con_about_caido_lo_de_otra_sesion_espera_y_sube_despues(tmp_path):
    net, caido = _Net(), [False]
    transport = _with_about(net, lambda r: _error(503), caido)
    _play(_storage(transport, tmp_path), _event(T0))  # ya se sabe la cuenta
    new_account_epoch()                             # reconecta la misma
    caido[0] = True
    storage = _storage(transport, tmp_path)
    _play(storage, _event(T0 + 1))
    storage.flush_listens()
    assert _times(net) == [T0 + 1]
    assert _pending(storage) == [T0]

    caido[0] = False
    storage.flush_listens()
    assert _times(net) == [T0, T0 + 1]
    assert _plays(storage) == 2
    assert _pending(storage) == []


def test_si_la_cuenta_cambia_mientras_contesta_about_no_se_anota(tmp_path):
    net = _Net()

    def cambia(request):
        new_account_epoch()
        return net(request)

    storage = _storage(_with_about(net, cambia), tmp_path)
    _play(storage, _event(T0))

    assert storage._listens_log.owners() == {}
    assert _pending(storage) == [T0]


def test_un_listado_atrasado_no_duplica_archivos_ni_escuchas(tmp_path):
    net = _Net()
    storage = _storage(net, tmp_path)
    _append(storage, _event(T0))
    listing = storage._list_small_files
    storage._list_small_files = lambda prefixes: [
        rf for rf in listing(prefixes) if rf.name not in (FEB, AGG)]

    _append(storage, _event(T0 + 1))
    _append(storage, _event(T0 + 2))

    assert _times(net) == [T0, T0 + 1, T0 + 2]      # un solo archivo del mes
    assert len(net.live(AGG)) == 1
    del storage._list_small_files
    assert _plays(storage) == 3


def test_lineas_de_una_version_nueva_no_se_borran(tmp_path):
    net = _Net()
    storage = _storage(net, tmp_path)
    futuras = [b'{"v": 2, "mark": "x", "e": {"nuevo": 1}}',
               b'{"v": 1, "mark": "x", "e": {"r": "queue"}}']
    _play(storage, _event(T0))
    with open(storage._listens_log.path, "ab") as f:
        f.write(b"\x00" * 64 + b"\n\xff\xfe\n7\n" + b"\n".join(futuras))
    _play(storage, _event(T0 + 1))
    storage.flush_listens()

    assert _times(net) == [T0, T0 + 1]
    assert storage._listens_log.path.read_bytes().splitlines() == futuras


def test_un_reloj_atrasado_no_deja_las_subidas_paradas(tmp_path):
    net = _Net()
    storage = _storage(net, tmp_path)
    now = [1_000_000.0]
    storage._clock = lambda: now[0]
    net.fail = {AGG}
    _play(storage, _event(T0))
    _Timer.next().run()                             # falla: espera un minuto
    now[0] -= 30 * 86400

    storage.append_listens([])

    assert _Timer.next().delay == base.LISTENS_RETRY_MAX_S


def test_sin_archivo_de_candado_se_sigue_anotando(tmp_path):
    net = _Net()
    storage = _storage(net, tmp_path)
    storage._listens_log._lock_path.mkdir(parents=True)  # no se puede abrir
    storage._listens_log.flush_lock_path.mkdir()
    _play(storage, _event(T0))
    storage.flush_listens()

    assert _times(net) == [T0]


_OTRO_PROCESO = """
import sys
from backend.app.listens import PendingListens
log = PendingListens(sys.argv[1])
for t in range(300):
    log.append("otro", [{"t": t, "k": "A/A - B.mp3", "d": 1, "l": 1, "p": 1,
                         "r": "end", "o": "play", "dev": "d"}])
"""


def test_dos_procesos_sobre_el_mismo_diario_no_pierden_lineas(tmp_path):
    journal = PendingListens(tmp_path / "pending.jsonl")
    mine = [{**_event(t), "dev": D1} for t in range(T0, T0 + 50)]
    other = subprocess.Popen(
        [sys.executable, "-c", _OTRO_PROCESO, str(journal.path)],
        cwd=Path(__file__).resolve().parents[1])
    while other.poll() is None:                     # reescribe mientras anota
        journal.append("yo", mine[:1])
        journal.remove({"yo"}, {event_id(mine[0])})

    assert other.returncode == 0
    assert [e["t"] for _, e in journal.read()] == list(range(300))
