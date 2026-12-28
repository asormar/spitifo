"""Descarga de audio: stream a disco, tags ID3, conversion opcional con ffmpeg."""
from __future__ import annotations

import asyncio
import hashlib
import logging
import os
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
from dataclasses import replace
from pathlib import Path

from .config import AUDIO_EXTS, IMAGE_EXTS, USER_AGENT, VIDEO_EXTS
from . import downloads, fileinfo, tls
from .executors import run_storage
from .models import Track, safe_name
from .silence import detect_silence, make_record, save_record
from .storage import get_storage

log = logging.getLogger("spitifo.download")

# Carpeta base para los archivos temporales de descarga. En Android la
# biblioteca vive en la carpeta publica Music/Spitifo (FUSE), que rechaza los
# temporales de yt-dlp (.part/.webm): su MIME no es audio. Ademas os.replace
# falla con EXDEV cuando el temporal esta en /data y el destino en /storage.
# Con SPITIFO_TEMP_DIR los temporales viven en la particion privada; sin la
# variable van al directorio temporal del sistema. Cada descarga arma su PROPIA
# subcarpeta ahi adentro (tempfile.mkdtemp) y la borra entera al terminar: el
# .part de una descarga nunca se cruza con el de otra.
# Ver docs/adr/0001-android-embedded-python.md y docs/adr/0002-user-owned-storage.md.
TEMP_DIR = Path(os.getenv("SPITIFO_TEMP_DIR")
                or (Path(tempfile.gettempdir()) / "spitifo"))
TEMP_DIR.mkdir(parents=True, exist_ok=True)

# Codec que corresponde a cada formato pedido. Antes se usaba libmp3lame para
# todo, asi que pedir m4a daba un .m4a con audio MP3 dentro.
#
# `+faststart` mueve el atom `moov` (el indice) al principio del M4A. Sin eso
# ffmpeg lo escribe al FINAL y el reproductor tiene que pedir el final del
# archivo antes de poder empezar a sonar (docs/adr/0002, "Playback speed").
ENCODERS = {
    ".mp3": ["-codec:a", "libmp3lame", "-q:a", "2"],
    ".m4a": ["-codec:a", "aac", "-b:a", "256k", "-movflags", "+faststart"],
}


def _ffmpeg_ok() -> bool:
    return shutil.which("ffmpeg") is not None


async def _download_to(url: str, dest: Path,
                       progress: "asyncio.Queue | None" = None,
                       cancel: threading.Event | None = None,
                       on_progress=None) -> Path:
    """Baja `url` a `dest` trozo a trozo.

    `on_progress(got, total)` avisa por trozo: `total` es el
    Content-Length o None si el servidor no lo manda (progreso desconocido,
    nunca inventado). Si `cancel` se activa, se corta antes de escribir el
    trozo siguiente y queda solo lo que llego. `progress` es la cola de
    aviso antigua, solo para quien la pida.
    """
    import httpx  # perezoso: descargar no es parte del arranque
    timeout = httpx.Timeout(300.0, connect=15.0, read=60.0)
    async with httpx.AsyncClient(timeout=timeout, follow_redirects=True,
                                 headers={"User-Agent": USER_AGENT},
                                 **tls.options()) as c:
        async with c.stream("GET", url) as r:
            r.raise_for_status()
            total = int(r.headers.get("content-length") or 0) or None
            got = 0
            # `f.write` a un thread: en FUSE (Android) o un disco ocupado,
            # escribir 64 KiB no es gratis, y antes corria directo en el
            # event loop una vez por chunk (cientos de veces en un archivo
            # grande).
            with open(dest, "wb") as f:
                _raise_if_cancelled(cancel)
                async for chunk in r.aiter_bytes(65536):
                    _raise_if_cancelled(cancel)
                    await run_storage(f.write, chunk)
                    got += len(chunk)
                    if progress is not None and total:
                        await progress.put((got, total))
                    if on_progress is not None:
                        on_progress(got, total)
    return dest


def _raise_if_cancelled(cancel: threading.Event | None) -> None:
    if cancel is not None and cancel.is_set():
        raise asyncio.CancelledError()


#: Claves que una descarga esta publicando ahora mismo, con la identidad de
#: su pista (`(fuente, id, archivo)`, ver `fileinfo.direct_identity`). La cola
#: baja varias a la vez: sin esto, dos pistas de igual nombre verian las dos la
#: clave libre y la segunda pisaria a la primera. La identidad importa para el
#: reintento de la misma pista: si la clave la tiene SU viejo intento (p. ej.
#: cancelado a media subida), espera a que se libere en vez de ponerse un
#: sufijo que parecia de otra pista. Solo se toca desde el event loop.
_PUBLICANDO: dict[str, tuple] = {}


