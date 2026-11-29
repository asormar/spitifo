import { useSyncExternalStore } from "react";
import { pageOf } from "./navigation.js";

/* ---------------------------------------------------------------------------
   SELECCION MULTIPLE DEL ESCRITORIO

   Ctrl/Cmd+clic alterna una fila; Shift+clic toma el rango entre la ultima y la
   actual, y con Ctrl/Cmd ademas lo suma a lo ya elegido. Cambiar de vista o
   pulsar Escape la borra. El almacen guarda las entradas completas (no solo
   claves) para que la barra de acciones pueda encolarlas sin volver a
   buscarlas. El calculo del rango es puro y se prueba en Node.
   ------------------------------------------------------------------------- */

/* Rango inclusivo de claves entre dos posiciones de la misma lista. */
export const rangeKeys = (keys, from, to) => {
  const a = keys.indexOf(from);
  const b = keys.indexOf(to);
  if (a < 0 || b < 0) return [];
  return keys.slice(Math.min(a, b), Math.max(a, b) + 1);
};

let entries = new Map();
/* Inicio del rango: { key, list }; `list` identifica la lista en que se fijo. */
let anchor = null;
let snapshot = [];
const watchers = new Set();

const emit = () => {
  snapshot = [...entries.values()];
  watchers.forEach((w) => w());
};

export const selection = {
  subscribe(fn) {
    watchers.add(fn);
    return () => watchers.delete(fn);
  },
  get: () => snapshot,
  has: (key) => entries.has(key),
  clear() {
    anchor = null;
    if (!entries.size) return;
    entries = new Map();
    emit();
  },
  toggle(entry, id) {
    if (entries.has(entry.key)) entries.delete(entry.key);
    else entries.set(entry.key, entry);
    anchor = { key: entry.key, list: id };
    emit();
  },
  /* `list` son las entradas que ensena la lista, en orden de pantalla (tambien
     las que la lista virtual no tiene montadas, pero no las que una seccion
     recorta); `key` es la fila que se acaba de pulsar. `id` identifica la lista:
     sin un inicio visible en ESTA lista, el inicio pasa a ser la fila pulsada.
     `add` suma el rango a lo elegido en vez de sustituirlo. */
  range(list, key, { id, add = false } = {}) {
    const keys = list.map((e) => e.key);
    const from = anchor && anchor.list === id && keys.includes(anchor.key) ? anchor.key : key;
    anchor = { key: from, list: id };
    const byKey = new Map(list.map((e) => [e.key, e]));
    const next = new Map(add ? entries : []);
    for (const k of rangeKeys(keys, from, key)) next.set(k, byKey.get(k));
    entries = next;
    emit();
  },
};

/* Escape sobre la seleccion: true si la limpio y la tecla queda gastada. Un menu
   o una hoja encima de la pagina (`stack`) se cierran antes. */
export function escapeSelection(e, stack) {
  const top = stack.at(-1);
  const covered = top && top.type !== "search" && pageOf(stack) !== top;
  if (e.defaultPrevented || covered || !snapshot.length) return false;
  selection.clear();
  return true;
}

export const useSelection = () => useSyncExternalStore(selection.subscribe, selection.get);
/* Un booleano por fila: elegir una no repinta las demas. */
export const useSelected = (key) => useSyncExternalStore(selection.subscribe, () => selection.has(key));
