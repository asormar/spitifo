/* ---------------------------------------------------------------------------
   SALTOS DE MODO (fase 14)

   Desde una entidad, el contenido que puede vivir en la pestana actual se
   abre en la misma pila: un «atrás» cierra solo esa pagina. El contenido
   ajeno (el catalogo, que solo sabe pintar Buscar) da un salto real a Buscar
   y deja una migaja «Volver a…» con el origen, para que el camino de vuelta
   no se pierda al sustituir la pila.
   ------------------------------------------------------------------------- */

import { pagesOf, screenTop } from "./navigation.js";

/* Paginas que PageHost puede pintar en Inicio, Tu biblioteca o Buscar. */
const LOCAL_TYPES = new Set(["album", "artist", "list", "all", "library", "genre", "made", "release"]);

export function crossTarget(view, origin) {
  if (!view || typeof view.type !== "string") return null;
  if (LOCAL_TYPES.has(view.type)) return { kind: "open", view };
  return { kind: "jump", view: { ...view, origin } };
}

export function crossGo(nav, view, origin) {
  const target = crossTarget(view, origin);
  if (!target) return false;
  /* El catalogo ya vive en Buscar: si estamos alli, se apila como cualquier
     otra pagina en vez de sustituir la pila. */
  if (target.kind === "open" || nav.tab === "search") nav.open(target.view);
  else nav.goTo("search", target.view);
  return true;
}

/* La migaja nombra el destino, no un «Volver» generico. */
export function backLabel(name) {
  return name ? `Volver a ${name}` : "Volver";
}

const TAB_LABELS = { home: "Inicio", search: "Buscar", library: "Tu biblioteca", discover: "Descubrir" };
const SECTION_LABELS = {
  lists: "Tus listas",
  albums: "Álbumes",
  artists: "Artistas",
  recent: "Añadido hace poco",
  top: "Lo que más escuchas",
};
const PAGE_LABELS = { album: "Álbum", artist: "Artista", itunesartist: "Artista", list: "Lista", library: "Tu biblioteca",
  genres: "Todos los géneros", map: "Mapa de géneros", made: "la lista", release: "el lanzamiento" };

/* El nombre de un sitio: su pagina de arriba (el titulo de la seccion «Ver
   todo», el nombre o el tipo) o, sin paginas, la pestana. */
function placeLabel(tab, pages) {
  const page = pages.at(-1);
  if (!page) return TAB_LABELS[tab] ?? "la pestaña anterior";
  if (page.type === "all") return SECTION_LABELS[page.what] ?? "la página anterior";
  if (page.type === "genre") return page.id;
  return page.name ?? PAGE_LABELS[page.type];
}

/* A donde lleva un «Volver»: a la pagina de debajo de la que se cierra o a la
   pestana. Las hojas no son paginas y no cambian el nombre del destino. */
export function destinationLabel(state) {
  const stack = state?.stack ?? [];
  const pages = pagesOf(stack);
  if (screenTop(stack)?.type !== "settings" && !pages.pop()) return null;
  return placeLabel(state.tab, pages);
}

/* Salto al catalogo desde la hoja de un album. La hoja no es una pagina: se
   cierra, y la migaja nombra lo que queda debajo. El modelo pone nombre a las
   paginas abiertas solo con su id. */
export function jumpFromSheet(nav, view, { index, lists } = {}) {
  if (nav.tab !== "search") {
    const stack = nav.getStack();
    const at = stack.findIndex((e) => e.type === "albumsheet");
    const named = [index?.artists, index?.albums, lists].flat();
    const pages = pagesOf(stack).map((p) => ({ ...named.find((n) => n?.id === p.id), ...p }));
    view = { ...view, origin: { tab: nav.tab, label: placeLabel(nav.tab, pages) } };
    if (at >= 0) nav.pop(stack.length - at);
  }
  nav.goTo("search", view);
}

/* Etiqueta lista para un aria-label, con destino cuando hay uno. */
export function backToLabel(state) {
  return backLabel(destinationLabel(state));
}