def _liberar_publicando(key: str, identidad: tuple | None = None) -> None:
    """Suelta la reserva de `key` si sigue siendo de `identidad`."""
    if identidad is None or _PUBLICANDO.get(key) == identidad:
        _PUBLICANDO.pop(key, None)


def _digest_identidad(identidad: tuple) -> str:
    return hashlib.sha1(
        "/".join(str(p) for p in identidad).encode("utf-8")).hexdigest()


def _digests_antiguos(identidad: tuple, identidad_antigua: str | None) -> list[str]:
    """Sufijos cortos que esta pista tuvo ANTES de la identidad por archivo.

    El sufijo viejo era `sha1(f"{fuente}/{source_id or audio_url}")[:6]`: solo
    existio en la descarga directa (archive, jamendo, wikimedia). De la
    identidad actual sale cuando hay `source_id` (y, en Archive, cuando el
    `source_id` guardado ya traia el archivo con barra); el caso sin id lo
    pasa explicito quien llama, que es el unico que conoce la URL entera.
    """
    digests: list[str] = []
    # En Archive, «archive/<item>» lo comparten todas las pistas del item: con
    # el archivo conocido, esa clave podria ser de otra y no se mira.
    de_item = bool(identidad and identidad[0] == "archive"
                   and len(identidad) >= 3 and identidad[2])

    def agregar(texto) -> None:
        if texto is None or (de_item and str(texto).count("/") < 2):
            return
        digest = hashlib.sha1(str(texto).encode("utf-8")).hexdigest()[:6]
        if digest not in digests:
            digests.append(digest)

    if identidad_antigua is not None:
        agregar(identidad_antigua)
    if identidad and len(identidad) >= 2 \
            and identidad[0] in downloads.DIRECT_SOURCES:
        if identidad[1]:
            agregar(f"{identidad[0]}/{identidad[1]}")
        if identidad[0] == "archive" and len(identidad) >= 3 \
                and identidad[1] and identidad[2]:
            agregar("/".join(str(p) for p in identidad))
    return digests


def _clave_con_sufijo(folder: str, stem: str, ext: str, sufijo: str) -> str:
    base = stem
    marca = " (sin audio)"
    if base.endswith(marca):
        # `library_scan` reconoce el sin-audio por el FINAL del stem: el
        # sufijo va antes de la marca para no mentir sobre el archivo.
        base = base[: -len(marca)]
        return f"{folder}/{base} [{sufijo}]{marca}{ext}"
    return f"{folder}/{stem} [{sufijo}]{ext}"


def _token_sufijo(key: str, folder: str, stem: str, ext: str) -> str | None:
    """El `<sufijo>` de una clave formada por `_clave_con_sufijo`, o None.

    Es la misma forma que genera `_clave_con_sufijo` (con la marca «sin
    audio» antes del sufijo): otra cosa con corchetes no es una clave con
    sufijo de este stem.
    """
    marca = " (sin audio)"
    base = stem[: -len(marca)] if stem.endswith(marca) else stem
    prefijo = f"{folder}/{base} ["
    cola = f"]{marca}{ext}" if stem.endswith(marca) else f"]{ext}"
    if not key.startswith(prefijo) or not key.endswith(cola) \
            or len(key) <= len(prefijo) + len(cola):
        return None
    sufijo = key[len(prefijo): len(key) - len(cola)]
    if not sufijo or any(c in sufijo for c in "[]/"):
        return None
    return sufijo


async def _registros_fileinfo(destino) -> dict:
    """Los registros de fileinfo de `destino`, o {} si no se pueden leer.

    Leerlos es trabajo de storage (en Drive puede esperar la relectura de
    los fragmentos), asi que va a `run_storage` y nunca bloquea el loop.
    """
    cargar = getattr(destino, "load_fileinfo", None)
    if cargar is None:
        return {}
    try:
        registros = await run_storage(cargar)
    except Exception:
        return {}
    return registros if isinstance(registros, dict) else {}


async def _registro_previo(destino, key: str, previo) -> dict | None:
    """El registro guardado de lo que hoy ocupa `key`, o None.

    Un registro de otro tamaño describe otro contenido (se reemplazo bajo la
    misma clave): no vale, igual que en el join de la biblioteca. Leerlo es
    trabajo de storage: en Drive puede esperar la relectura del indice, asi
    que va a `run_storage` y nunca bloquea el event loop.
    """
    record = (await _registros_fileinfo(destino)).get(key)
    if not record or record.get("bytes") != getattr(previo, "size", None):
        return None
    return record


