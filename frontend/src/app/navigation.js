/* ---------------------------------------------------------------------------
   MODELO DE NAVEGACION

   Puro, sin React ni DOM. Cuatro pestanas (Inicio, Buscar, Tu biblioteca,
   Descubrir) y una pila de paginas por pestana (un album, un artista,
   Ajustes...). Al cambiar de pestana la pila de la que dejas se guarda y la
   de la que abres se restaura, con una entrada de historial por pagina.

   La URL refleja la pestana y la pagina visible (?view= y ?page=); los
   parametros q y mode son de Buscar y sobreviven. Al recargar o abrir un
   enlace con ?page= la pila se rehace con su entrada debajo, asi que el atras
   de Android (que primero pasa por el historial del WebView) y el de la app
   hacen exactamente lo mismo.
   ------------------------------------------------------------------------- */

export const TABS = ["home", "search", "library", "discover"];

const TAB_SET = new Set(TABS);
const SETTINGS = "settings";

/* Enlaces de antes de las cuatro pestanas: ?view=listen era Escuchar (ahora
   Inicio) y ?view=download era Descargar (ahora Buscar). */
const OLD_VIEWS = { listen: "home", download: "search" };

/* Parametros que solo conoce Buscar: con ellos y sin view valido, el enlace es
   de una busqueda (los de antes de que Inicio fuera la pantalla por defecto). */
const SEARCH_PARAMS = ["q", "mode", "src"];

/* `settings` gana sobre cualquier pestana: es una pagina, no una pestana. Un
   `view` desconocido o ausente no rompe: Buscar si trae una consulta, Inicio
   si no. */
export function readView(search) {
  const params = new URLSearchParams(search || "");
  const view = params.get("view");
  if (view === SETTINGS) return { tab: "home", settings: true };
  if (TAB_SET.has(view)) return { tab: view, settings: false };
  if (OLD_VIEWS[view]) return { tab: OLD_VIEWS[view], settings: false };
  const hasSearch = SEARCH_PARAMS.some((k) => params.has(k));
  return { tab: hasSearch ? "search" : "home", settings: false };
}

/* Cambia SOLO el parametro `view`: `mode`, `q` y cualquier otro (por ejemplo
   los que deja una busqueda en curso) sobreviven al cambio de pantalla. Se
   acepta una pestana suelta por comodidad de los llamadores. Inicio no escribe
   nada, salvo con una busqueda en la URL: sin `view=home` readView la leeria
   como Buscar. */
