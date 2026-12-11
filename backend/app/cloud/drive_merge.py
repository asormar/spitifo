"""Juntar dos carpetas `Spitifo` de Drive en una (T60).

**Mover, nunca copiar ni borrar.** `files.update` con `addParents` y
`removeParents` conserva el id, asi que los indices siguen apuntando bien sin
reescribir nada. Lo unico que va a la papelera es la carpeta vieja, y solo
cuando no le queda ningun archivo.

Los archivos chicos de la vieja se mueven con otro nombre
(`playlists-<dev>~<marca>.json`): los lectores los juntan como un dispositivo
mas y ninguno real los toma por suyo, haya o no uno con el mismo nombre en la
nueva. La marca sale del id de la carpeta vieja, asi que repetir el juntado (o
hacerlo desde dos dispositivos) da los mismos nombres.

El avance es lo que queda en la vieja: tras un corte se sigue listando. Un
archivo local (`drive-merge-<dev>.json`) recuerda que el usuario lo pidio, para
seguirlo en el proximo arranque.

`DriveStorage` hereda de `FolderMerge`. Modulo neutral: no importa starlette.
"""
from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import re
import threading
import time
from dataclasses import replace
from pathlib import Path
from typing import Callable

import httpx

from ..art import ArtBook, ArtFormatError
from ..config import AUDIO_EXTS, VIDEO_EXTS
from ..fileinfo import FILEINFO_PREFIX
from ..listens import MONTH_PREFIX
from ..playlists import PlaylistBook, PlaylistFormatError
from ..saved import SavedBook, SavedFormatError
from ..silence import SILENCE_PREFIX
from .base import (ART_PREFIX, INDEX_PREFIX, LIBRARY_PREFIX, PLAYLIST_PREFIX,
                   RETRY_STATUS, SMALL_PREFIXES)
from .index_journal import (PREFIX as JOURNAL_PREFIX, apply_changes,
                            journal_path, shared_journal)
from .library_index import IndexEntry, IndexFormatError, LibraryIndex
from .tokens import AccountChanged

log = logging.getLogger(__name__)

DRIVE_FILES = "https://www.googleapis.com/drive/v3/files"
FOLDER_MIME = "application/vnd.google-apps.folder"

#: Cuanto vale en memoria la cuenta de lo que hay en la otra carpeta.
SPLIT_TTL = 60.0
#: Pasadas de movimientos antes de rendirse si siguen llegando archivos.
PASSES = 3

_BOOKS = ((INDEX_PREFIX, LibraryIndex, IndexFormatError),
          (PLAYLIST_PREFIX, PlaylistBook, PlaylistFormatError),
          (LIBRARY_PREFIX, SavedBook, SavedFormatError),
          (ART_PREFIX, ArtBook, ArtFormatError))
_MONTHLY = (MONTH_PREFIX, FILEINFO_PREFIX, SILENCE_PREFIX)
_MONTH_TAIL = re.compile(r"(-\d{4}-\d{2})?\.json$")


class MergeRefused(RuntimeError):
    """No se puede juntar desde aqui (la carpeta en uso no es la que gana, o la
    vieja no se vacia)."""


def merged_name(name: str, loser: str) -> str:
    """El nombre con que un archivo chico de la carpeta `loser` entra en la
    otra. Lo que no es un archivo chico conserva el suyo."""
    if not (name.startswith(SMALL_PREFIXES) and name.endswith(".json")):
        return name
    mark = "~" + hashlib.sha256(loser.encode("utf-8")).hexdigest()[:8]
    # Las escuchas y los veredictos llevan el mes al final: la marca va antes.
    month = (_MONTH_TAIL.search(name).group(0)
             if name.startswith(_MONTHLY) else ".json")
    return f"{name[:-len(month)]}{mark}{month}"


def _is_song(key: str) -> bool:
    return (Path(key).suffix.lower() in (*AUDIO_EXTS, *VIDEO_EXTS)
            and not any(part.startswith(".") for part in key.split("/")))


def _hidden_by_delete(here: dict, there: dict) -> list:
    """Lo vivo de una carpeta que un borrado mas nuevo de la OTRA esconderia al
    juntarlas, con una hora posterior a ese borrado. Cada borrado fue de la
    copia de su carpeta: lo que hoy se ve en cualquiera se sigue viendo."""
    out = []
    for key in here.keys() & there.keys():
        dead, live = sorted((here[key], there[key]),
                            key=lambda r: not r.deleted)
        if dead.deleted and not live.deleted \
                and dead.updated_at >= live.updated_at:
            out.append(replace(live, updated_at=math.nextafter(
                dead.updated_at, math.inf)))
    return out


