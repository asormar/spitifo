"""La limpieza de carpetas temporales de la suite (conftest, seccion 2c).

Las ejecuciones cortadas dejan `spitifo-tests-*` en %TEMP%; al arrancar se
borran solo las de mas de un dia, y nada que no lleve el prefijo. Todo pasa en
un directorio de `tmp_path`, nunca en el %TEMP% real.
"""
from __future__ import annotations

import os
import stat
import time

from conftest import (EDAD_SOBRANTES, LIBRARY_TEMPORAL, DATOS_TEMPORALES,
                      TEMP_DEL_SISTEMA, borrar_carpeta, borrar_sobrantes)

HACE_DOS_DIAS = time.time() - 2 * 24 * 3600


def _envejecer(ruta) -> None:
    os.utime(ruta, (HACE_DOS_DIAS, HACE_DOS_DIAS))


def test_borra_solo_las_viejas_con_el_prefijo(tmp_path):
    base = tmp_path / "temp"
    base.mkdir()

    vieja = base / "spitifo-tests-abc123"
    (vieja / "sub").mkdir(parents=True)
    (vieja / "sub" / "journal.jsonl").write_text("x", encoding="utf-8")
    solo_lectura = vieja / "solo-lectura.json"
    solo_lectura.write_text("{}", encoding="utf-8")
    os.chmod(solo_lectura, stat.S_IREAD)
    vieja_datos = base / "spitifo-tests-data-def456"
    vieja_datos.mkdir()
    for carpeta in (vieja, vieja_datos):
        _envejecer(carpeta)

    nueva = base / "spitifo-tests-viva"  # otra ejecucion en marcha
    nueva.mkdir()
    ajena = base / "otra-app-tmp"
    ajena.mkdir()
    _envejecer(ajena)
    casi = base / "spitifo-cache"  # parecido, pero sin el prefijo exacto
    casi.mkdir()
    _envejecer(casi)
    archivo = base / "spitifo-tests-archivo.txt"  # no es carpeta
    archivo.write_text("x", encoding="utf-8")
    _envejecer(archivo)

    borradas, fallos = borrar_sobrantes(base)

    assert fallos == []
    assert sorted(borradas) == sorted([vieja, vieja_datos])
    assert not vieja.exists() and not vieja_datos.exists()
    assert nueva.is_dir() and ajena.is_dir() and casi.is_dir()
    assert archivo.is_file()


def test_respeta_las_excluidas_aunque_sean_viejas(tmp_path):
    propia = tmp_path / "spitifo-tests-propia"
    propia.mkdir()
    _envejecer(propia)

    borradas, fallos = borrar_sobrantes(tmp_path, excluir=(propia,))

    assert (borradas, fallos) == ([], [])
    assert propia.is_dir()


def test_el_umbral_es_la_edad(tmp_path):
    carpeta = tmp_path / "spitifo-tests-x"
    carpeta.mkdir()
    mtime = carpeta.stat().st_mtime

    assert borrar_sobrantes(tmp_path, ahora=mtime + EDAD_SOBRANTES) == ([], [])
    assert borrar_sobrantes(tmp_path, ahora=mtime + EDAD_SOBRANTES + 1) == (
        [carpeta], [])


def test_borrar_carpeta_quita_solo_lectura(tmp_path):
    carpeta = tmp_path / "c"
    (carpeta / "d").mkdir(parents=True)
    ro = carpeta / "d" / "ro.bin"
    ro.write_bytes(b"x")
    os.chmod(ro, stat.S_IREAD)

    assert borrar_carpeta(carpeta) is None
    assert not carpeta.exists()
    assert borrar_carpeta(carpeta) is None  # ya no existe: no es un error


def test_las_carpetas_de_la_sesion_van_al_temp_del_sistema():
    # Lo que `pytest_sessionstart` barre es justo donde se crean, y las de la
    # sesion en curso llevan el prefijo (si no, quedarian fuera del barrido).
    for carpeta in (LIBRARY_TEMPORAL, DATOS_TEMPORALES):
        assert carpeta.parent == TEMP_DEL_SISTEMA
        assert carpeta.name.startswith("spitifo-tests-")