async def _elegir_clave_publicacion(destino, folder: str, stem: str,
                                     ext: str, identidad: tuple,
                                     tamano: int,
                                     cancel: threading.Event | None = None,
                                     *,
                                     sin_registro: str = "tamano",
                                     identidad_antigua: str | None = None
                                     ) -> tuple[str, object]:
    """Clave final para publicar, ya RESERVADA en `_PUBLICANDO`.

    La reserva se toma ANTES de mirar disco (que es una espera): si se
    mirara primero, dos descargas de igual nombre verian las dos la clave
    libre al volver de la espera. Quien la elige la retiene hasta publicar y
    guardar su registro; libera con `_liberar_publicando`.

    Con la clave reservada se mira lo que la ocupa:

    - nada: es suya;
    - un registro con la MISMA identidad: es su propia pista, se sobrescribe
      aunque las etiquetas (y el tamaño) hayan cambiado;
    - un registro de OTRA identidad: no se pisa, entra con el sufijo estable
      de su identidad (incluido el archivo);
    - un registro viejo de OTRA fuente de archivo (`file` distinto, sin
      identidad): tampoco se pisa, aunque sea directa contra yt-dlp;
    - sin registro util (archivos viejos): manda el criterio de la ruta,
      como antes — en la directa, el tamano (igual pisa, distinto se
      aparta); en yt-dlp, pisar la base (sus archivos viejos no traen la
      identidad nueva y re-bajarlos no debe duplicarlos).

    Si la base no vale, antes de los sufijos nuevos se mira la clave con el
    sufijo ANTIGUO de esta pista (el de antes de guardar la identidad), con
    el mismo criterio que la base: misma identidad si hay registro util y,
    sin el, el tamano. Sin archivo ahi no hay nada que reutilizar.

    Y antes de quedarse con una base LIBRE se busca en el fileinfo (sin
    listar la carpeta) si esta misma identidad ya vive en una clave con
    sufijo de este stem: si vive ahi, se reutiliza esa clave en vez de
    escribir otra copia en la base. Solo manda un registro con esta
    identidad y del tamano de hoy: un registro rancio describe otro
    contenido y esa clave no se pisa. Si la antigua tampoco vale, la base
    libre queda como respaldo, tras las candidatas ya formadas.

    Si la clave la esta publicando OTRA pista, se pasa al sufijo sin
    esperar; si es la misma identidad, se espera a que se libere y se vuelve
    a mirar.

    Devuelve `(clave, stat_previo)`; el llamador conserva el stat para
    saber, si cancela a media subida, si lo que quedo es lo nuevo.
    """
    digest = _digest_identidad(identidad)
    clave_base = f"{folder}/{stem}{ext}"
    # Claves ya formadas que van antes que los sufijos nuevos: primero las
    # que el fileinfo atribuye a ESTA identidad en un sufijo ("reutilizada",
    # solo con esa identidad y del tamano de hoy) y despues la del sufijo
    # antiguo ("antigua", misma identidad o mismo tamano, nunca pisando a
    # ciegas como la base de yt-dlp).
    en_cola: list[tuple[str, str]] = []
    previas_en_cola = False
    claves_antiguas = [
        _clave_con_sufijo(folder, stem, ext, sufijo)
        for sufijo in _digests_antiguos(identidad, identidad_antigua)
        if sufijo != digest[:6]]  # ese ya es el sufijo nuevo corto

    def _prioridad_previa(key: str) -> tuple[int, int, str]:
        token = _token_sufijo(key, folder, stem, ext) or ""
        if token == digest[:6]:
            return (0, 0, key)
        if key in claves_antiguas:
            return (1, 0, key)
        if token == digest:
            return (2, 0, key)
        if token.startswith(f"{digest[:6]}-") \
                and token[len(digest[:6]) + 1:].isdigit():
            return (3, int(token[len(digest[:6]) + 1:]), key)
        return (4, 0, key)

    async def encolar_previas() -> None:
        nonlocal previas_en_cola
        if previas_en_cola:
            return
        previas_en_cola = True
        registros = await _registros_fileinfo(destino)
        reutilizadas = [
            key for key, record in registros.items()
            if key != clave_base
            and _token_sufijo(key, folder, stem, ext) is not None
            and fileinfo.record_identity(record) == identidad]
        reutilizadas.sort(key=_prioridad_previa)
        vistas = {key for key, _modo in en_cola}
        for key in reutilizadas:
            if key not in vistas:
                en_cola.append((key, "reutilizada"))
                vistas.add(key)
        for key in claves_antiguas:
            if key not in vistas:
                en_cola.append((key, "antigua"))
                vistas.add(key)

    indice = 0
    while True:
        if en_cola:
            key, modo = en_cola.pop(0)
        elif indice == 0:
            key, modo = clave_base, "normal"
            indice += 1
        elif indice == 1:
            key, modo = _clave_con_sufijo(folder, stem, ext, digest[:6]), \
                "normal"
            indice += 1
        elif indice == 2:
            key, modo = _clave_con_sufijo(folder, stem, ext, digest), "normal"
            indice += 1
        else:
            key, modo = _clave_con_sufijo(
                folder, stem, ext, f"{digest[:6]}-{indice - 1}"), "normal"
            indice += 1

        dueno = _PUBLICANDO.get(key)
        while dueno is not None and dueno == identidad:
            _raise_if_cancelled(cancel)
            await asyncio.sleep(0.01)
            dueno = _PUBLICANDO.get(key)
        if dueno is not None:
            # otra pista la publica ahora: a la siguiente candidata, sin
            # esperar; si era la base, primero las copias ya formadas
            if key == clave_base and modo == "normal" \
                    and not previas_en_cola:
                await encolar_previas()
            continue
        _PUBLICANDO[key] = identidad
        try:
            _raise_if_cancelled(cancel)
            previo = await run_storage(_stat_previo, destino, key)
            if previo is None:
                if modo in ("antigua", "reutilizada"):
                    # no hay archivo que reutilizar ahi: a la siguiente
                    _liberar_publicando(key, identidad)
                    continue
                if key == clave_base and modo == "normal" \
                        and not previas_en_cola:
                    # base libre: antes de quedarsela, las copias ya
                    # formadas de esta pista; si no valen, ella misma queda
                    # de respaldo detras de ellas.
                    await encolar_previas()
                    if en_cola:
                        en_cola.append((clave_base, "normal"))
                        _liberar_publicando(key, identidad)
                        continue
                return key, previo
            registro = await _registro_previo(destino, key, previo)
            existente = fileinfo.record_identity(registro)
            if modo == "reutilizada":
                if existente == identidad:
                    return key, previo
            elif existente is not None:
                if existente == identidad:
                    return key, previo
            elif (registro is not None and identidad
                    and registro.get("file")
                    and registro["file"] != identidad[0]):
                pass  # registro viejo de otra fuente: no se pisa
            elif modo == "antigua":
                if previo.size == tamano:
                    return key, previo
            elif sin_registro == "pisar" or (
                    sin_registro == "tamano" and previo.size == tamano):
                return key, previo
            if key == clave_base and modo == "normal" \
                    and not previas_en_cola:
                await encolar_previas()
            _liberar_publicando(key, identidad)
            continue
        except BaseException:
            _liberar_publicando(key, identidad)
            raise


