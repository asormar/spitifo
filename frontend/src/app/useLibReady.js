import { useSaved } from "../listen/saved.js";

/* null = la consulta sigue en vuelo: esqueletos, no "vacia". Rendido el
   reintento sin archivos ni guardadas tampoco esta vacia: LibraryGate ofrece
   reintentar. Las guardadas llegan aparte, asi que se suscribe a ellas. */
export function useLibReady(lib, stalled) {
  const hasSaved = useSaved((s) => s.byId.size > 0);
  return lib !== null && !(stalled && !lib.length && !hasSaved);
}
