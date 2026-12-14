import { useSyncExternalStore } from "react";
import { API, JSON_HEADERS, retrySwitch } from "../shared/api.js";

/* ---------------------------------------------------------------------------
   LISTAS DE REPRODUCCION

   Un almacen externo como el motor (engine.js): una foto inmutable que se
   reemplaza entera y se avisa a los suscriptores. Las vistas leen con
   usePlaylists(selector); el selector debe devolver un valor estable (la foto
   solo cambia cuando cambia algo de verdad).

   ESCRITURAS OPTIMISTAS. Cada cambio se aplica a la foto al instante y despues
   se manda al servidor en segundo plano. Las escrituras de una misma lista van
   en cadena (una promesa por id): una peticion lenta no puede llegar despues
   de otra mas nueva y pisarla. Cada una manda la lista tal como quedo con SU
   cambio, no la ultima foto.

   Si una falla, la lista vuelve a su ultima version confirmada por el servidor
   y las que ya estaban encadenadas detras se descartan (llevan el cambio roto
   dentro): asi lo que se ve y lo que hay guardado coinciden siempre.

   El modulo no toca window ni document para poder importarse en Node.
   ------------------------------------------------------------------------- */

/* Las listas de una carpeta: manda `folder_id`, el dato de cada lista. Las `keys`
   de la carpeta se siguen escribiendo para las versiones que las leen. */
export const membersOf = (lists, folder) =>
  folder?.is_folder ? lists.filter((p) => p.folder_id === folder.id) : [];

const collator = new Intl.Collator("es", { sensitivity: "base" });
const byName = (a, b) => collator.compare(a.name, b.name);

const MAX_NAME = 100;
const MAX_DESC = 500;

/* El cuerpo del PUT lleva TODOS los campos que conoce esta version. Los que
   no conoce viajan en `extra` (un cliente mas nuevo pudo escribirlos) y se
   devuelven tal cual: reescribir una lista nunca borra lo que no entendemos. */
export function payloadOf(playlist) {
  /* Los desconocidos primero: los conocidos ganan siempre, igual que en
     PlaylistBook._playlist_to_dict en el backend. */
  const body = { ...(playlist.extra || {}) };
  body.name = playlist.name;
  body.keys = [...playlist.keys];
  if (playlist.description) body.description = playlist.description;
  if (playlist.cover_key) body.cover_key = playlist.cover_key;
  if (playlist.folder_id) body.folder_id = playlist.folder_id;
  if (playlist.is_folder) body.is_folder = true;
  else delete body.is_folder;
  return body;
}

/* Cuantas claves de `keys` ya estan en la lista. Se usa ANTES de escribir
   para avisar de duplicados en importaciones y movimientos en bloque. */
export function duplicatesIn(playlist, keys) {
  if (!playlist) return [];
  const have = new Set(playlist.keys);
  return [...new Set(keys)].filter((k) => have.has(k));
}

/* Mueve la clave de la posicion `from` a la posicion que ocupa `to` (indices
   de `keys`). Devuelve el arreglo nuevo, o null si no hay nada que mover. */
export function moveKey(keys, from, to) {
  const last = keys.length - 1;
  if (!Number.isInteger(from) || !Number.isInteger(to) || from === to) return null;
  if (from < 0 || to < 0 || from > last || to > last) return null;
  const next = keys.slice();
  next.splice(to, 0, next.splice(from, 1)[0]);
  return next;
}

/* La lista visible puede saltarse claves que ya no estan en la biblioteca.
   Mover por posicion visible tiene que caer en el sitio correcto de `keys`:
   se traduce cada extremo a la clave que ocupa y de ahi a su indice real. */
export function visibleToKeyIndex(keys, visibleKeys, from, to) {
  return [keys.indexOf(visibleKeys[from]), keys.indexOf(visibleKeys[to])];
}

