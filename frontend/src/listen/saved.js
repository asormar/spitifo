import { useSyncExternalStore } from "react";
import { API, jsonBody, jsonOf, retrySwitch } from "../shared/api.js";
import { sameMap } from "../shared/mapEq.js";

/* ---------------------------------------------------------------------------
   CANCIONES GUARDADAS

   Un almacen externo como playlists.js o history.js: una foto inmutable con el
   registro por id, que se reemplaza entera y avisa a los suscriptores. `load`
   trae GET /api/saved una vez al arrancar. Al anadir una cancion a una lista
   desde "Ahora suena" se guarda primero con `save` y la foto se actualiza al
   instante (optimista), para que la fila aparezca sin esperar al servidor.
   Hay dos fotos: `byId` cambia con el toque y es la que miran los corazones;
   `book` es la que junta la biblioteca (ListenProvider), que con miles de
   canciones bloquea el hilo, y alcanza a `byId` despues de pintar.
   Modulo sin window/document: se importa en Node para los tests.
   ------------------------------------------------------------------------- */

const EMPTY = { ready: false, error: false, byId: new Map(), book: new Map() };

const valid = (songs) => (Array.isArray(songs) ? songs : []).filter((s) => s && s.id);
const byIdOf = (songs) => songs.map((s) => [s.id, s]);

export function createSaved({ fetchFn: raw = (...a) => fetch(...a) } = {}) {
  const fetchFn = retrySwitch(raw);
  let state = EMPTY;
  const listeners = new Set();
  let loading = null;
  /* Lo cambiado mientras llega una recarga: su respuesta aun no lo sabe. */
  let edits = new Map();
  /* id -> su PUT en vuelo; y lo guardado desde el ultimo borrado. */
  const saving = new Map();
  const again = new Set();
  let late = null;

  const emit = (patch) => {
    state = { ...state, ...patch };
    listeners.forEach((fn) => fn());
  };
  const subscribe = (fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  };

  const settle = () => {
    clearTimeout(late);
    late = null;
    if (state.book !== state.byId) emit({ book: state.byId });
  };

  /* Pone o quita unas pocas ([id, registro o nada]). El temporizador largo es
     para la pagina oculta, donde no hay requestAnimationFrame: corto, en un
     telefono lento se adelantaria al primer cuadro. */
  const change = (rows) => {
    if (!rows.length) return;
    const byId = new Map(state.byId);
    rows.forEach(([id, song]) => {
      edits.set(id, song);
      if (song) byId.set(id, song);
      else byId.delete(id);
    });
    emit({ byId });
    if (late) return;
    late = setTimeout(settle, 1000);
    globalThis.requestAnimationFrame?.(() => setTimeout(settle));
  };

  /* `filter` deja fuera lo que se esta borrando con deshacer pendiente: una
     recarga no puede resucitar la fila que acabamos de ocultar. Lo que se
     volvio a guardar en ese rato si esta en la foto, y se queda. */
  const load = (force = false, filter = null) => {
    if (loading) return loading;
    if (state.ready && !force) return Promise.resolve();
    edits = new Map([...saving.keys()].map((id) => [id, state.byId.get(id)]));
    loading = fetchFn(`${API}/saved`)
      .then(async (r) => {
        const d = await jsonOf(r);
        if (!r.ok) throw new Error("http");
        let songs = valid(d.songs);
        if (filter) {
          const keep = new Set(filter(songs));
          songs = songs.filter((s) => keep.has(s) || state.byId.has(s.id));
        }
        const byId = new Map(byIdOf(songs));
        edits.forEach((song, id) => (song ? byId.set(id, song) : byId.delete(id)));
        /* Una recarga forzada (App.jsx pide /api/saved en CADA refresco de
           biblioteca) casi siempre trae lo mismo: si el contenido no cambio,
           se conserva el Map viejo para que mergeLibrary en ListenProvider no
           vuelva a juntar los 20k archivos por nada (P-large-library-scale-6,
           P-render-main-thread-7). */
        const next = sameMap(byId, state.byId) ? state.byId : byId;
        emit({ ready: true, error: false, byId: next, book: next });
      })
      .catch(() => emit({ ready: false, error: true }))
      .finally(() => {
        loading = null;
      });
    return loading;
  };

  const restore = (songs) => change(byIdOf(valid(songs)));
  const upsert = (song) => restore([song]);

  /* Ocultar/restaurar es la foto local del borrado con deshacer: el tombstone
     definitivo lo escribe `remove` solo si vence la ventana. */
  const hide = (ids) => change((ids || []).filter((id) => state.byId.has(id)).map((id) => [id]));

  const remove = async (ids) => {
    if (!ids?.length) return true;
    try {
      /* Un guardado a medio camino llegaria despues y la dejaria puesta. */
      ids.forEach((id) => again.delete(id));
      await Promise.all(ids.map((id) => saving.get(id)));
      const left = ids.filter((id) => !again.has(id));
      if (!left.length) return true;
      const r = await fetchFn(`${API}/saved/remove`, jsonBody({ ids: left }));
      if (!r.ok) return false;
      const gone = left.filter((id) => !again.has(id));
      /* Aunque ya este oculta: una recarga pedida antes aun la trae. */
      gone.forEach((id) => edits.set(id));
      hide(gone);
      return true;
    } catch {
      return false;
    }
  };

  /* Guarda en el servidor y deja la foto definitiva que devuelve, o vuelve a
     la anterior si falla: lo que se ve y lo guardado no se separan. Un solo
     PUT admite varias canciones (el boton "Guardar album"). Solo toca las
     suyas y solo si siguen puestas: mientras tanto se pueden haber guardado
     otras o quitado estas, y la respuesta puede traer la lista entera. */
  const saveAll = (records) => {
    const list = valid(records);
    if (!list.length) return Promise.resolve(false);
    const before = state.byId;
    const mine = new Map(byIdOf(list.map((s) => ({ ...s, added_at: Date.now() / 1000 }))));
    change([...mine]);
    const done = fetchFn(`${API}/saved`, jsonBody({ songs: list }, "PUT"))
      .then(async (r) => {
        if (!r.ok) throw new Error("http");
        const d = await jsonOf(r);
        change(byIdOf(valid(d.songs).filter((s) => {
          const own = mine.get(s.id);
          if (!own || state.byId.get(s.id) !== own) return false;
          /* Si solo cambian las fechas, entra sin avisar: nada que repintar. */
          const same = JSON.stringify({ ...s, added_at: own.added_at, updated_at: undefined }) === JSON.stringify(own);
          if (same) state.byId.set(s.id, s);
          return !same;
        })));
        return true;
      })
      .catch(() => {
        change([...mine].filter(([id, s]) => state.byId.get(id) === s).map(([id]) => [id, before.get(id)]));
        return false;
      })
      .finally(() => mine.forEach((s, id) => saving.get(id) === done && saving.delete(id)));
    mine.forEach((s, id) => {
      again.add(id);
      saving.set(id, done);
    });
    return done;
  };

  const save = (record) => saveAll([record]);

  return { subscribe, getState: () => state, load, upsert, save, saveAll, hide, restore, remove, settle };
}

export const saved = createSaved();

export function useSaved(selector = (s) => s) {
  return useSyncExternalStore(saved.subscribe, () => selector(saved.getState()));
}