export function writeView(search, view) {
  const next =
    typeof view === "string"
      ? { tab: view, settings: false }
      : { tab: view?.tab, settings: Boolean(view?.settings) };
  const params = new URLSearchParams(search || "");
  if (next.settings) {
    params.set("view", SETTINGS);
  } else if (!TAB_SET.has(next.tab)) {
    params.delete("view");
  } else if (next.tab === "home" && !SEARCH_PARAMS.some((k) => params.has(k))) {
    params.delete("view");
  } else {
    params.set("view", next.tab);
  }
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

/* ---------------------------------------------------------------------------
   ESPEJO DE RUTA (fase 14)

   La URL es un espejo de solo lectura de la pagina visible: ?view=<pestana>
   mas ?page=<tipo>:<id>. Nunca crea entradas de historial: `writeRoute` solo
   compone la cadena que los replaceState/pushState de useNav ya hacian. Las
   hojas y los menus no son paginas y no cambian la ruta: pageOf las salta.
   `readRoute` sirve para replayar la ruta sobre la pila antes del primer
   pintado, al arrancar.
   ------------------------------------------------------------------------- */

export const PAGE_PARAM = "page";

/* Solo las paginas con un destino estable reciben direccion. Las hojas
   (menus, fichas, Ahora suena) viven en la misma pila pero no son paginas. */
export const ADDRESSABLE = Object.freeze(["album", "artist", "itunesartist", "list", "all", "library",
  /* Descubrir y «Hechas para ti»: la lista de un genero, la de todos, el mapa,
     una lista hecha para ti y un lanzamiento. */
  "genre", "genres", "map", "made", "release"]);

/* Paginas sin id: una sola de cada. */
const KEYLESS = new Set(["library", "genres", "map"]);
const ADDRESSABLE_SET = new Set(ADDRESSABLE);

/* Las paginas con destino de una pila, en orden. */
export const pagesOf = (stack) => stack.filter((e) => ADDRESSABLE_SET.has(e.type));

export function pageToken(view) {
  if (!view || !ADDRESSABLE_SET.has(view.type)) return null;
  const key = view.id ?? view.what;
  return key === undefined || key === null ? view.type : `${view.type}:${key}`;
}

export function parsePage(token) {
  if (typeof token !== "string" || !token) return null;
  const cut = token.indexOf(":");
  const type = cut < 0 ? token : token.slice(0, cut);
  const key = cut < 0 ? null : token.slice(cut + 1);
  if (!ADDRESSABLE_SET.has(type)) return null;
  if (type === "all") return key ? { type, what: key } : null;
  if (KEYLESS.has(type)) return { type };
  return key ? { type, id: key } : null;
}

export function readPage(search) {
  return parsePage(new URLSearchParams(search || "").get(PAGE_PARAM));
}

export function writePage(search, view) {
  const params = new URLSearchParams(search || "");
  const token = pageToken(view);
  if (token) params.set(PAGE_PARAM, token);
  else params.delete(PAGE_PARAM);
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

/* Compone la ruta completa a partir del estado logico (pestana, Ajustes y
   pagina). La pagina se pasa ya resuelta para que una hoja encima no cambie
   la direccion de la pagina de debajo. */
export function writeRoute(search, { tab, settings = false, page = null } = {}) {
  return writePage(writeView(search, { tab, settings }), page);
}

export function readRoute(search) {
  return { ...readView(search), page: readPage(search) };
}

/* La pestana que conviene adelantar mientras la app esta ociosa. */
export function nextGuess(tab) {
  if (tab === "home") return "search";
  if (tab === "search") return "library";
  if (tab === "library") return "search";
  return "library";
}

/* Direccion del cambio de pantalla para la transicion: 1 avanza en TABS, -1
   retrocede y 0 cuando alguno de los dos no es una pestana (por ejemplo
   Ajustes). */
export function modeDirection(from, to) {
  const a = TABS.indexOf(from);
  const b = TABS.indexOf(to);
  if (a < 0 || b < 0) return 0;
  return Math.sign(b - a);
}

/* --- Pila de paginas ----------------------------------------------------------
   `stack` son entradas { type, ... }: album, artist, list, all, library,
   settings, la marca "search" (la busqueda de Tu biblioteca, debajo de las
   paginas) y las hojas de Buscar. La pila pertenece a la pestana activa. */

/* "ficha", "resmenu" y "resmore" son las hojas de Buscar (la ficha de un
   resultado, el menu de resoluciones y el menu ⋯ de la fila); "menu", "picker",
   "lmenu" y "file" son el menu de una
   cancion, la hoja "Añadir a una lista", el menu de una lista y la ficha del
   archivo de una cancion (no es la "ficha" de un resultado de Buscar).
   "downmenu" es el menu ⋯ de la ficha del album, de sus canciones y del artista.
   "almenu" y "aldel" son el menu del album y su hoja de confirmacion de borrado.
   "delsong" es la pregunta antes de quitar una cancion que tiene archivo.
   "art" es la hoja "Foto de..." de una cancion, un album o un artista.
   "rlmenu" es el menu de una lista del riel (clic derecho).
   "mademenu" es el menu ⋯ de una cancion de las listas hechas para ti y
   "flip", pasar sus avances de uno en uno.
   Todas viven en la pila para que atras, Escape y el atras de Android las
   cierren, pero la pantalla sigue a la vista debajo, sin pagina propia. */
const OVERLAYS = new Set(["menu", "picker", "lmenu", "file", "almenu", "aldel", "delsong", "artmenu", "art", "npmenu", "rlmenu", "mademenu", "flip"]);
/* "albumsheet" es la ficha de un album de Buscar; "descargas" es la hoja de la
   cola que abre la pildora del shell; "discsheet" es la lista de discografia
   del artista; "filters" es la hoja «Filtros» de Buscar. Son hojas, no paginas ("album" ya es la pagina de un album de
   la biblioteca): no esconden la pantalla de debajo ni cuentan para el scroll
   recordado. */
/* "guide" es la guia («?»): se abre sobre cualquier pantalla, tambien Ajustes. */
const GUIDE = "guide";
const PAGE_HIDDEN = new Set([GUIDE, SETTINGS, "search", "ficha", "resmenu", "resmore", "downmenu", "albumsheet", "descargas", "discsheet", "filters", ...OVERLAYS]);

/* La entrada que decide la pantalla: la primera desde arriba que no sea una
   capa (hoja, menu o la guia, PAGE_HIDDEN salvo Ajustes, que si es pantalla).
   Asi una capa sobre Ajustes no cambia la pantalla de debajo. */
export function screenTop(stack) {
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i].type === SETTINGS || !PAGE_HIDDEN.has(stack[i].type)) return stack[i];
  }
  return undefined;
}

