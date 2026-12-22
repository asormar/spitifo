import { useSyncExternalStore } from "react";
import { API, JSON_HEADERS } from "../shared/api.js";
import * as savedModule from "../listen/saved.js";

/* ---------------------------------------------------------------------------
   IMPORTACIONES (T115)

   Lo pequeño que necesitan Ajustes, Tu biblioteca y la cola mientras se
   completa una importación: los lotes, el progreso y las canciones que el
   backend fue completando. Mientras hay algo en marcha pregunta cada poco
   (`/api/import/status?since=`) y aplica al registro de guardadas solo lo que
   cambió, sin recargar la biblioteca entera. La pantalla de importar va en su
   propio chunk; esto no. Módulo sin window/document: se prueba en Node.
   ------------------------------------------------------------------------- */

const POLL_MS = 1500;
const EMPTY = { ready: false, batches: [], artists: [], running: false, offline: false, rev: -1 };

export function createImports({ fetchFn = (...a) => fetch(...a), store = null, timers = globalThis } = {}) {
  let state = EMPTY;
  const listeners = new Set();
  let timer = null;
  let flying = null;
  let asked = new Set();
  let askTimer = null;

  const emit = (patch) => {
    state = { ...state, ...patch };
    listeners.forEach((fn) => fn());
  };
  const subscribe = (fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  };

  /* Artistas que se siguen: se piden al cambiar los lotes que los trajeron, no
     en cada pregunta. `hidden`: los que se dejan de seguir y aun se pueden
     deshacer. */
  let followed = [];
  let followedOf = "";
  const hidden = new Set();
  const paintArtists = () => emit({ artists: followed.filter((name) => !hidden.has(name)) });
  const loadArtists = (batches) => {
    const of = batches.filter((b) => b?.counts?.artists).map((b) => b.id).join();
    if (of === followedOf) return undefined;
    followedOf = of;
    if (!of) {
      followed = [];
      return paintArtists();
    }
    return Promise.resolve()
      .then(() => fetchFn(`${API}/import/artists`))
      .then(async (r) => {
        if (!r.ok) throw new Error("http");
        const d = await r.json();
        /* Si entre tanto cambiaron los lotes, vale la peticion nueva. */
        if (followedOf !== of) return;
        followed = (d.artists || []).map((a) => a.name);
        paintArtists();
      })
      .catch(() => {
        if (followedOf === of) followedOf = null;
      });
  };

  /* Dejar de seguir: se oculta ya; se escribe con `commit` o vuelve con `undo`. */
  const unfollow = (name) => {
    hidden.add(name);
    paintArtists();
    const undo = () => {
      hidden.delete(name);
      paintArtists();
    };
    const commit = async () => {
      const r = await Promise.resolve()
        .then(() => fetchFn(`${API}/import/unfollow`, {
          method: "POST",
          headers: JSON_HEADERS,
          body: JSON.stringify({ name }),
        }))
        .catch(() => null);
      if (r?.ok) followed = followed.filter((n) => n !== name);
      undo();
      return Boolean(r?.ok);
    };
    return { undo, commit };
  };

  const schedule = () => {
    timers.clearTimeout(timer);
    timer = state.running ? timers.setTimeout(refresh, POLL_MS) : null;
  };

  /* Una sola petición a la vez; el resultado decide si se vuelve a preguntar. */
  function refresh() {
    if (flying) return flying;
    const since = state.rev;
    flying = Promise.resolve()
      .then(() => fetchFn(`${API}/import/status?since=${since}`))
      .then(async (r) => {
        if (!r.ok) throw new Error("http");
        const d = await r.json();
        /* El almacén se busca aquí y no al importar: los tests que simulan
           saved.js sin él siguen cargando este módulo. */
        const lib = store || savedModule.saved;
        if (d.reload) lib.load(true);
        else {
          if (d.songs?.length) lib.restore(d.songs);
          if (d.removed?.length) lib.hide(d.removed);
        }
        emit({
          ready: true,
          batches: Array.isArray(d.batches) ? d.batches : [],
          running: Boolean(d.running),
          offline: Boolean(d.offline),
          rev: Number.isInteger(d.rev) ? d.rev : state.rev,
        });
        return loadArtists(state.batches);
      })
      .catch(() => emit({ ready: true }))
      .finally(() => {
        flying = null;
        schedule();
      });
    return flying;
  }

  /* Lo que está a la vista o en la cola se completa primero. Se juntan los
     pedidos de un instante en uno solo. */
  let pending = [];
  let pendingSources = false;
  const prioritize = (ids, sources = false) => {
    const fresh = (ids || []).filter((id) => typeof id === "string" && id.startsWith("imp:") && !asked.has(id));
    if (!fresh.length) return;
    fresh.forEach((id) => asked.add(id));
    if (asked.size > 3000) asked = new Set(fresh);
    pending.push(...fresh);
    pendingSources = pendingSources || sources;
    if (askTimer) return;
    askTimer = timers.setTimeout(() => {
      const batch = pending.slice(0, 200);
      const withSources = pendingSources;
      pending = [];
      pendingSources = false;
      askTimer = null;
      fetchFn(`${API}/import/prioritize`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ ids: batch, sources: withSources }),
      }).catch(() => {});
    }, 250);
  };

  /* Tras importar o borrar: se pregunta ya y, si hay algo en marcha, se sigue. */
  const started = () => {
    emit({ running: true });
    return refresh();
  };

  return {
    subscribe,
    getState: () => state,
    refresh,
    started,
    prioritize,
    unfollow,
    forget: (id) => asked.delete(id),
  };
}

export const imports = createImports();

export function useImports(selector = (s) => s) {
  return useSyncExternalStore(imports.subscribe, () => selector(imports.getState()));
}

/* Suma de lo que se está completando, para «Completando N de M…». */
export function progressOf(batches) {
  let done = 0;
  let total = 0;
  let albums = 0;
  for (const b of batches || []) {
    const p = b?.progress;
    if (!p) continue;
    done += p.done || 0;
    total += p.total || 0;
    albums += p.albums || 0;
  }
  return { done, total, albums, active: done < total || albums > 0 };
}

/* Estado de una canción importada para pintarla. `null` si no es importada. */
export function importState(song) {
  const imp = song?.imp;
  if (!imp) return null;
  return {
    pending: imp.meta === "pending",
    doubt: imp.meta === "doubt",
    missing: imp.src === "none" && !imp.stream,
    playable: Boolean(imp.stream),
  };
}