def _stat_previo(destino, key: str):
    """El archivo que ya ocupa `key`, o None si no hay (o no se pudo mirar).

    `allow_force=False`: una clave nueva no debe pagar una relectura de
    red solo por este chequeo. Los dobles sin el argumento caen a la
    llamada pelada; cualquier otro fallo cuenta como «no estaba».
    """
    try:
        try:
            return destino.stat(key, allow_force=False)
        except TypeError:
            return destino.stat(key)
    except Exception:
        return None


def _write_tags(path: Path, t: Track) -> None:
    try:
        from mutagen import File as MFile
        from mutagen.id3 import (TIT2, TPE1, TALB, TDRC, TCON, APIC,
                                 TRCK, TPOS, TXXX, ID3, ID3NoHeaderError)
        from mutagen.flac import FLAC, Picture
        from mutagen.mp4 import MP4, MP4Cover, MP4FreeForm

        ext = path.suffix.lower()
        # Campos de album de una pista de iTunes: se escriben solo los que
        # existen (un single no tiene numero de disco ni collectionId).
        num = t.extra.get("track_number")
        total = t.extra.get("track_count")
        disc = t.extra.get("disc_number")
        discs = t.extra.get("disc_count")
        coll = t.extra.get("collection_id")
        if ext == ".mp3":
            try:
                id3 = ID3(path)
            except ID3NoHeaderError:
                id3 = ID3()
            if t.title:
                id3.add(TIT2(encoding=3, text=t.title))
            if t.artist:
                id3.add(TPE1(encoding=3, text=t.artist))
            if t.album:
                id3.add(TALB(encoding=3, text=t.album))
            if t.year:
                id3.add(TDRC(encoding=3, text=t.year))
            if t.license:
                id3.add(TCON(encoding=3, text=t.license))
            if num is not None:
                id3.add(TRCK(encoding=3, text=f"{num}/{total}" if total is not None
                             else str(num)))
            if disc is not None:
                id3.add(TPOS(encoding=3, text=f"{disc}/{discs}" if discs is not None
                             else str(disc)))
            if coll is not None:
                id3.add(TXXX(encoding=3, desc="ITUNES_COLLECTION_ID",
                             text=str(coll)))
            id3.save(path, v2_version=3)
        elif ext == ".flac":
            f = FLAC(path)
            if t.title:
                f["title"] = t.title
            if t.artist:
                f["artist"] = t.artist
            if t.album:
                f["album"] = t.album
            if t.year:
                f["date"] = t.year
            if num is not None:
                f["tracknumber"] = str(num)
                if total is not None:
                    f["tracktotal"] = str(total)
            if disc is not None:
                f["discnumber"] = str(disc)
                if discs is not None:
                    f["disctotal"] = str(discs)
            if coll is not None:
                f["itunes_collection_id"] = str(coll)
            f.save()
        elif ext in (".m4a", ".mp4"):
            f = MP4(path)
            if t.title:
                f["\xa9nam"] = t.title
            if t.artist:
                f["\xa9ART"] = t.artist
            if t.album:
                f["\xa9alb"] = t.album
            if num is not None:
                f["trkn"] = [(int(num), int(total) if total is not None else 0)]
            if disc is not None:
                f["disk"] = [(int(disc), int(discs) if discs is not None else 0)]
            if coll is not None:
                f["----:com.apple.iTunes:ITUNES_COLLECTION_ID"] = [
                    MP4FreeForm(str(coll).encode("utf-8"))]
            f.save()
        elif ext in (".ogg", ".opus"):
            # Vorbis comments: mismo esquema de claves que FLAC.
            f = MFile(path)
            if f is not None:
                if f.tags is None:
                    f.add_tags()
                for k, v in (("title", t.title), ("artist", t.artist),
                             ("album", t.album), ("date", t.year)):
                    if v:
                        f[k] = str(v)
                if num is not None:
                    f["tracknumber"] = str(num)
                    if total is not None:
                        f["tracktotal"] = str(total)
                if disc is not None:
                    f["discnumber"] = str(disc)
                    if discs is not None:
                        f["disctotal"] = str(discs)
                if coll is not None:
                    f["itunes_collection_id"] = str(coll)
                f.save()
    except Exception as e:  # tags son un extra, no deben tumbar la descarga
        log.warning("tags fallaron en %s: %s", os.path.basename(str(path)), e)


