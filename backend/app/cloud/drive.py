"""Adapter de `Storage` sobre Google Drive (ADR 0002, secciones 4, 5, 6 y 7).

Hereda de `CloudStorage` (`base.py`) el indice por dispositivo con su merge, la
cache, los reintentos y la lectura por rangos; aca vive la API v3 de Drive: la
carpeta visible `Spitifo` de My Drive, la busqueda con `q`, las subidas
`multipart` y `resumable`, `alt=media` + `Range` y `about.get` para la cuota.

Toda salida a la red va por el `httpx.Client` inyectado, asi los tests usan
`httpx.MockTransport` y nunca tocan internet. Modulo neutral: no importa
starlette ni uvicorn.
"""
from __future__ import annotations

import io
import json
import logging
import os
import secrets
from contextlib import contextmanager
from pathlib import Path
from typing import Callable, Iterator

import httpx

from .android import android_tokens, is_android
from .base import (
    CHUNK,
    FOLDER_NAME,
    INDEX_PREFIX,
    INDEX_TTL,
    MAX_RETRIES,
    QUOTA_TTL,
    RETRY_STATUS,
    CloudStorage,
    QuotaExceeded,
    _parent,
    _RemoteBody,
    default_device_id,
    upload_ranges,
)
from .bench import _q
from .cache import AudioCache, default_cache_dir
from .drive_merge import FolderMerge
from .index_journal import claim_legacy, journal_path
from .keepalive import KeepAliveClient
from .library_index import IndexEntry
from .oauth import OAuthError, google_provider
from .snapshot import RemoteFile, SmallFileSnapshot, snapshot_dir
from .tokens import (
    StoredTokenSource,
    TokenSource,
    TokenStore,
    default_data_dir,
    default_protector,
    default_token_dir,
)

log = logging.getLogger(__name__)

DRIVE_FILES = "https://www.googleapis.com/drive/v3/files"
DRIVE_UPLOAD = "https://www.googleapis.com/upload/drive/v3/files"
FOLDER_MIME = "application/vnd.google-apps.folder"

#: Un archivo mas chico que esto sube en una sola request (`multipart`).
MULTIPART_LIMIT = 5 * 1024 * 1024
#: 8 MiB por chunk: multiplo de 256 KiB, como exige el upload resumable.
UPLOAD_CHUNK = 8 * 1024 * 1024
#: Cada cuanto avisa su avance una subida (no agrega requests).
UPLOAD_BLOCK = 256 * 1024
#: Tope de `files.list` por pagina (el default de Drive es 100).
LIST_PAGE_SIZE = 1000

#: Razones de un 403 que tambien son "rate limited" (ADR 0002, seccion 8).
RETRY_REASONS = frozenset({"rateLimitExceeded", "userRateLimitExceeded"})


# ------------------------------------------------------------------- ayudantes
def _reason(resp: httpx.Response) -> str | None:
    """`error.errors[0].reason` de un error de Drive, o None."""
    try:
        payload = resp.json()
    except Exception:
        return None
    if not isinstance(payload, dict):
        return None
    error = payload.get("error")
    if isinstance(error, dict):
        errors = error.get("errors")
        if isinstance(errors, list) and errors and isinstance(errors[0], dict):
            found = errors[0].get("reason")
            if found:
                return str(found)
        found = error.get("reason")
        if found:
            return str(found)
    return None


def _folder_query(parent_id: str, name: str) -> str:
    return (f"name='{_q(name)}' and mimeType='{FOLDER_MIME}' "
            f"and '{_q(parent_id)}' in parents and trashed=false")


def _stamp(meta: dict) -> str:
    """Version de un archivo de Drive: cambia si cambia el contenido.

    `modifiedTime` tiene resolucion de milisegundos, `version` sube con cada
    cambio de contenido y `size` tapa el caso raro de dos escrituras en el mismo
    instante. Sin `modifiedTime` no hay version confiable: vacio = no se reusa.
    """
    modified = meta.get("modifiedTime")
    if not modified:
        return ""
    return f"{modified}|{meta.get('version', '')}|{meta.get('size', '')}"


def _multipart_frame(boundary: str, metadata: bytes,
                     media_type: str) -> tuple[bytes, bytes]:
    """Lo que va antes y despues de la media en un `multipart/related`."""
    b = boundary.encode("ascii")
    head = b"".join([
        b"--", b, b"\r\n",
        b"Content-Type: application/json; charset=UTF-8\r\n\r\n",
        metadata, b"\r\n",
        b"--", b, b"\r\n",
        f"Content-Type: {media_type}\r\n\r\n".encode("ascii"),
    ])
    return head, b"".join([b"\r\n--", b, b"--\r\n"])


