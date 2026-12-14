import { playlists } from "./playlists.js";

/* ---------------------------------------------------------------------------
   UNA SOLA ACCION PARA «NUEVA LISTA»

   El riel de PC, la casilla del telefono, el estante y la pagina «Ver todo»
   llaman a esta misma funcion: crea al momento una lista «Mi lista n.º N» y la
   abre con su buscador enfocado, para llenarla sin salir de ella. El nombre se
   cambia luego con «Cambiar nombre» de la propia lista.
   ------------------------------------------------------------------------- */

const MINE = /^Mi lista n\.º (\d+)$/i;

/* El primer numero libre entre los nombres que ya existen: con «Mi lista n.º 1»
   y «Mi lista n.º 3», la nueva es la 2. Otros nombres no cuentan. */
export function nextListName(names = []) {
  const used = new Set();
  for (const name of names) {
    const hit = MINE.exec(String(name ?? "").trim());
    if (hit) used.add(Number(hit[1]));
  }
  let n = 1;
  while (used.has(n)) n += 1;
  return `Mi lista n.º ${n}`;
}

/* Cada pedido lleva una vista nueva con `adding`: el buscador sigue pedido
   mientras esa vista no se cierre con «Listo» (la pagina puede montarse mas de
   una vez con la misma vista; un contador de usos no lo aguantaria). */
const closed = new WeakSet();
export const wantsAdding = (view) => Boolean(view?.adding) && !closed.has(view);
export const closeAdding = (view) => closed.add(view);

/* Con `ctx` (una pantalla de la biblioteca) la lista se abre en la pila; desde
   el riel, que no tiene ctx, se salta a su pestana (`back` es de donde se sale,
   para volver si el servidor no la crea: Detail.jsx). Sin listas cargadas el
   nombre podria repetirse: se esperan, y si no llegan se avisa. */
export async function openNewList(nav, ctx) {
  await playlists.load();
  const { ready, list } = playlists.getState();
  if (!ready) {
    ctx?.show?.("No se pudieron cargar las listas. Inténtalo de nuevo.");
    return null;
  }
  const id = playlists.create(nextListName(list.map((p) => p.name)));
  const view = { type: "list", id, adding: true };
  if (ctx?.open) ctx.open(view);
  else nav.goTo("library", { ...view, back: nav.tab });
  return id;
}