def _ffmpeg_convert(src: Path, out_path: Path) -> Path:
    """Convierte al formato de out_path (MP3 ~V2 o AAC 256k en M4A).

    out_path define el nombre final y, por su extension, el codec."""
    enc = ENCODERS.get(out_path.suffix.lower())
    if enc is None:
        raise ValueError(f"formato de salida no soportado: {out_path.suffix}")
    cmd = ["ffmpeg", "-y", "-i", str(src), "-vn", *enc, str(out_path)]
    subprocess.run(cmd, check=True, capture_output=True)
    return out_path


def build_download_record(track: Track, size: int, *, via: str = "file",
                          query: str | None = None,
                          video_title: str | None = None,
                          vacuous: bool = False,
                          video_id: object = None,
                          src_file: object = None) -> dict | None:
    """Arma el veredicto sin escribirlo. Puro, para poder pasarlo al mismo lote
    de subida que el audio y las portadas (P-downloads-pipeline-6)."""
    now = time.time()
    if via == "ytdlp":
        return fileinfo.record_for_ytdlp(
            track, size, now, query=query, video_title=video_title,
            vacuous=vacuous, video_id=video_id, src_file=src_file)
    return fileinfo.record_for_file(track, size, now)


async def record_download(key: str, size: int, track: Track, *,
                          via: str = "file", query: str | None = None,
                          video_title: str | None = None,
                          vacuous: bool = False) -> dict | None:
    """Guarda el veredicto y la procedencia del archivo recien publicado.

    Best effort: si falla, la descarga sigue y el archivo queda "sin verificar".
    `via` es `file` (`download_track`) o `ytdlp`; en el segundo caso el veredicto
    sale de comparar el titulo del video con lo buscado.
    """
    try:
        record = build_download_record(
            track, size, via=via, query=query, video_title=video_title,
            vacuous=vacuous)
        if record is None:
            return None
        await run_storage(get_storage().save_fileinfo, key, record)
        return record
    except Exception as e:
        log.warning("no se pudo guardar el veredicto de %s: %s", key, e)
        return None