class _Blocks:
    """Cuerpo de una subida en bloques de `UPLOAD_BLOCK`, avisando el avance.

    `data` es el tramo que empieza en `offset` de un archivo de `size` bytes.
    Un bloque se avisa cuando httpx pide el siguiente (ya salio); el que
    completa el archivo no: ese lo confirma la respuesta. No es un generador a
    proposito: un reintento de `_request` lo vuelve a recorrer entero.
    """

    def __init__(self, data: bytes, on_sent: Callable[[int], None], size: int,
                 offset: int, head: bytes, tail: bytes) -> None:
        self.data = data
        self.on_sent = on_sent
        self.size = size
        self.offset = offset
        self.head = head
        self.tail = tail

    def __iter__(self) -> Iterator[bytes]:
        if self.head:
            yield self.head
        for start in range(0, len(self.data), UPLOAD_BLOCK):
            block = self.data[start:start + UPLOAD_BLOCK]
            yield block
            sent = self.offset + start + len(block)
            if sent < self.size:
                self.on_sent(sent)
        if self.tail:
            yield self.tail


def _body(data: bytes, headers: dict[str, str],
          on_sent: Callable[[int], None] | None, size: int, offset: int = 0,
          head: bytes = b"", tail: bytes = b"") -> dict:
    """`content` y `headers` de una subida: en bloques si hay que avisar."""
    if on_sent is None:
        return {"content": head + data + tail, "headers": headers}
    # Sin el largo, httpx mandaria el cuerpo `chunked` y Drive lo pide.
    length = len(head) + len(data) + len(tail)
    return {"content": _Blocks(data, on_sent, size, offset, head, tail),
            "headers": {**headers, "Content-Length": str(length)}}


