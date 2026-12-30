"""El borrado en disco mira solo las carpetas de las claves, sin recorrer la
biblioteca, y deja en disco lo mismo que mirandola entera."""
from __future__ import annotations

import os
import unicodedata

import pytest

from backend.app.main import _delete_library_files
from backend.app.storage.local import LocalStorage

NFC = unicodedata.normalize("NFC", "Canción")
NFD = unicodedata.normalize("NFD", "Canción")


class _Entero(LocalStorage):
    """El camino de antes: sin `list_near`, se lista toda la biblioteca."""

    list_near = None


def _plantar(root, *keys):
    for key in keys:
        p = root / key
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(b"x")


def _arbol(root):
    return sorted(p.relative_to(root).as_posix() for p in root.rglob("*")
                  if p.is_file() and ".spitifo" not in p.parts)


def test_borrar_no_recorre_la_biblioteca(tmp_path, monkeypatch):
    s = LocalStorage(tmp_path / "lib")
    _plantar(s.root, "A/Tema.mp3", "A/Tema.jpg", "B/Otro.mp3")
    recorridos = []
    real = LocalStorage._scan_files
    monkeypatch.setattr(LocalStorage, "_scan_files",
                        lambda self: recorridos.append(1) or real(self))

    assert _delete_library_files(s, ["A/Tema.mp3"]) == (["A/Tema.mp3"], [])

    assert recorridos == []
    assert _arbol(s.root) == ["B/Otro.mp3"]


def _media(*nombres):
    return [f"{n}{e}" for n in nombres for e in (".mp3", ".jpg", ".s.jpg", ".lrc")]


@pytest.mark.parametrize("disco, borrar", [
    # audio y video comparten portada: queda mientras quede uno
    (_media("A/T") + ["A/T.mp4"], ["A/T.mp3"]),
    (_media("A/T") + ["A/T.mp4"], ["A/T.mp4"]),
    (_media("A/T") + ["A/T.mp4"], ["A/T.mp3", "A/T.mp4"]),
    # varias a la vez, misma carpeta, otras carpetas y la raiz
    (_media("A/T", "A/U", "B/C/V", "W") + ["B/C/V.mp4", "A/U.webm"],
     ["A/T.mp3", "A/U.mp3", "B/C/V.mp3", "W.mp3"]),
    # nombres que solo difieren en mayusculas
    (_media("A/Tema") + ["A/tema.mp4"], ["A/Tema.mp3"]),
    (_media("A/T"), ["a/T.mp3"]),
    # acentos compuestos y descompuestos son archivos distintos
    (_media(f"A/{NFC}", f"A/{NFD}") + [f"A/{NFD}.mp4"], [f"A/{NFC}.mp3"]),
    (_media(f"{NFD}/T") + [f"{NFD}/T.mp4"], [f"{NFD}/T.mp3"]),
    # ya no estaba, con y sin hermano; carpeta que no existe
    (["A/T.jpg", "A/T.mp4"], ["A/T.mp3"]),
    (["A/T.jpg"], ["A/T.mp3"]),
    (_media("A/T"), ["Nada/T.mp3", "A/T.mp3"]),
    # carpeta oculta: el listado no la mira
    (_media(".o/T") + [".o/T.mp4"], [".o/T.mp3"]),
    # una carpeta con nombre de video no es un hermano
    (_media("A/T") + ["A/T.mp4/dentro.txt"], ["A/T.mp3"]),
])
def test_deja_lo_mismo_que_mirando_la_biblioteca_entera(tmp_path, disco, borrar):
    salidas = []
    for clase, nombre in ((_Entero, "antes"), (LocalStorage, "ahora")):
        s = clase(tmp_path / nombre)
        _plantar(s.root, *disco)
        quitadas: list[str] = []
        salidas.append((_delete_library_files(s, borrar, quitadas),
                        quitadas, _arbol(s.root)))
    antes, ahora = salidas
    if borrar == ["a/T.mp3"] and os.path.exists(tmp_path / "ahora" / "a"):
        # Windows: la carpeta pedida con otras mayusculas es la misma.
        assert antes[0][0] == ahora[0][0]
    assert ahora == antes


def test_la_portada_compartida_queda_hasta_que_cae_el_ultimo(tmp_path):
    s = LocalStorage(tmp_path / "lib")
    _plantar(s.root, "A/T.mp3", "A/T.mp4", "A/T.jpg", "A/T.s.jpg")
    _delete_library_files(s, ["A/T.mp3"])
    assert _arbol(s.root) == ["A/T.jpg", "A/T.mp4", "A/T.s.jpg"]
    _delete_library_files(s, ["A/T.mp4"])
    assert _arbol(s.root) == []


@pytest.mark.parametrize("fallo", ["scandir", "entrada"])
def test_si_la_carpeta_no_se_puede_leer_la_portada_se_queda(
        tmp_path, monkeypatch, fallo):
    s = LocalStorage(tmp_path / "lib")
    _plantar(s.root, "A/T.mp3", "A/T.mp4", "A/T.jpg", "B/U.mp3", "B/U.jpg")
    real = os.scandir

    class _Rota:
        name = "T.mp4"

        def is_symlink(self):
            raise PermissionError("sin permiso")

    class _Con:
        def __enter__(self):
            return iter([_Rota()])

        def __exit__(self, *a):
            return False

    def scandir(path):
        if str(path).endswith("A"):
            if fallo == "scandir":
                raise PermissionError("sin permiso")
            return _Con()
        return real(path)

    monkeypatch.setattr(os, "scandir", scandir)
    deleted, failed = _delete_library_files(s, ["A/T.mp3", "B/U.mp3"])
    monkeypatch.undo()

    assert (deleted, failed) == (["A/T.mp3", "B/U.mp3"], [])
    assert _arbol(s.root) == ["A/T.jpg", "A/T.mp4"]


def test_no_mira_fuera_de_la_biblioteca(tmp_path):
    s = LocalStorage(tmp_path / "lib")
    _plantar(tmp_path, "fuera/T.mp3", "fuera/T.jpg")
    deleted, failed = _delete_library_files(s, ["../fuera/T.mp3"])
    assert deleted == [] and [f["key"] for f in failed] == ["../fuera/T.mp3"]
    assert (tmp_path / "fuera" / "T.jpg").exists()