async def download_track(t: Track, fmt: str = "original",
                         on_destination=None, on_progress=None,
                         cancel: threading.Event | None = None,
                         on_phase=None) -> dict:
    """Descarga la pista a la biblioteca activa. fmt: original|mp3|m4a.

    `on_destination` recibe, antes de subir, el storage donde va a quedar el
    archivo (como en la cola): su registro es el que hay que enlazar, aunque el
    usuario pase a otro almacenamiento a media subida. `on_progress(got,
    total)` y `cancel` son el progreso y la cancelacion de la cola: con
    `cancel` activado se corta la bajada y no se publica nada nuevo; si el
    archivo ya llegó a la biblioteca, la descarga termina bien y enlaza.
    `on_phase(fase, progreso)` avisa las fases posteriores a la bajada con
    los mismos nombres que usa yt-dlp (`converting`, `uploading`), para
    que la cola no se quede en «downloading» al 100 % convirtiendo o subiendo.

    Como la cola: no arranca a mitad de un cambio de cuenta y, si uno la corta,
    se repite entera con la cuenta de entonces, hasta
    `downloads.ACCOUNT_REQUEUES` veces.
    """
    from .cloud.tokens import AccountChanged

    repetidas = 0
    while True:
        if cancel is not None and cancel.is_set():
            raise asyncio.CancelledError()
        await downloads.wait_account_switch()
        try:
            return await _download_once(t, fmt, on_destination,
                                        on_progress, cancel, on_phase)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            if isinstance(exc, AccountChanged):
                cortada = True
            else:
                from .cloud.base import LibraryChanged
                cortada = isinstance(exc, LibraryChanged)
            if not cortada or repetidas >= downloads.ACCOUNT_REQUEUES:
                raise
            repetidas += 1
            log.info("la cuenta cambio a media descarga, se repite: %s", exc)


