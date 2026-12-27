import { useMemo, useRef, useState } from "react";
import { resultOf } from "../player/savedTrack.js";
import { songFromResult, songIdOf } from "../shared/songId.js";
import { needsResolve, resolveResult } from "../download/resolveResult.js";
import { trackSpec } from "../download/albumText.js";
import { queueStore } from "../download/queueStore.js";
import { autoDownload } from "../settings/autoDownload.js";
import { removeEntry } from "./deleteSong.js";
import { saved, useSaved } from "./saved.js";
import { useListen } from "./ListenProvider.jsx";
import { canSaveResult, heartState, ownedEntryFor, saveNotice, shouldEnqueue, stillSaved } from "./saveLogic.js";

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
  const { ctx = {}, model = {} } = useListen() || {};
  /* El corazon se llena en el mismo frame del toque: con id, por la foto
     optimista de saved.js; sin el (hay que resolverlo), por este { key }, que
     al guardarse aprende el id. `key`: el del reproductor cambia de cancion. */
  const [liked, setLiked] = useState(null);
  /* El ultimo toque de cada cancion: manda el, no el que tarde mas. */
  const last = useRef({}).current;
  const now = track || {};
  const result = now.result || t || null;
  const kind = now.kind || (result ? "stream" : null);
  /* Una fila de Buscar por resultado: la busqueda en la biblioteca se hace una
     vez por cambio de biblioteca o de registro, no en cada repintado. */
  const entry = useMemo(
    () => (track && !result
      ? stillSaved(model.byKey?.get(track.sid || track.key), savedById) || null
      : ownedEntryFor(result, model.entries, savedById, model.byKey)),
    [track, result, model, savedById]
  );
  const key = now.key || result?.source_id;
  const like = liked?.key === key ? liked : null;
  const id = songIdOf(result) || (!result && now.sid) || like?.sid;
  const stored = Boolean(
    savedById.has(id) ||
      savedById.has(now.sid) ||
      entry
  );
  const full = kind === "library" || (!track && canSaveResult(result)) ||
    (now.kind === "stream" && Boolean(now.sid || now.made));
  const realState = heartState({ kind, full, saved: stored, owned: Boolean(entry) });
  const state = like && !like.sid ? { ...realState, filled: true } : realState;
  const title = now.title || result?.title || entry?.title || "sin título";
  /* Quitarla borra su archivo: antes de hacerlo se pregunta (Overlays). */
  const asks = state.filled && Boolean(entry?.downloaded);

  const toggle = async (anchor) => {
    if (asks) {
      /* El menu que llama aqui se cierra en esta misma vuelta: la pregunta
         espera a que ya no este, o seria ella la que se cerrase. */
      await null;
      ctx.openMenu(entry.key, anchor?.isConnected ? anchor : null, "delsong");
      return;
    }
    const me = (last[key] = { on: !state.filled });
    if (!me.on) {
      setLiked(null);
      if (realState.filled) removeEntry(entry || { sid: savedById.has(id) ? id : now.sid, title }, ctx);
      return;
    }
    setLiked({ key, sid: !needsResolve(result) && id });
    const out = await saveResults([result], query, model);
    const sid = out?.fresh[0];
    if (last[key] !== me) {
      /* Se toco otra vez antes de saber que cancion era. */
      if (!last[key].on && saved.getState().byId.has(sid)) removeEntry({ sid, title }, ctx);
      return;
    }
    if (!out?.keys.length) {
      ctx.show?.(saveNotice.fail(title));
      setLiked(null);
      return;
    }
    ctx.show?.(saveNotice.ok);
    setLiked(sid ? { key, sid } : null);
  };

  return { ...state, title, asks, toggle };
}