/* Un menu u hoja de la biblioteca (no una pagina). */
export const isOverlay = (type) => OVERLAYS.has(type);

/* Cambia la entrada de arriba por `view`; con la pila vacia la deja con solo
   `view`. */
export const replaceTop = (stack, view) => (stack.length ? [...stack.slice(0, -1), view] : [view]);

/* La pagina que pinta la pestana: la de arriba sin contar Ajustes (que tiene
   su propia pantalla) ni la marca de busqueda. null = la raiz. */
export function pageOf(stack) {
  for (let i = stack.length - 1; i >= 0; i--) {
    if (!PAGE_HIDDEN.has(stack[i].type)) return stack[i];
  }
  return null;
}

/* Cuantas entradas hay que quitar para cerrar una pagina y todo lo que tenga
   encima (Ajustes, menus): desde ella hasta la cima. Sin ella en la pila, solo
   la de arriba. */
export function popThroughPage(stack, page) {
  const at = page ? stack.lastIndexOf(page) : -1;
  return at < 0 ? 1 : stack.length - at;
}

/* Una pagina que ya no existe (una lista borrada) sale de todas las pilas, con
   las hojas que tuviera encima; las demas paginas se quedan. Si la activa
   pierde entradas, quien llama ajusta el historial (`forget` en useNav). */
export function forgetPage(state, { type, id }) {
  const without = (stack) => {
    let gone = false;
    const kept = stack.filter((e) => !(gone = (e.type === type && e.id === id) || (gone && OVERLAYS.has(e.type))));
    return kept.length === stack.length ? stack : kept;
  };
  const stacks = new Map(state.stacks);
  let changed = false;
  for (const [tab, stack] of stacks) {
    if (tab === state.tab) continue;
    const kept = without(stack);
    if (kept === stack) continue;
    stacks.set(tab, kept);
    changed = true;
  }
  const next = changed ? { ...state, stacks } : state;
  const active = without(state.stack);
  return active === state.stack ? next : withStack(next, active);
}

/* La pila que ve la pestana `id`: la de la activa y ninguna en las demas. */
export const stackFor = (id, active, stack) => (id === active ? stack : []);

