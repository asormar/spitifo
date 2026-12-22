import { artistView } from "../listen/entityLinks.js";
import { crossGo } from "../app/crossMode.js";
import { requestSearch } from "../download/searchRequest.js";

/* La pagina de un artista por su nombre: la tuya si lo tienes, la del catalogo
   si se encuentra y, si no, una busqueda. Mientras se busca, irse a otro sitio
   lo cancela. `menu`: se abre desde un menu, que sale de la pila con ello. */
export async function openArtist(name, { nav, ctx, entries, origin, menu = false }) {
  const go = (view) => (menu ? ctx.goToCross(view, origin) : crossGo(nav, view, origin));
  const local = artistView(name, entries);
  if (local) return go(local);
  const token = ctx.locationToken?.();
  const view = await import("../download/artistLink.js").then((m) => m.artistLinkFor(name, []), () => null);
  if (ctx.locationToken && ctx.locationToken() !== token) return undefined;
  if (view) return go(view);
  requestSearch(name);
  return nav.goTab("search", { root: true });
}
