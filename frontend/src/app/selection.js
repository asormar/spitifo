import { useEffect, useSyncExternalStore } from "react";
import { pageOf } from "./navigation.js";

/* ---------------------------------------------------------------------------
   SELECCION MULTIPLE

   Una sola para toda la app. «Seleccionar» enciende el modo (`mode`): las filas
   ensenan su casilla y tocarlas las marca en vez de reproducir. Sin el, en PC,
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
let mode = false;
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
    if (!entries.size && !mode) return;
    mode = false;
    entries = new Map();
    emit();
  },
  selecting: () => mode,
  start() {
    mode = true;
    emit();
  },
  /* La lista a la vista, { rows, remove }: lo que marcan Ctrl+A y la casilla de
     la cabecera y, si la pagina sabe quitarlas, lo que hacen Supr y la barra. */
  scope: null,
  all(list) {
    entries = new Map(list.map((e) => [e.key, e]));
    emit();
  },
  /* Lo elegido en el orden de `list`; lo de otra lista, detras. */
  inOrder: (list) => [...new Set([...list.filter((e) => entries.has(e.key)), ...snapshot])],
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
const covered = (stack) => {
  const top = stack.at(-1);
  return top && top.type !== "search" && pageOf(stack) !== top;
};
export function escapeSelection(e, stack) {
  if (e.defaultPrevented || covered(stack) || (!snapshot.length && !mode)) return false;
  selection.clear();
  return true;
}

/* Ctrl/Cmd+A elige las canciones de la pagina y Supr las quita de ella. Dentro
   de un campo o de una hoja la tecla sigue siendo suya. */
export function selectionKey(e, stack) {
  const { scope } = selection;
  const at = e.target;
  if (!scope || e.defaultPrevented || e.altKey || e.shiftKey || covered(stack)) return;
  if (at?.closest?.('[role="dialog"], input:not([type="checkbox"]), textarea, select, [contenteditable]')) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") selection.all(scope.rows);
  else if (e.key === "Delete" && snapshot.length && scope.remove) scope.remove();
  else return;
  e.preventDefault();
}

/* La pagina a la vista dice que canciones ensena (y como quitarlas). */
export function useSelectionScope(active, rows, remove) {
  useEffect(() => {
    if (!active) return undefined;
    const mine = { rows, remove };
    selection.scope = mine;
    return () => {
      if (selection.scope === mine) selection.scope = null;
    };
  });
}

export const useSelecting = () => useSyncExternalStore(selection.subscribe, selection.selecting);
export const useSelection = () => useSyncExternalStore(selection.subscribe, selection.get);
/* Un booleano por fila: elegir una no repinta las demas. */
export const useSelected = (key) => useSyncExternalStore(selection.subscribe, () => selection.has(key));