# ------------------------------------------------------------------- adapter
class DriveStorage(FolderMerge, CloudStorage):
    """`Storage` sobre Google Drive. Completa los hooks con la API v3."""

    def __init__(self, *args, **kwargs) -> None:
        super().__init__(*args, **kwargs)
        self._merge_init()
        # Si el listado de esta sesion llego a ver algun indice.
        self._seen_index = False
        # El journal de la version anterior no dice de que cuenta es: es de la
        # que la app tenia en disco al arrancar (X18).
        claim_legacy(journal_path(self._journal_dir, self.device_id),
                     self._library_id())
        # Un `Spitifo` que viene del disco se vuelve a buscar una vez (X43).
        self._root_unchecked = bool(self._folders.get(""))

    # ------------------------------------------------------- errores de Drive
    def _is_retryable(self, resp: httpx.Response) -> bool:
        """Ademas de los status de siempre, un 403 `rateLimitExceeded`."""
        if super()._is_retryable(resp):
            return True
        return resp.status_code == 403 and _reason(resp) in RETRY_REASONS

    def _translate_error(self, resp: httpx.Response) -> None:
        if resp.status_code == 403 and _reason(resp) == "storageQuotaExceeded":
            raise QuotaExceeded("Google Drive: almacenamiento lleno")

    # ------------------------------------------------------------------ carpetas
    def _listed(self, params: dict) -> Iterator[dict]:
        """Resultados de un `files.list`, pagina por pagina."""
        while True:
            body = self._request("GET", DRIVE_FILES, params=params).json()
            yield from body.get("files") or []
            token = body.get("nextPageToken")
            if not token:
                return
            params = {**params, "pageToken": token}

    def _has_children(self, folder_id: str) -> bool:
        return next(self._listed({
            "q": f"'{_q(folder_id)}' in parents and trashed=false",
            "fields": "nextPageToken,files(id)", "pageSize": 1}),
            None) is not None

    def _folders_named(self, parent_id: str, name: str) -> list[str]:
        """Ids de las carpetas `name` de `parent_id`, de la mas vieja a la mas
        nueva (`createdTime`, luego id)."""
        found = sorted(self._listed({
            "q": _folder_query(parent_id, name),
            "fields": "nextPageToken,files(id,createdTime)",
            "pageSize": LIST_PAGE_SIZE}),
            key=lambda f: (str(f.get("createdTime", "")), str(f["id"])))
        ids = [str(f["id"]) for f in found]
        if parent_id == "root" and name == self.folder_name:
            self._root_ids = ids  # con mas de una, hay division (T60)
        return ids

    def _pick_folder(self, ids: list[str], name: str) -> str:
        """La que se usa de `ids` (carpetas homonimas, la mas vieja primero).

        Drive admite varias con el mismo nombre (dos dispositivos que la crean a
        la vez). Todos eligen la misma: la mas vieja entre las que tienen algo;
        si ninguna tiene, la mas vieja. Las demas no se tocan.
        """
        if len(ids) < 2:
            return ids[0]
        used = [i for i in ids if self._has_children(i)]
        chosen = used[0] if used else ids[0]
        log.warning(
            "hay %d carpetas %r en Drive: se usa %s y no se toca %s (con "
            "datos: %s)", len(ids), name, chosen,
            ", ".join(i for i in ids if i != chosen),
            ", ".join(i for i in used if i != chosen) or "ninguna de ellas")
        return chosen

    def _find_child(self, parent_id: str, name: str) -> str | None:
        """Id de la carpeta `name` dentro de `parent_id`, o None."""
        ids = self._folders_named(parent_id, name)
        return self._pick_folder(ids, name) if ids else None

    def _create_folder(self, parent_id: str, name: str) -> str:
        resp = self._request("POST", DRIVE_FILES, json={
            "name": name, "mimeType": FOLDER_MIME, "parents": [parent_id]})
        return str(resp.json()["id"])

    def _folder_id(self, rel: str) -> str:
        """Id de la carpeta `rel` bajo `Spitifo` ("" es `Spitifo` misma).

        Bajo el lock: dos descargas del mismo artista a la vez crearian dos
        carpetas con el mismo nombre (Drive lo permite). Un id ya resuelto se
        lee sin el: `_load_index` lista con el lock tomado y los demas
        listados no tienen por que esperarlo.
        """
        if self._root_unchecked:
            self._check_cached_root()
        cached = self._folders.get(rel)
        if cached:
            return cached
        with self._lock:
            return self._folder_id_locked(rel)

    def _check_cached_root(self) -> None:
        """Antes de usar ningun id del disco, una vez por sesion: ¿`Spitifo` es
        la que elegiria un dispositivo sin nada guardado? (X43)

        Cambia si la guardada esta entre las de la raiz y la regla elige otra,
        o si ya no esta y quedo en la papelera o vacia (se junto, T60). Si se
        movio o renombro con sus datos se deja: de lo demas se ocupan el 404 y
        el listado vacio. En la vieja no se toca nada. Si la busqueda falla, se repite en el proximo uso; mientras tanto los demas
        hilos esperan en el lock.
        """
        with self._lock:
            if not self._root_unchecked:
                return
            cached = self._folders.get("")
            ids = (self._folders_named("root", self.folder_name)
                   if cached else [])
            if cached in ids or (ids and self._folder_gone(cached)):
                chosen = self._pick_folder(ids, self.folder_name)
                if chosen != cached:
                    log.warning(
                        "la carpeta %r guardada era %s: desde ahora se usa %s. "
                        "No se mueve ni se borra nada; lo de %s queda para "
                        "fusionarlo", self.folder_name, cached, chosen, cached)
                    self._forget_folders()
                    self._folders[""] = chosen
                    self._persist_folders()
                self._folders_from_disk = False
            self._root_unchecked = False

    def _folder_gone(self, folder_id: str) -> bool:
        """True si la carpeta esta en la papelera o no tiene nada. Una que no
        existe (False) la resuelve el 404 del primer uso."""
        meta = self._metadata(folder_id)
        return meta is not None and (bool(meta.get("trashed"))
                                     or not self._has_children(folder_id))

    def _folder_id_locked(self, rel: str) -> str:
        cached = self._folders.get(rel)
        if cached:
            return cached
        if rel == "":
            parent, name = "root", self.folder_name
        else:
            parts = rel.split("/")
            parent, name = self._folder_id_locked("/".join(parts[:-1])), parts[-1]
        folder_id = self._find_child(parent, name)
        if not folder_id:
            created = self._create_folder(parent, name)
            # Drive no tiene "crear si no existe": otro dispositivo pudo crearla
            # entre la busqueda y el alta. Se vuelve a buscar ANTES de usarla
            # (si falla, no se cachea nada y el proximo intento busca).
            folder_id = self._find_child(parent, name) or created
        self._folders[rel] = folder_id
        self._persist_folders()
        return folder_id

    # --------------------------------------------------------------------- indice
    def _list_small_files(self, prefixes: tuple[str, ...]) -> list[RemoteFile]:
        """`RemoteFile` de los archivos chicos con alguno de `prefixes`.

        Una sola request para todos los prefijos (`or` en el `q`); solo se pide
        otra pagina si Drive corta el listado.
        """
        names = " or ".join(f"name contains '{_q(p)}'" for p in prefixes)
        if len(prefixes) > 1:
            names = f"({names})"

        def run() -> list[RemoteFile]:
            root_id = self._folder_id("")
            params = {
                "q": f"{names} and '{_q(root_id)}' in parents and trashed=false",
                "fields": ("nextPageToken,"
                           "files(id,name,modifiedTime,version,size)"),
                "pageSize": LIST_PAGE_SIZE}
            out: list[RemoteFile] = []
            while True:
                body = self._request("GET", DRIVE_FILES, params=params).json()
                out.extend(RemoteFile(str(entry["id"]),
                                      str(entry.get("name", "")), _stamp(entry))
                           for entry in body.get("files") or [])
                token = body.get("nextPageToken")
                if not token:
                    return out
                params = {**params, "pageToken": token}

        files = self._with_fresh_folders(run)
        # Los indices que se veian y ya no estan: con la app abierta, otro
        # dispositivo pudo juntar las carpetas y vaciar esta (T60).
        indexed = any(f.name.startswith(INDEX_PREFIX) for f in files)
        lost = INDEX_PREFIX in prefixes and self._seen_index and not indexed
        self._seen_index = indexed or (self._seen_index and not lost)
        if files and not lost:
            self._folders_from_disk = False
        elif self._folders_from_disk or lost:
            # Vacio con un id que viene del disco: o la biblioteca esta vacia o
            # la carpeta cacheada ya no es la buena (borrada y recreada). Se
            # confirma con UNA busqueda; si cambio, se rebusca todo.
            if self._root_still_valid():
                self._folders_from_disk = False
            else:
                self._forget_folders()
                files = run()
        return files

    def _root_still_valid(self) -> bool:
        """True si buscar `Spitifo` por nombre da el mismo id que el cacheado."""
        cached = self._folders.get("")
        return cached is not None and self._find_child(
            "root", self.folder_name) == cached

    def _read_file(self, remote_id: str) -> bytes:
        """Bytes completos de un archivo chico (`alt=media`)."""
        with self._stream("GET", f"{DRIVE_FILES}/{remote_id}",
                          params={"alt": "media"}) as resp:
            return b"".join(resp.iter_bytes())

    def _create_file(self, name: str, data: bytes) -> dict:
        """Crea el archivo chico en la carpeta visible: `multipart` hasta
        `MULTIPART_LIMIT` y resumable por encima (un libro de miles de
        canciones importadas pasa de los 5 MB)."""
        def create() -> dict:
            root_id = self._folder_id("")
            self._check_index_target(name, root_id)
            if len(data) > MULTIPART_LIMIT:
                return self._resumable("POST", DRIVE_UPLOAD,
                                       {"name": name, "parents": [root_id]},
                                       None, len(data), "application/json",
                                       data=data)
            return self._multipart_create(name, [root_id], data,
                                          "application/json")

        meta = self._with_fresh_folders(create)
        self._seen_index = self._seen_index or name.startswith(INDEX_PREFIX)
        return meta

    def _library_id(self) -> str | None:
        # El listado ya confirmo la carpeta para la cuenta actual.
        return self._folders.get("")

    def _stamp_of(self, meta: dict) -> str:
        return _stamp(meta)

    def _replace_file(self, remote_id: str, data: bytes) -> dict:
        """Pisa el contenido del archivo chico sin tocar la metadata.

        `uploadType=media` solo vale hasta 5 MB: por encima, resumable.
        """
        if len(data) > MULTIPART_LIMIT:
            return self._resumable("PATCH", f"{DRIVE_UPLOAD}/{remote_id}", {},
                                   None, len(data), "application/json",
                                   data=data)
        resp = self._request("PATCH", f"{DRIVE_UPLOAD}/{remote_id}",
                             params={"uploadType": "media",
                                     "fields": "id,size,version,modifiedTime"},
                             content=data,
                             headers={"Content-Type": "application/json"})
        return resp.json()

    # ------------------------------------------------------------------- subidas
    def _multipart_create(self, name: str, parents: list[str], data: bytes,
                          media_type: str,
                          on_sent: Callable[[int], None] | None = None) -> dict:
        boundary = "spitifo-" + secrets.token_hex(16)
        metadata = json.dumps({"name": name, "parents": parents}).encode("utf-8")
        head, tail = _multipart_frame(boundary, metadata, media_type)
        resp = self._request(
            "POST", DRIVE_UPLOAD,
            params={"uploadType": "multipart",
                    "fields": "id,size,version,modifiedTime"},
            **_body(data, {"Content-Type":
                           f'multipart/related; boundary="{boundary}"'},
                    on_sent, len(data), head=head, tail=tail))
        return resp.json()

    def _resumable(self, method: str, url: str, metadata: dict, src: Path | None,
                   size: int, media_type: str,
                   on_sent: Callable[[int], None] | None = None,
                   data: bytes | None = None) -> dict:
        """Sesion resumable: abre con Location y sube en chunks de `UPLOAD_CHUNK`.

        Lee de `src` o, si se da, de `data` (archivos chicos en memoria).
        """
        start = self._request(
            method, url,
            params={"uploadType": "resumable",
                    "fields": "id,size,version,modifiedTime"},
            json=metadata,
            headers={"Content-Type": "application/json",
                     "X-Upload-Content-Type": media_type,
                     "X-Upload-Content-Length": str(size)})
        location = start.headers.get("Location")
        if not location:
            raise OAuthError("Drive no devolvio el header Location de la sesion")
        last: httpx.Response | None = None
        f = io.BytesIO(data) if data is not None else open(src, "rb")
        with f:
            for ini, fin in upload_ranges(size, UPLOAD_CHUNK):
                f.seek(ini)
                last = self._request(
                    "PUT", location, expect=(308,),
                    **_body(f.read(fin - ini + 1),
                            {"Content-Range": f"bytes {ini}-{fin}/{size}",
                             "Content-Type": media_type},
                            on_sent, size, offset=ini))
        if last is None:
            raise OAuthError("Drive: la subida resumable no mando ninguna parte")
        return last.json()

    def _upload_new(self, name: str, folder_id: str, src: Path, size: int,
                    media_type: str,
                    on_sent: Callable[[int], None] | None = None) -> dict:
        if size <= MULTIPART_LIMIT:
            return self._multipart_create(name, [folder_id], src.read_bytes(),
                                          media_type, on_sent)
        return self._resumable("POST", DRIVE_UPLOAD,
                               {"name": name, "parents": [folder_id]},
                               src, size, media_type, on_sent)

    def _upload_replace(self, file_id: str, src: Path, size: int,
                        media_type: str,
                        on_sent: Callable[[int], None] | None = None) -> dict:
        if size <= MULTIPART_LIMIT:
            data = src.read_bytes()
            resp = self._request(
                "PATCH", f"{DRIVE_UPLOAD}/{file_id}",
                params={"uploadType": "media",
                        "fields": "id,size,version,modifiedTime"},
                **_body(data, {"Content-Type": media_type}, on_sent, len(data)))
            return resp.json()
        return self._resumable("PATCH", f"{DRIVE_UPLOAD}/{file_id}", {},
                               src, size, media_type, on_sent)

    def _upload(self, key: str, src: Path, size: int, media_type: str,
                existing_remote_id: str | None,
                on_sent: Callable[[int], None] | None = None
                ) -> tuple[str, str]:
        """Sube `src` a `key` y devuelve `(remote_id, revision)` (el `version`)."""
        if existing_remote_id is not None:
            meta = self._upload_replace(existing_remote_id, src, size,
                                        media_type, on_sent)
            remote_id = existing_remote_id
        else:
            name = key.rsplit("/", 1)[-1]
            meta = self._with_fresh_folders(lambda: self._upload_new(
                name, self._folder_id(_parent(key)), src, size, media_type,
                on_sent))
            remote_id = str(meta["id"])
        return remote_id, str(meta.get("version", "")) or "0"

    # ------------------------------------------------------------------ descargas
    def _open_stream(self, entry: IndexEntry, start: int,
                     n: int) -> Iterator[bytes]:
        """Abre la descarga YA y devuelve el cuerpo como iterador.

        La request sale antes de devolver: un token revocado o Drive caido
        levanta aca, cuando `/api/audio` todavia puede contestar 503/502. Si
        saliera recien al iterar, los headers del 206 ya se habrian mandado y
        solo quedaria cortar la conexion.
        """
        if n <= 0:
            return iter(())
        end = start + n - 1
        stream = self._stream("GET", f"{DRIVE_FILES}/{entry.remote_id}",
                              params={"alt": "media"},
                              headers={"Range": f"bytes={start}-{end}"})
        resp = stream.__enter__()
        try:
            whole = start == 0 and n == entry.size
            if resp.status_code != 206 and not (
                    resp.status_code == 200 and whole):
                raise httpx.HTTPStatusError(
                    f"Drive devolvio {resp.status_code} para un rango",
                    request=resp.request, response=resp)
        except BaseException:
            stream.__exit__(None, None, None)
            raise
        return _RemoteBody(stream, resp, n)

    @contextmanager
    def _stream_whole(self, entry: IndexEntry) -> Iterator[httpx.Response]:
        """Descarga entera de `entry` en streaming (`alt=media`)."""
        with self._stream("GET", f"{DRIVE_FILES}/{entry.remote_id}",
                          params={"alt": "media"}) as resp:
            yield resp

    # -------------------------------------------------------------------- borrado
    def _trash(self, remote_id: str) -> None:
        """Manda el archivo a la papelera: NULLA en vez de borrar de verdad."""
        self._request("PATCH", f"{DRIVE_FILES}/{remote_id}",
                      json={"trashed": True})

    # ---------------------------------------------------------------------- cuota
    def _quota_remote(self) -> tuple[int | None, int]:
        """`(limit, usage)` de `about.get`. Funciona con el scope `drive.file`.

        `usage` es todo lo de la cuenta (Drive, Gmail y Fotos comparten los
        15 GB); `limit` es None en cuentas sin tope.
        """
        resp = self._request("GET", "https://www.googleapis.com/drive/v3/about",
                             params={"fields": "storageQuota"})
        sq = resp.json().get("storageQuota") or {}
        limit = sq.get("limit")
        return (int(limit) if limit else None, int(sq.get("usage") or 0))

    def _listens_account(self) -> str | None:
        """`user.permissionId` de `about.get`: el mismo en cada inicio de sesion
        de una cuenta, tambien con el scope `drive.file`."""
        resp = self._request("GET", "https://www.googleapis.com/drive/v3/about",
                             params={"fields": "user(permissionId)"},
                             timeout=10.0)
        try:
            found = resp.json()["user"]["permissionId"]
        except (ValueError, KeyError, TypeError):
            return None
        return found if isinstance(found, str) and found else None

    def _ref_alive(self, ref: str) -> bool:
        meta = self._metadata(ref)
        return bool(meta and not meta.get("trashed")
                    and self._folders.get("") in (meta.get("parents") or []))

    def describe(self) -> str:
        return f"Google Drive: {self.folder_name}"