async def _download_once(t: Track, fmt: str, on_destination=None,
                         on_progress=None,
                         cancel: threading.Event | None = None,
                         on_phase=None) -> dict:
    """Un intento de `download_track`.

    "original" guarda el archivo tal cual lo publica la fuente (FLAC, OGG,
    WAV...), sin recodificar. mp3/m4a convierten solo si el origen no lo es ya.

    Todo el trabajo (bajada, conversion y tags) pasa en una subcarpeta propia de
    TEMP_DIR y recien el archivo terminado entra a la biblioteca por el puerto
    `Storage`. Devuelve la clave relativa (no una ruta), bytes y formato.
    """
    if not t.audio_url:
        raise ValueError("la pista no tiene audio_url (no es descargable)")

    # Si los tags dijeron el titulo REAL (p.ej. "Ghost>") y el match no es bueno,
    # usar el real: el archivo en disco no debe mentir.
    real = t.extra.get("real_title")
    swapped = bool(real) and t.extra.get("match") in ("mismatch", "unknown")
    if swapped:
        base_title = real
        base_artist = t.extra.get("real_artist") or t.artist
    else:
        base_title = t.title
        base_artist = t.artist

    folder = safe_name(base_artist or "desconocido", 60)

    src_ext = Path(t.audio_url.split("?")[0]).suffix.lower() or ".mp3"
    if len(src_ext) > 5 or not src_ext.startswith("."):
        src_ext = ".mp3"
    stem = safe_name(f"{base_artist} - {base_title}", 100)

    # Subcarpeta fresca y exclusiva de esta descarga: asi el .part de un job no
    # se cruza con el de otro (aunque sean la misma pista) y no quedan restos
    # dentro de la carpeta publica de la biblioteca.
    work = Path(await run_storage(tempfile.mkdtemp, dir=TEMP_DIR))
    tmp = work / f".{uuid.uuid4().hex[:8]}{src_ext}"
    tmp_conv: Path | None = None

    try:
        _raise_if_cancelled(cancel)
        # Sin progreso ni cancelacion se llama como siempre (los dobles de
        # los tests con la firma de tres argumentos siguen funcionando);
        # la cola pasa ambos y la bajada avisa y corta de verdad.
        if on_progress is None and cancel is None:
            await _download_to(t.audio_url, tmp)
        else:
            await _download_to(t.audio_url, tmp, cancel=cancel,
                               on_progress=on_progress)
        _raise_if_cancelled(cancel)

        # "original" no toca el archivo. Antes un FLAC u OGG se pasaba a MP3
        # igual que con fmt=mp3 en cuanto habia ffmpeg: la opcion no hacia nada.
        target_ext = f".{fmt}" if fmt in ("mp3", "m4a") else src_ext

        needs_conv = target_ext != src_ext
        if needs_conv and not _ffmpeg_ok():
            log.warning("ffmpeg ausente, se guarda en %s", src_ext)
            target_ext = src_ext
            needs_conv = False

        if needs_conv:
            tmp_conv = work / f".{uuid.uuid4().hex[:8]}{target_ext}"
            if on_phase is not None:
                on_phase("converting", 100.0)
            await run_storage(_ffmpeg_convert, tmp, tmp_conv)
            terminado = tmp_conv
        else:
            terminado = tmp
        # Los tags tienen que coincidir con el nombre del archivo. Si se uso el
        # titulo/artista REAL, el album, el anio y la licencia describen la pista
        # buscada (otra cosa): se omiten para no meter la cancion en un album ajeno.
        _raise_if_cancelled(cancel)
        tags_t = (replace(t, title=base_title, artist=base_artist, album=None,
                          year=None, license=None) if swapped else t)
        await run_storage(_write_tags, terminado, tags_t)

        # Silencio de borde: se mide AHORA, sobre el temporal terminado (con
        # tags), porque recien publicado el temporal se mueve o se sube y en
        # Drive los bytes ya no estan. El registro se guarda DESPUES de
        # publicar (abajo), best effort: si la subida falla no queda ningun
        # registro huerfano y se mide al reproducirlo. Solo audio.
        detected_silence = None
        if target_ext.lower() in AUDIO_EXTS:
            detected_silence = await run_storage(detect_silence, terminado)

        destino = get_storage()

        def _huella(st) -> tuple | None:
            return None if st is None else (st.size, st.mtime, st.etag)

        # Dos pistas DISTINTAS con el mismo titulo y artista (mismo stem)
        # no se pisan: manda la identidad guardada de lo que ya ocupa la
        # clave (fuente, id y archivo), no el tamano, que cambia con las
        # etiquetas entre Buscar y una guardada y puede coincidir entre
        # dos grabaciones distintas. Sin registro usable manda el tamano,
        # como antes. La clave queda reservada antes de mirar (mirar
        # espera a storage) y hasta guardar el registro de esta descarga:
        # el reintento de la misma pista espera esa reserva en vez de
        # apartarse con un sufijo.
        identidad = fileinfo.direct_identity(t)
        # El sufijo de antes de guardar la identidad salia de esta cadena
        # (ver `_digests_antiguos`): la URL entera solo se conoce aqui.
        identidad_antigua = (
            f"{t.source}/{t.source_id or t.audio_url or ''}"
            if t.source in downloads.DIRECT_SOURCES else None)
        key, antes = await _elegir_clave_publicacion(
            destino, folder, stem, target_ext, identidad,
            terminado.stat().st_size, cancel,
            sin_registro=(
                "tamano" if t.source in downloads.DIRECT_SOURCES
                else "pisar"),
            identidad_antigua=identidad_antigua)
        filename = key.rsplit("/", 1)[-1]
        antes_huella = _huella(antes)
        try:
            # Por el diario, como la cola: no re-sube el indice entero.
            _raise_if_cancelled(cancel)
            if on_destination is not None:
                on_destination(destino)

            from .cloud.base import UploadCancelled

            def _on_bytes(done, total) -> None:
                # Cancelar mientras se guarda o se sube corta la publicación:
                # `put_files` borra lo nuevo que ya llegó (y en Drive lo manda
                # a la papelera sin indexarlo) y conserva, sin borrar, lo que
                # ya estaba antes de esta descarga.
                if cancel is not None and cancel.is_set():
                    raise UploadCancelled()
                if on_phase is not None:
                    on_phase("uploading",
                             round(done / total * 100, 1) if total else 0.0)

            try:
                (stored,) = await run_storage(
                    destino.put_files, [(key, terminado)], journal=True,
                    on_bytes=_on_bytes)
            except UploadCancelled:
                # Si el archivo nuevo ya quedó publicado (pisó al anterior o
                # no se pudo retirar lo subido), la descarga está hecha:
                # termina bien y enlaza quien la pidió. Si no quedó nada
                # nuevo, es una cancelación de verdad y no queda archivo.
                despues = await run_storage(_stat_previo, destino, key)
                if despues is None or (antes is not None
                                        and _huella(despues) == antes_huella):
                    raise asyncio.CancelledError()
                stored = despues
            downloads.compact_when_due()
            size = stored.size
            await record_download(key, size, t)
            if detected_silence is not None:
                record = make_record(detected_silence, size, time.time())
                await run_storage(save_record, destino, key, record)
            return {
                "key": key, "filename": filename, "folder": folder,
                "bytes": size, "size_mb": round(size / 1_048_576, 2),
                "format": target_ext.lstrip(".").upper(),
            }
        finally:
            _liberar_publicando(key, identidad)
    finally:
        # Toda la subcarpeta de trabajo se limpia: temporales, el src de una
        # conversion y, si algo fallo, la descarga a medias.
        await run_storage(shutil.rmtree, work, ignore_errors=True)


