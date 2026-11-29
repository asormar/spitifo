import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { API, errMsg } from "../shared/api.js";
import { searchSuggestions, searchTyped } from "./searchDraft.js";
import { SUGGEST_MS, mergeSuggestions, suggestionKey, suggestTerm } from "./suggestions.js";

/* ---------------------------------------------------------------------------
   SUGERENCIAS MIENTRAS SE ESCRIBE

   Una sola peticion ligera a iTunes (sin YouTube, sin el stream de Buscar) al
   dejar de teclear, y solo para texto tecleado con la lista abierta. Lo ya
   respondido sale de la cache y, pasado el cupo del servidor, se queda la lista
   anterior. La biblioteca se mezcla en el mismo hook, gratis y primero.
   Cambiar el texto corta la peticion anterior.
   ------------------------------------------------------------------------- */

const CACHE_MAX = 30;
const cache = new Map();

export default function useSuggestions({ q, library = [], enabled = true }) {
  const [remote, setRemote] = useState([]);
  const [loading, setLoading] = useState(false);
  const term = suggestTerm(q);
  const seq = useRef(0);
  const abort = useRef(null);
  /* Texto al que corresponde `remote`: una lista de otro texto no se ensena. */
  const remoteFor = useRef("");
  const typed = useSyncExternalStore(searchTyped.subscribe, searchTyped.get) === q;

  useEffect(() => {
    abort.current?.abort();
    if (!enabled || !term) {
      setRemote([]);
      setLoading(false);
      return undefined;
    }
    const cacheKey = term.toLowerCase();
    const hit = cache.get(cacheKey);
    if (hit) {
      seq.current += 1;
      remoteFor.current = cacheKey;
      setRemote(hit);
      setLoading(false);
      return undefined;
    }
    /* Solo se conserva la lista anterior mientras se afina el mismo texto. */
    if (!cacheKey.startsWith(remoteFor.current)) {
      remoteFor.current = "";
      setRemote([]);
    }
    if (!typed) return undefined;
    const id = setTimeout(async () => {
      const intento = ++seq.current;
      const ac = new AbortController();
      abort.current = ac;
      setLoading(true);
      try {
        const r = await fetch(`${API}/search/suggest?q=${encodeURIComponent(term)}&limit=6`, {
          signal: ac.signal,
        });
        if (!r.ok) throw new Error(errMsg(await r.json().catch(() => ({})), "no se pudieron sugerir"));
        const d = await r.json();
        if (d.throttled) return;
        const list = Array.isArray(d.suggestions) ? d.suggestions : [];
        /* Vacia puede ser un fallo de iTunes: no se recuerda. */
        if (list.length) cache.set(cacheKey, list);
        if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
        if (intento === seq.current) {
          remoteFor.current = cacheKey;
          setRemote(list);
        }
      } catch (e) {
        if (e?.name !== "AbortError" && intento === seq.current) setRemote([]);
      } finally {
        if (intento === seq.current) setLoading(false);
      }
    }, SUGGEST_MS);
    return () => clearTimeout(id);
  }, [term, enabled, typed]);

  useEffect(() => () => abort.current?.abort(), []);

  const suggestions = mergeSuggestions(library, remote);
  /* La barra de arriba (PC) lee el mismo almacen: ahi es donde esta el campo.
     El efecto se dispara solo cuando cambia el contenido, no cada render. */
  const key = suggestions.map(suggestionKey).join("|");
  useEffect(() => {
    searchSuggestions.set(suggestions);
  }, [key, term, enabled]);

  return { suggestions, loading };
}