def _is_folder(item: dict) -> bool:
    return item.get("mimeType") == FOLDER_MIME


class FolderMerge:
    """Detectar la division, juntar y recuperar los diarios de la vieja."""

    def _merge_init(self) -> None:
        #: Las `Spitifo` de la raiz que vio la ultima busqueda.
        self._root_ids: list[str] = []
        self._merge_run = threading.Lock()
        #: Estado del juntado en curso o del ultimo (None = ninguno).
        self._merge_state: dict | None = None
        self._merge_thread: threading.Thread | None = None
        self._split_seen: tuple[float, dict | None] | None = None
        #: La biblioteca cuyos diarios huerfanos ya se revisaron.
        self._orphans_of: str | None = None
        #: Se llama al terminar de juntar (para tirar caches de fuera).
        self.on_merged: Callable[[], None] | None = None

    # ------------------------------------------------------------- la marca
    def _marker_path(self) -> Path:
        return self._journal_dir / f"drive-merge-{self.device_id}.json"

    def _read_marker(self) -> dict | None:
        """El juntado que el usuario pidio y no termino, si es de la carpeta en
        uso (otra cuenta tiene otra)."""
        try:
            marker = json.loads(self._marker_path().read_text("utf-8"))
        except (OSError, ValueError):
            return None
        if (not isinstance(marker, dict)
                or marker.get("winner") != self._folders.get("")):
            return None
        return marker

    def _write_marker(self, marker: dict) -> None:
        path = self._marker_path()
        tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp.write_text(json.dumps(marker), encoding="utf-8")
            os.replace(tmp, path)
        except OSError as exc:
            # Sin ella se junta igual; solo no sigue solo si se corta.
            log.warning("no se pudo anotar el juntado en curso: %s", exc)

    # -------------------------------------------------------------- consulta
    def merge_status(self) -> dict | None:
        """Lo que Ajustes muestra: None si no hay nada que juntar.

        Sin division no pide nada: sale de lo que ya vio la busqueda de la
        carpeta. Un juntado cortado sigue al consultarlo.
        """
        state = self._merge_state
        if state is not None:
            return dict(state)
        if self._read_marker() is not None:
            return self.start_merge()
        if len(self._root_ids) < 2:
            return None
        seen = self._split_seen
        if seen is None or self._clock() - seen[0] >= SPLIT_TTL:
            seen = self._split_seen = (self._clock(), self._find_split())
        return None if seen[1] is None else dict(seen[1])

    def _find_split(self) -> dict | None:
        winner = self._folders.get("")
        used = [i for i in self._root_ids if self._has_children(i)]
        if not used or used[0] != winner:
            return None
        losers = used[1:]
        if not losers:
            self._root_ids = [winner]
            return None
        # Tambien sin nada oculto (solo repetidas o historial): si no, esa
        # carpeta se quedaria para siempre sin forma de juntarla. Ajustes lo
        # dice sin cifras.
        return {"state": "split", "losers": losers,
                **self._hidden_counts(losers)}

    def _small_in(self, folder_id: str) -> list[dict]:
        names = " or ".join(f"name contains '{p}'" for p, _b, _e in _BOOKS)
        return list(self._listed({
            "q": f"({names}) and '{folder_id}' in parents and trashed=false",
            "fields": "nextPageToken,files(id,name)", "pageSize": 1000}))

    def _books_of(self, folder_id: str) -> list:
        """`[indice, listas, guardadas, imagenes]` de una carpeta, con lo que
        este dispositivo tenga pendiente de subirle."""
        books = [book() for _p, book, _e in _BOOKS]
        for item in self._small_in(folder_id):
            for i, (prefix, book, error) in enumerate(_BOOKS):
                if not str(item["name"]).startswith(prefix):
                    continue
                data = self._read_file(str(item["id"]))
                try:
                    books[i] = books[i].merge(book.from_bytes(data))
                except error as exc:
                    log.warning("ilegible %s (se mueve igual): %s",
                                item["name"], exc)
        pending = shared_journal(journal_path(
            self._journal_dir, self.device_id, folder_id))
        changes, _seq = pending.snapshot()
        books[0] = apply_changes(books[0], changes or {})
        return books

    def _mine(self, force: bool = False) -> list:
        return [self._load_index(force=force),
                self.load_playlists(force=force),
                self.load_saved(force=force), self.load_art(force=force)]

    def _hidden_counts(self, losers: list[str]) -> dict:
        """Cuanto se ve solo en las otras carpetas."""
        index, lists, saved, _art = self._mine()
        theirs = [self._books_of(loser) for loser in losers]
        songs = {e.key: e for e in index.live() if _is_song(e.key)}
        hidden: set[str] = set()
        repeated: set[str] = set()
        playlists: set[str] = set()
        kept: set[str] = set()
        for their_index, their_lists, their_saved, _their_art in theirs:
            for entry in their_index.live():
                if not _is_song(entry.key):
                    continue
                if entry.key not in songs:
                    hidden.add(entry.key)
                elif songs[entry.key].remote_id != entry.remote_id:
                    repeated.add(entry.key)
            mine = {p.id for p in lists.live()}
            playlists |= {p.id for p in their_lists.live()
                          if not p.is_folder and p.id not in mine}
            mine = {s.id for s in saved.live()}
            kept |= {s.id for s in their_saved.live() if s.id not in mine}
        return {"songs": len(hidden), "playlists": len(playlists),
                "saved": len(kept), "repeated": len(repeated)}

    # ---------------------------------------------------------------- juntar
    def start_merge(self) -> dict | None:
        """Junta en segundo plano; con uno ya en curso, informa ese."""
        if self._merge_run.acquire(blocking=False):
            self._begin()
            self._merge_thread = threading.Thread(
                target=self._run_merge, name="drive-merge", daemon=True)
            self._merge_thread.start()
        state = self._merge_state
        return None if state is None else dict(state)

    def merge_folders(self) -> dict | None:
        """Como `start_merge`, pero en este hilo. Devuelve como termino."""
        if self._merge_run.acquire(blocking=False):
            self._begin()
            self._run_merge()
        state = self._merge_state
        return None if state is None else dict(state)

    def wait_merge(self, timeout: float | None = None) -> None:
        thread = self._merge_thread
        if thread is not None:
            thread.join(timeout)

    def resume_merge(self) -> None:
        """Al arrancar: sigue el juntado que quedo a medias."""
        if (self._marker_path().exists() and self._folder_id("")
                and self._read_marker() is not None):
            self.start_merge()

    def dismiss_merge(self) -> None:
        """«Entendido»: el resultado ya se vio."""
        state = self._merge_state
        if state is not None and state["state"] == "done":
            self._merge_state = None

    def _begin(self) -> None:
        previous = self._merge_state or {}
        self._merge_state = {
            "songs": 0, "playlists": 0, "saved": 0, "repeated": 0,
            "moved": 0, "total": 0, **previous,
            "state": "running", "error": None}

    def _progress(self, **changes) -> None:
        # Un dict nuevo cada vez: otro hilo lo copia sin lock.
        self._merge_state = {**self._merge_state, **changes}

    def _run_merge(self) -> None:
        """El cuerpo, con `_merge_run` tomado. No levanta: queda en el estado."""
        try:
            if not self._merge():
                self._merge_state = None
        except Exception as exc:
            offline = isinstance(exc, httpx.TransportError) or (
                isinstance(exc, httpx.HTTPStatusError)
                and exc.response.status_code in RETRY_STATUS)
            log.warning("no se pudo terminar de juntar las carpetas: %s: %s",
                        type(exc).__name__, exc)
            self._progress(state="error",
                           error="offline" if offline else "other")
        finally:
            self._merge_run.release()

    def _check_merging(self) -> None:
        """Cambiar de cuenta o de almacenamiento corta el juntado."""
        if self._retired:
            raise AccountChanged("el adapter ya no esta")
        self.check_account()

    def _merge(self) -> bool:
        """Mueve todo a la carpeta en uso. False si no habia nada que juntar."""
        self._check_merging()
        winner = self._folder_id("")
        ids = self._folders_named("root", self.folder_name)
        used = [i for i in ids if self._has_children(i)]
        marker = self._read_marker()
        asked = marker["losers"] if marker else []
        losers = [i for i in ids if i != winner and (i in used or i in asked)]
        if not losers and marker is None:
            return False
        if losers and (winner not in ids or used[:1] != [winner]):
            raise MergeRefused(
                f"la carpeta en uso ({winner}) no es la que gana: {ids}")

        sizes: dict[str, int] = {}
        left = sum(self._count(loser, sizes) for loser in losers)
        if marker is None:
            marker = {"winner": winner, "total": left,
                      **self._hidden_counts(losers)}
        marker["losers"] = losers
        marker["total"] = max(marker["total"], left)
        self._write_marker(marker)
        counts = {k: marker[k]
                  for k in ("songs", "playlists", "saved", "repeated")}
        self._progress(**counts, total=marker["total"],
                       moved=marker["total"] - left)
        log.info("juntando %s en %s: %d archivos (%s)", ", ".join(losers),
                 winner, left, counts)

        # Una vez por carpeta: al seguir tras un corte, un borrado hecho
        # despues de confirmar se respeta.
        kept = marker.setdefault("kept", [])
        if new := [loser for loser in losers if loser not in kept]:
            self._keep_visible(new)
            kept += new
            self._write_marker(marker)
        for loser in losers:
            for _ in range(PASSES):
                self._move_into(loser, winner, sizes, top=loser)
                sizes.clear()
                left = self._count(loser, sizes)
                if not left:
                    break
                self._progress(total=max(self._merge_state["total"],
                                         self._merge_state["moved"] + left))
            self._forget_merged(winner)
            if left:
                raise MergeRefused(f"a {loser} le quedan {left} archivos: "
                                   "no va a la papelera")
            # Justo despues de ver que no le queda nada.
            self._check_merging()
            self._trash(loser)
            log.info("carpeta vieja %s vacia: a la papelera (todo en %s)",
                     loser, winner)
        # El diario pendiente de la vieja pasa a esta antes de dar por hecho.
        self._orphans_of = None
        self._mine(force=True)
        self.compact_index_journal()
        self._root_ids = [winner]
        self._split_seen = None
        self._marker_path().unlink(missing_ok=True)
        self._progress(state="done", moved=self._merge_state["total"])
        if self.on_merged is not None:
            self.on_merged()
        return True

    def _keep_visible(self, losers: list[str]) -> None:
        """ANTES de mover: lo que un borrado de la otra carpeta esconderia se
        vuelve a escribir en los archivos propios de este dispositivo."""
        mine = self._mine(force=True)
        entries: list[IndexEntry] = []
        lists, songs, images = [], [], []
        for loser in losers:
            theirs = self._books_of(loser)
            entries += [e for e in _hidden_by_delete(mine[0].entries,
                                                     theirs[0].entries)
                        if self._file_alive(e.remote_id)]
            lists += _hidden_by_delete(mine[1].playlists, theirs[1].playlists)
            songs += _hidden_by_delete(mine[2].songs, theirs[2].songs)
            images += _hidden_by_delete(mine[3].records, theirs[3].records)
        if entries or lists or songs or images:
            log.info("se mantienen visibles frente a un borrado de %s: %d "
                     "archivos, %d listas, %d guardadas, %d imagenes",
                     ", ".join(losers), len(entries), len(lists), len(songs),
                     len(images))
        for save, found in ((self._write_own, entries),
                            (self.save_playlist, lists),
                            (self.save_saved, songs),
                            (self.save_art, images)):
            if found:
                save(lambda book, found=found: [book.upsert(r)
                                                for r in found])

    def _children(self, folder_id: str) -> list[dict]:
        return list(self._listed({
            "q": f"'{folder_id}' in parents and trashed=false",
            "fields": "nextPageToken,files(id,name,mimeType,createdTime)",
            "pageSize": 1000}))

    def _count(self, folder_id: str, sizes: dict[str, int]) -> int:
        """Archivos (no carpetas) que cuelgan de `folder_id`."""
        total = 0
        for item in self._children(folder_id):
            total += (self._count(str(item["id"]), sizes)
                      if _is_folder(item) else 1)
        sizes[folder_id] = total
        return total

    def _move_into(self, source: str, target: str, sizes: dict[str, int],
                   top: str | None = None) -> None:
        """Pasa el contenido de `source` a `target`. Una carpeta sin homonima
        se mueve entera; con homonima, se juntan sus hijos. `top` es la carpeta
        vieja cuando `source` es ella."""
        items = self._children(source)
        # Despues de `items`: lo que otro movio entre medio sale en los dos.
        there = self._children(target)
        ids = {str(f["id"]) for f in there}
        if top:
            # Los indices al final: hasta entonces la nueva no muestra nada a
            # medio mover.
            items.sort(key=lambda f: (
                not _is_folder(f),
                str(f["name"]).startswith(SMALL_PREFIXES),
                str(f["name"]).startswith(INDEX_PREFIX)))
        for item in items:
            item_id, name = str(item["id"]), str(item["name"])
            if item_id == target or item_id in ids:
                continue
            if not _is_folder(item):
                self._move(item_id, source, target,
                           merged_name(name, top) if top else name)
                self._advance(1)
                continue
            same = sorted((f for f in there
                           if _is_folder(f) and f["name"] == name),
                          key=lambda f: (str(f.get("createdTime", "")),
                                         str(f["id"])))
            if same:
                self._move_into(item_id, self._pick_folder(
                    [str(f["id"]) for f in same], name), sizes)
            else:
                self._move(item_id, source, target, name)
                self._advance(sizes.get(item_id, 0))
                there.append(item)

    def _advance(self, files: int) -> None:
        state = self._merge_state
        self._progress(moved=min(state["total"], state["moved"] + files))

    def _move(self, file_id: str, source: str, target: str,
              name: str) -> None:
        self._check_merging()
        try:
            self._request(
                "PATCH", f"{DRIVE_FILES}/{file_id}",
                params={"addParents": target, "removeParents": source,
                        "fields": "id,parents"},
                json={"name": name})
        except httpx.HTTPStatusError as exc:
            # Otro dispositivo pudo moverlo primero.
            if (exc.response.status_code not in (400, 403, 404)
                    or target not in (self._metadata(file_id) or {}).get(
                        "parents", ())):
                raise
        log.info("movido %s (%r) de %s a %s", file_id, name, source, target)

    def _metadata(self, file_id: str) -> dict | None:
        """`parents` y `trashed` de un archivo; None si no existe."""
        resp = self._request("GET", f"{DRIVE_FILES}/{file_id}",
                             expect=(404,),
                             params={"fields": "id,parents,trashed"})
        return None if resp.status_code == 404 else resp.json()

    def _file_alive(self, file_id: str) -> bool:
        meta = self._metadata(file_id) if file_id else None
        return meta is not None and not meta.get("trashed")

    def _forget_merged(self, winner: str) -> None:
        """Los ids de subcarpetas y todo lo leido son de antes de mover."""
        with self._lock:
            self._folders.clear()
            self._folders[""] = winner
            self._persist_folders()
            self._quota_cache = None
        with self._small_lock:
            self._drop_warm_locked()
            self._missing.clear()
        self._fileinfo_cache = None
        self._silence_cache = None

    # -------------------------------------------------------------- diarios
    def _recover_journals(self, view: LibraryIndex) -> None:
        """Lo pendiente de subir a otra carpeta cuyos archivos YA estan en la
        biblioteca en uso (se juntaron) pasa a su diario.

        Se decide archivo por archivo, no por carpeta: lo de otra cuenta, lo de
        una carpeta borrada y lo que aun no se movio siguen esperando.
        """
        library = self._journal_library
        if not library or library == self._orphans_of or self._retired:
            return
        base = f"{JOURNAL_PREFIX}{self.device_id}"
        current = self._journal.path.name
        seen: dict[str, bool] = {library: True, "root": False}
        try:
            for path in (*self._journal_dir.glob(f"{base}.jsonl"),
                         *self._journal_dir.glob(f"{base}-*.jsonl")):
                if path.name == current or not path.stat().st_size:
                    continue
                other = shared_journal(path)
                changes, _seq = other.snapshot()
                keys = {key for key, value in (changes or {}).items()
                        if self._now_here(view.entries.get(key), value, seen)}
                if keys:
                    self._journal.absorb(other, only=keys)
                    log.info("%d cambios pendientes de %s pasan a %s",
                             len(keys), path.name, library)
            self._orphans_of = library
        except (httpx.HTTPError, OSError) as exc:
            log.warning("no se pudo revisar los diarios pendientes: %s", exc)

    def _now_here(self, shown: IndexEntry | None, value: object,
                  seen: dict[str, bool]) -> bool:
        if not isinstance(value, IndexEntry) or not value.remote_id:
            return False
        if value.deleted:
            # Su archivo esta en la papelera: vale si es el que aqui se ve.
            return shown is not None and shown.remote_id == value.remote_id
        meta = self._metadata(value.remote_id)
        if meta is None or meta.get("trashed"):
            return False
        return self._inside((meta.get("parents") or ["root"])[0], seen)

    def _inside(self, folder_id: str, seen: dict[str, bool]) -> bool:
        """True si `folder_id` cuelga de la biblioteca (`seen` la marca)."""
        if folder_id not in seen:
            seen[folder_id] = False  # corta un ciclo
            meta = self._metadata(folder_id)
            parents = (meta or {}).get("parents")
            seen[folder_id] = bool(parents) and self._inside(parents[0], seen)
        return seen[folder_id]