def _thumb_sidecar(key: str) -> str:
    """Clave del sidecar `.jpg` de una clave de media (mismo nombre, otra ext).

    Se arma sobre POSIX (`/`) y no con `Path`: en Windows `Path` metería
    backslashes y la clave dejaría de coincidir con la del `Storage`.
    """
    nombre = key.rsplit("/", 1)[-1]
    base = key[: len(key) - len(nombre)] + (
        nombre.rsplit(".", 1)[0] if "." in nombre else nombre)
    return base + ".jpg"


def thumb_small_sidecar(key: str) -> str:
    """Clave del sidecar chico (~100 px) de una pista: `<stem>.s.jpg`.

    La portada de 200 px es `_thumb_sidecar` (`<stem>.jpg`): `library_scan` y la
    UI ya la conocen. La chica es solo para las filas de 48 px.
    """
    return _thumb_sidecar(key)[: -len(".jpg")] + ".s.jpg"


def library_scan(storage=None) -> list[dict]:
    """Lista la biblioteca terminada a traves del puerto, con la duracion real.

    Devuelve audio y video. Cada entrada suma `kind` (audio/video), `thumb_key`
    (la miniatura `.jpg` que existe al lado, o None) y `has_audio` (False solo
    en un video "sin audio": el que bajo `media=video`). Los `.jpg` NO se listan
    como temas: son sidecars, asi que uno huerfano queda oculto. `thumb_s: True`
    (solo si existe) avisa que ademas hay una portada chica `<stem>.s.jpg`.
    """
    # `storage` explicito para las tareas de fondo: leer el global aqui las
    # pondria a competir con un test (o una request) que lo cambia en caliente.
    files = list((storage if storage is not None else get_storage()).list())
    return library_rows(files)


def library_rows(files: list) -> list[dict]:
    """Las filas de `library_scan` para una lista ya armada de archivos.

    Aparte para que el primer escaneo de una carpeta nueva pueda armarlas con
    lo que hay antes de leer las etiquetas (T85).
    """
    thumbs = {f.key for f in files
              if os.path.splitext(f.key)[1].lower() in IMAGE_EXTS}
    out = []
    for f in files:
        ext = os.path.splitext(f.key)[1].lower()
        if ext in IMAGE_EXTS:
            continue  # huerfano o sidecar: lo resuelve `thumb_key` de su video
        partes = f.key.split("/")
        sidecar = _thumb_sidecar(f.key)
        es_video = ext in VIDEO_EXTS
        row = {
            "key": f.key,
            "filename": partes[-1],
            "folder": partes[-2] if len(partes) > 1 else "",
            "bytes": f.size,
            "size_mb": round(f.size / 1_048_576, 2),
            "duration_s": f.duration,
            # Etiquetas del archivo (None si no tiene): Escuchar agrupa con
            # ellas y, si faltan, cae a la carpeta y al nombre.
            "title": f.title,
            "artist": f.artist,
            "album": f.album,
            # Orden de disco dentro del album (None en archivos viejos/sin tags).
            "track_no": f.track_no,
            "disc_no": f.disc_no,
            "album_id": f.album_id,
            "modified": f.mtime,
            "kind": "video" if es_video else "audio",
            "thumb_key": sidecar if sidecar in thumbs else None,
            # Un video "sin audio" lo dice su propio nombre. El resto (audio y
            # el mp4 del modo "both") tiene pista de sonido.
            "has_audio": not (es_video and Path(partes[-1]).stem.endswith(" (sin audio)")),
        }
        # Campo opcional: sin portada chica no existe y la lista pesa lo de siempre.
        if sidecar in thumbs and thumb_small_sidecar(f.key) in thumbs:
            row["thumb_s"] = True
        out.append(row)
    return sorted(out, key=lambda x: -x["modified"])