def drive_storage_from_env() -> DriveStorage:
    """Arma el adapter de Drive con la configuracion del entorno.

    UN cliente HTTP de vida larga compartido por el origen de tokens, las
    descargas y las subidas: reusar la conexion TLS es lo que mantiene el primer
    audio por debajo de 1 s (ADR 0002, actualizacion de la sesion 7).

    El origen del token depende de la plataforma: en la PC sale del
    `oauth_clients.json` + `TokenStore` + refresh; en Android lo empuja Kotlin al
    `StaticTokenSource` del proceso, y ese archivo no se lee nunca (ahi no hay
    client secret que leer).
    """
    tokens: TokenSource
    if is_android():
        tokens = android_tokens()
        client = KeepAliveClient(timeout=httpx.Timeout(60.0, connect=15.0),
                                 follow_redirects=False)
    else:
        provider = google_provider()
        store = TokenStore(default_token_dir(), default_protector())
        client = KeepAliveClient(timeout=httpx.Timeout(60.0, connect=15.0),
                                 follow_redirects=False)
        tokens = StoredTokenSource(provider, store, provider.name, client)
    cache = AudioCache(
        default_cache_dir(),
        budget_bytes=int(os.getenv("SPITIFO_CACHE_BYTES", 2 * 1024 ** 3)))
    data_dir = default_data_dir()
    device_id = default_device_id(data_dir)
    # Copia local de los archivos chicos y de los ids de carpeta: el arranque
    # solo baja lo que cambio desde la ultima vez.
    snapshot = SmallFileSnapshot(snapshot_dir(data_dir, "drive", FOLDER_NAME))
    return DriveStorage(tokens, client, device_id, cache=cache,
                        snapshot=snapshot)