/* Mueve juntas las claves de `group` (en su orden) adonde cae la que se arrastra:
   `from` y `to` son posiciones de `visible`. Se apoya en la vecina mas cercana que
   no va en el grupo. Devuelve las claves nuevas, o null si no hay donde. */
export function moveGroup(keys, visible, group, from, to) {
  const down = to > from;
  const step = down ? 1 : -1;
  const free = (i) => visible[i] !== undefined && !group.has(visible[i]);
  let at = to;
  while (at !== from && !free(at)) at -= step;
  if (at === from) for (at = to; at in visible && !free(at); ) at += step;
  if (!free(at)) return null;
  const rest = keys.filter((k) => !group.has(k));
  rest.splice(rest.indexOf(visible[at]) + (down ? 1 : 0), 0, ...keys.filter((k) => group.has(k)));
  return rest;
}

export function createPlaylists({
  fetchFn: raw = (...a) => fetch(...a),
  now = () => Date.now() / 1000,
  uuid = () => crypto.randomUUID(),
} = {}) {
  const fetchFn = retrySwitch(raw);
  let state = { ready: false, error: false, errorCode: null, list: [] };
  const listeners = new Set();
  const errorListeners = new Set();
  /* id -> ultima version que el servidor confirmo. */
  const confirmed = new Map();
  /* id -> { tail, epoch }: cola de escrituras y generacion vigente. */
  const chains = new Map();
  let loading = null;

  const emit = (patch) => {
    state = { ...state, ...patch };
    listeners.forEach((fn) => fn());
  };
  const subscribe = (fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  };
  const onError = (fn) => {
    errorListeners.add(fn);
    return () => errorListeners.delete(fn);
  };
  const find = (id) => state.list.find((p) => p.id === id);

  /* Pone `playlist` en la foto (o la quita si es null) manteniendo el orden. */
  const place = (id, playlist) => {
    const rest = state.list.filter((p) => p.id !== id);
    emit({ list: (playlist ? [...rest, playlist] : rest).sort(byName) });
  };

  const fail = (id, verb, name, code, undo) => {
    /* Una lista que no llego a crearse: lo que tenia, por si se reintenta. */
    const lost = verb === "guardar" && !confirmed.has(id) && find(id);
    if (undo) {
      const cur = find(id);
      if (cur) place(id, undo(cur));
      else place(id, confirmed.get(id) || null);
    } else {
      place(id, confirmed.get(id) || null);
    }
    const msg =
      code === "reconnect_required"
        ? "Tu sesión de Google Drive ha caducado."
        : lost
          ? `No se pudo crear la ${lost.is_folder ? "carpeta" : "lista"} «${name}».`
          : `No se pudo ${verb} «${name}». Se deshizo el cambio.`;
    const retry = lost ? { label: "Reintentar", run: () => write(lost) } : undefined;
    errorListeners.forEach((fn) => fn(msg, retry));
  };

  /* Encadena una escritura: PUT con `body`, o DELETE si es null. */
  const send = (id, body, name, undo) => {
    const chain = chains.get(id) || { tail: Promise.resolve(), epoch: 0 };
    chains.set(id, chain);
    const epoch = chain.epoch;
    chain.tail = chain.tail.then(async () => {
      if (epoch !== chain.epoch) return;
      try {
        const r = await fetchFn(`${API}/playlists/${encodeURIComponent(id)}`, {
          method: body ? "PUT" : "DELETE",
          ...(body && { headers: JSON_HEADERS, body: JSON.stringify(body) }),
        });
        if (!r.ok) {
          const d = await r.json().catch(() => ({}));
          throw Object.assign(new Error("http"), { code: d.code });
        }
        if (body) confirmed.set(id, await r.json());
        else confirmed.delete(id);
      } catch (e) {
        chain.epoch += 1;
        fail(id, body ? "guardar" : "borrar", name, e.code, undo);
      }
    });
  };

  /* Aplica el cambio a la foto y lo manda. `next` es la lista ya cambiada. */
  const write = (next, undo) => {
    const playlist = { ...next, updated_at: now() };
    place(playlist.id, playlist);
    send(playlist.id, payloadOf(playlist), playlist.name, undo);
  };

  /* Espera a lo que haya en cola de una lista: false si no existe en el servidor. */
  const settled = async (id) => {
    const chain = chains.get(id);
    await chain?.tail;
    return !chain || confirmed.has(id);
  };

  const load = (force = false) => {
    if (loading) return loading;
    if (state.ready && !force) return Promise.resolve();
    loading = fetchFn(`${API}/playlists`)
      .then(async (r) => {
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw Object.assign(new Error("http"), { code: d.code });
        confirmed.clear();
        d.playlists.forEach((p) => confirmed.set(p.id, p));
        emit({ ready: true, error: false, errorCode: null, list: [...d.playlists].sort(byName) });
      })
      .catch((e) => emit({ ready: false, error: true, errorCode: e.code || null }))
      .finally(() => {
        loading = null;
      });
    return loading;
  };

  const clean = (name) => String(name ?? "").trim().slice(0, MAX_NAME);

  /* Devuelve el id nuevo, o null si el nombre queda vacio. `meta` son los
     campos aditivos (descripcion, portada, carpeta, carpeta-misma). */
  const create = (name, keys = [], meta = {}) => {
    const n = clean(name);
    if (!n) return null;
    const id = uuid();
    write({ id, name: n, keys: [...new Set(keys)], ...meta });
    return id;
  };

  const createFolder = (name, keys = []) =>
    create(name, keys, { is_folder: true });

  const rename = (id, name) => {
    const p = find(id);
    const n = clean(name);
    if (!p || !n || n === p.name) return false;
    write({ ...p, name: n });
    return true;
  };

  /* Devuelve cuantas claves eran nuevas. `have` (un Set) evita el
     p.keys.includes(k) por cada clave nueva: en una lista de miles de temas
     anadir un lote entero era O(K²) (P-large-library-scale-10). */
  const addKeys = (id, keys) => {
    const p = find(id);
    if (!p) return 0;
    const have = new Set(p.keys);
    const fresh = [...new Set(keys)].filter((k) => !have.has(k));
    if (fresh.length) {
      const added = new Set(fresh);
      write({ ...p, keys: [...p.keys, ...fresh] }, (cur) => ({
        ...cur,
        keys: cur.keys.filter((k) => !added.has(k)),
      }));
    }
    return fresh.length;
  };

  const removeKey = (id, key) => {
    const p = find(id);
    if (!p || !p.keys.includes(key)) return false;
    write({ ...p, keys: p.keys.filter((k) => k !== key) });
    return true;
  };

  /* Deshacer "Quitada de": la clave vuelve a su sitio (`at`, o al final si la
     lista ya es mas corta). No duplica: si ya esta, no hace nada. */
  const restoreKey = (id, key, at) => {
    const p = find(id);
    if (!p || p.keys.includes(key)) return false;
    const keys = [...p.keys];
    keys.splice(Math.min(Math.max(at, 0), keys.length), 0, key);
    write({ ...p, keys });
    return true;
  };

  /* Deshacer una baja en bloque: cada clave ({ key, at }) vuelve a su sitio
     en la lista de ahora, sin tocar lo añadido o reordenado entre medias y
     sin duplicar la que ya volvió por otro camino. */
  const restoreKeys = (id, stopped) => {
    const p = find(id);
    if (!p) return false;
    const keys = [...p.keys];
    let changed = false;
    for (const { key, at } of [...stopped].sort((a, b) => a.at - b.at)) {
      if (keys.includes(key)) continue;
      keys.splice(Math.min(Math.max(at, 0), keys.length), 0, key);
      changed = true;
    }
    if (!changed) return false;
    write({ ...p, keys });
    return true;
  };

  /* «Quitar de esta lista» (la X de la fila y el item del menu): sale y el
     aviso deja deshacer, que la devuelve a su sitio. */
  const dropKey = (id, key, show) => {
    const p = find(id);
    const at = p?.keys.indexOf(key);
    if (!removeKey(id, key)) return false;
    show(`Quitada de «${p.name}»`, { label: "Deshacer", run: () => restoreKey(id, key, at) });
    return true;
  };

  const move = (id, from, to) => {
    const p = find(id);
    const keys = p && moveKey(p.keys, from, to);
    if (!keys) return false;
    write({ ...p, keys });
    return true;
  };

  const remove = (id) => {
    const p = find(id);
    if (!p) return false;
    place(id, null);
    send(id, null, p.name);
    return true;
  };

  /* «Borrar lista» y «Borrar carpeta»: al momento y con deshacer. Las listas de
     una carpeta no se tocan: sin ella vuelven a estar sueltas. */
  const drop = (id, show) => {
    const p = find(id);
    if (!p) return;
    const n = membersOf(state.list, p).length;
    remove(id);
    const kept = n === 1 ? ". Su lista sigue en tu biblioteca" : `. Sus ${n} listas siguen en tu biblioteca`;
    show(p.is_folder ? `Carpeta «${p.name}» borrada${n ? kept : ""}` : `Lista «${p.name}» borrada`, {
      label: "Deshacer", run: () => undoRemove(p),
    });
  };

  /* Borrar deja un tombstone; un PUT con el mismo id lo revive con TODOS sus
     campos (incluidos los que esta version no entiende). */
  const undoRemove = (p) => write(p);

  /* --- seleccion multiple y campos aditivos -------------------------------- */

  const removeKeys = (id, keys) => {
    const p = find(id);
    if (!p) return 0;
    const gone = new Set(keys);
    const kept = p.keys.filter((k) => !gone.has(k));
    if (kept.length === p.keys.length) return 0;
    write({ ...p, keys: kept });
    return p.keys.length - kept.length;
  };

  /* Quitar varias y anadir otras en UN solo PUT: la foto y el servidor
     coinciden y no hay una lista a medias entre medias. */
  const replaceKeys = (id, keys) => {
    const p = find(id);
    if (!p) return false;
    const next = [...new Set(keys)];
    if (next.length === p.keys.length && next.every((k, i) => k === p.keys[i])) return false;
    write({ ...p, keys: next });
    return true;
  };

  const edit = (id, fields) => {
    const p = find(id);
    if (!p) return false;
    write({ ...p, ...fields });
    return true;
  };

  const setDescription = (id, description) =>
    edit(id, { description: String(description ?? "").trim().slice(0, MAX_DESC) });

  const setCover = (id, coverKey) => edit(id, { cover_key: coverKey || "" });

  /* Mover listas a una carpeta: la carpeta guarda sus ids en `keys`. */
  const addToFolder = (folderId, ids) => {
    const folder = find(folderId);
    if (!folder || !folder.is_folder || ids.includes(folderId)) return 0;
    return addKeys(folderId, ids);
  };

  /* Cambia una lista de carpeta, o la saca de la suya (sin `folderId`). */
  const moveToFolder = (id, folderId = "") => {
    const p = find(id);
    if (!p || (p.folder_id || "") === folderId) return;
    removeKeys(p.folder_id, [id]);
    addToFolder(folderId, [id]);
    edit(id, { folder_id: folderId });
  };

  return {
    subscribe,
    getState: () => state,
    onError,
    load,
    settled,
    create,
    createFolder,
    rename,
    addKeys,
    removeKey,
    dropKey,
    removeKeys,
    replaceKeys,
    restoreKey,
    restoreKeys,
    move,
    setDescription,
    setCover,
    edit,
    addToFolder,
    moveToFolder,
    remove,
    drop,
    undoRemove,
  };
}

export const playlists = createPlaylists();

export function usePlaylists(selector = (s) => s) {
  return useSyncExternalStore(playlists.subscribe, () => selector(playlists.getState()));
}