/* ---------------------------------------------------------------------------
   PILAS POR PESTANA (fase 14)

   El estado del controlador lleva `stack` (la pila activa) y `stacks` (un
   Map<pestana, pila>). Las dos funciones puras de abajo son las unicas que
   mueven una pila de sitio: `withStack` la cambia, `switchTab` cambia la
   pestana activa sin tocar ninguna. Asi tocar la barra nunca borra lo que
   habia en la pestana que dejas, y el scroll de cada pagina sigue en su clave.
   ------------------------------------------------------------------------- */

export function stackAt(state, id) {
  if (id === state.tab) return state.stack ?? [];
  return state.stacks?.get(id) ?? [];
}

export function withStack(state, stack) {
  return { ...state, stack, stacks: new Map(state.stacks).set(state.tab, stack) };
}

export function switchTab(state, tab) {
  if (!TAB_SET.has(tab)) return state;
  const stacks = new Map(state.stacks);
  stacks.set(state.tab, state.stack);
  return { ...state, tab, stack: stacks.get(tab) ?? [], stacks };
}

/* Quita lo que sobra cuando el historial vuelve a una entrada de `depth`
   paginas. */
export const truncate = (stack, depth) =>
  depth >= stack.length ? stack : stack.slice(0, Math.max(0, depth));

/* Clave del scroll recordado: la raiz de cada pestana, cada pagina por
   separado y Ajustes. */
export function viewKey(tab, stack) {
  if (screenTop(stack)?.type === SETTINGS) return SETTINGS;
  const page = pageOf(stack);
  return page ? `${tab}/${page.type}:${page.what ?? page.id ?? ""}` : tab;
}

/* El mapa de generos: unica vista sin sitio para la columna de «Ahora suena». */
export const MAP_VIEW = "discover/map:";

/* Cuantas paginas tenia la pila cuando se creo la entrada del historial. */
export const HISTORY_MARK = "spitifoNav";
export const depthOf = (state) => Number(state?.[HISTORY_MARK]) || 0;

/* "Ahora suena" tiene entrada propia ({ spitifo: "np" }) pero NO cambia la
   pila: guarda la profundidad que tenia al abrirse (HISTORY_MARK). Asi un
   popstate que aterra en esa entrada (porque habia un menu encima) deja la
   pila como estaba entonces, sin cerrar la vista. */
export const isNpEntry = (state) => state?.spitifo === "np";
export const npState = (depth) => ({ spitifo: "np", [HISTORY_MARK]: depth });

/* La pila que le corresponde a la entrada alcanzada por un popstate. Sirve
   tanto para las paginas como para la entrada de "Ahora suena": en los dos
   casos el estado dice cuantas entradas tenia la pila al crearla. */
export const stackAfterPop = (stack, state) => truncate(stack, depthOf(state));

/* Con "Ahora suena" abierta, Escape cierra primero lo mas pequeno: si la pila
   crecio desde que se abrio, hay un menu (o una hoja) encima. */
export const aboveNp = (stack, npDepth) => stack.length > npDepth;

/* Cuantas entradas hay que deshacer para cerrar "Ahora suena" desde una hoja
   abierta encima: las hojas y la vista salen en un solo go(-n). Si el menu se
   cerrara antes, el aterrizaje seria la entrada muerta de la vista, sin panel
   que la cierre. */
export const npCloseDelta = (stackDepth, npDepth) => Math.max(0, stackDepth - npDepth) + 1;

/* Zonas que ya usan el gesto horizontal para lo suyo (barra de progreso,
   carruseles, menus o el video). Tirar para recargar no puede nacer ahi. */
export const NO_SWIPE = Object.freeze([
  "[data-no-swipe]",
  "input",
  "textarea",
  "select",
  "[role='slider']",
  "[contenteditable]",
  ".mini",
  ".vhost",
  ".resmenu",
]);

const NO_SWIPE_SELECTOR = NO_SWIPE.join(",");

export function canStartSwipe(target) {
  if (!target || typeof target.closest !== "function") return true;
  return !target.closest(NO_SWIPE_SELECTOR);
}
