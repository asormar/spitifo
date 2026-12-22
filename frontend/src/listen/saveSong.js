import { useMemo, useState } from "react";
import { resultOf } from "../player/savedTrack.js";
import { songFromResult, songIdOf } from "../shared/songId.js";
import { resolveResult } from "../download/resolveResult.js";
import { trackSpec } from "../download/albumText.js";
import { queueStore } from "../download/queueStore.js";
import { autoDownload } from "../settings/autoDownload.js";
import { removeEntry } from "./deleteSong.js";
import { saved, useSaved } from "./saved.js";
import { useListen } from "./ListenProvider.jsx";
import { canSaveResult, heartState, ownedEntryFor, saveNotice, shouldEnqueue } from "./saveLogic.js";

/* ---------------------------------------------------------------------------
   GUARDAR DESDE BUSCAR Y DESDE AHORA SUENA

   El corazon de una fila y el del reproductor comparten la mismasecuencia:
   saber si ya esta guardado, resolver el resultado que todavia no tiene id,
   guardar con foto optimista y, si el ajuste esta encendido, encolar la
   descarga sin repetir lo que ya esta bajado.
   ------------------------------------------------------------------------- */

/* La cola espera la forma de item de /api/downloads, no la cancion guardada.
   `resultOf` reconstruye el resultado de Buscar a partir del registro. */
export function autoDownloadSpec(song, result, { downloaded = false } = {}) {
  return shouldEnqueue({ enabled: autoDownload.get(), downloaded })
    ? trackSpec(song ? resultOf(song) : result, "")
    : null;
}

export function maybeAutoDownload(song, result, options) {
  const spec = autoDownloadSpec(song, result, options);
  if (spec) queueStore.enqueue({ items: [spec] });
  return Boolean(spec);
}

export function maybeAutoDownloadMany(pairs) {
  const items = pairs
    .map(([song, result, options]) => autoDownloadSpec(song, result, options))
    .filter(Boolean);
  if (items.length) queueStore.enqueue({ items });
  return items.length;
}

/* Guarda unos resultados de Buscar y devuelve su clave de biblioteca: la fila
   que ya tienen (`lib`: entries y byKey) o, si no, el id guardado (el archivo
   si el registro ya lo trae). Los que aun no tienen id se resuelven y los que
   faltan en el registro se guardan en una sola PUT, encolando la descarga si el
   ajuste esta encendido. Es el UNICO camino de guardar un resultado: el
   corazon, «Guardar» del menu y «Añadir a una lista» pasan por aqui. `null` si
   no se pudo guardar; `fresh` son los ids que guardo esta llamada y `skipped`
   los que no tienen identidad (un avance de 30 s). */
export async function saveResults(results, query = "", lib = {}) {
  const known = saved.getState().byId;
  const rows = await Promise.all(results.map(async (t) => {
    const owned = ownedEntryFor(t, lib.entries, known, lib.byKey);
    if (owned) return { key: owned.key };
    const resolved = await resolveResult(t, query).catch(() => null);
    const song = resolved && songFromResult(resolved);
    return song && { song, resolved };
  }));
  const found = rows.filter((r) => r?.song);
  const fresh = found.filter((r) => !known.has(r.song.id));
  if (!rows.some(Boolean)) return null;
  if (fresh.length && !(await saved.saveAll(fresh.map((r) => r.song)))) return null;
  maybeAutoDownloadMany(fresh.map((r) => [r.song, r.resolved, { downloaded: false }]));
  const now = saved.getState().byId;
  return {
    keys: rows.filter(Boolean).map((r) => r.key || now.get(r.song.id)?.file_key || r.song.id),
    fresh: fresh.map((r) => r.song.id),
    skipped: rows.filter((r) => !r).length,
  };
}

/* `t` es un resultado de Buscar; `track` es la pista del motor. Los dos llegan
   aqui y devuelven lo mismo: si se pinta el corazon, si esta lleno y que hacer
   al tocarlo. */
export function useSaveTarget({ t = null, track = null, query = "" } = {}) {
  const savedById = useSaved((s) => s.byId);
  const listen = useListen();
  const [busy, setBusy] = useState(false);
  /* El corazon se llena en el mismo frame del toque (optimista): guardar de
     verdad tarda un viaje de red. Se borra en cuanto la operacion termina
     (exito: el estado real ya coincide; fallo: vuelve atras). */
  const [optimistic, setOptimistic] = useState(null);
  const result = track?.result || t || null;
  const kind = track?.kind || (result ? "stream" : null);
  const model = listen?.model;
  /* Una fila de Buscar por resultado: la busqueda en la biblioteca se hace una
     vez por cambio de biblioteca o de registro, no en cada repintado. */
  const entry = useMemo(
    () => (track && !result
      ? model?.byKey?.get(track.sid || track.key) || null
      : ownedEntryFor(result, model?.entries, savedById, model?.byKey)),
    [track, result, model, savedById]
  );
  const id = songIdOf(result) || (!result && track?.sid ? track.sid : null);
  const stored = Boolean(
    (id && savedById.has(id)) ||
      (track?.sid && savedById.has(track.sid)) ||
      entry
  );
  const full = kind === "library" || (!track && canSaveResult(result)) ||
    (track?.kind === "stream" && Boolean(track.sid || track.made));
  const realState = heartState({ kind, full, saved: stored, owned: Boolean(entry) });
  const state = optimistic === null ? realState : { ...realState, filled: optimistic };
  const title = track?.title || result?.title || entry?.title || "sin título";
  /* Quitarla borra su archivo: antes de hacerlo se pregunta (Overlays). */
  const asks = state.filled && Boolean(entry?.downloaded);

  const toggle = async (anchor) => {
    if (busy) return;
    if (asks) {
      /* El menu que llama aqui se cierra en esta misma vuelta: la pregunta
         espera a que ya no este, o seria ella la que se cerrase. */
      await null;
      listen.ctx.openMenu(entry.key, anchor?.isConnected ? anchor : null, "delsong");
      return;
    }
    setBusy(true);
    setOptimistic(!realState.filled);
    const deps = {
      show: listen?.ctx?.show,
      hideKeys: listen?.ctx?.hideKeys,
      restoreFiles: listen?.ctx?.restoreFiles,
      refreshLibrary: listen?.ctx?.refreshLibrary,
    };
    if (realState.filled) {
      removeEntry(
        entry || (track ? { key: track.key, sid: track.sid, title, downloaded: false } : null),
        deps
      );
      setBusy(false);
      setOptimistic(null);
      return;
    }
    if (!(await saveResults([result], query, { entries: model?.entries, byKey: model?.byKey }))?.keys.length) {
      deps.show?.(saveNotice.fail(title));
      setOptimistic(null);
      setBusy(false);
      return;
    }
    deps.show?.(saveNotice.ok);
    setOptimistic(null);
    setBusy(false);
  };

  return { ...state, title, asks, toggle };
}
