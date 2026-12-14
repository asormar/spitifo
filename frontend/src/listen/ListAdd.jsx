import { useEffect, useMemo, useRef, useState } from "react";
import { buildSearchParams } from "../download/api.js";
import { thumbUrl } from "../download/artwork.js";
import { uniqueResults, libraryQuery } from "../download/searchPlan.js";
import { API, keyUrl, rowKey } from "../shared/api.js";
import { coverTone, toneClass, toneVars } from "../shared/cover.js";
import { searchSongs } from "./home.js";
import { Icon } from "./icons.jsx";
import { playlists } from "./playlists.js";
import { ownedEntryFor } from "./saveLogic.js";
import { saveResults } from "./saveSong.js";
import { initial } from "./rows.jsx";
import "./libraryTools.css";

/* ---------------------------------------------------------------------------
   AÑADIR CANCIONES SIN SALIR DE LA LISTA

   El buscador de una lista: tu biblioteca responde al escribir (en memoria) y
   el catálogo, con Intro, como Buscar (/api/search, modo Música). «Añadir»
   pone la canción en ESTA lista y la fila lo dice. Una del catálogo que aún no
   está guardada se guarda al añadirla, por el único camino de guardar
   (saveSong.saveResults): igual que «Añadir a una lista» de los menús.
   ------------------------------------------------------------------------- */

const SHOWN = 5;

/* Añade una fila a la lista. `row` trae `entry` (ya en la biblioteca) o
   `result` (del catálogo: se guarda antes). Devuelve si quedó añadida; si no,
   avisa con `show` y no toca la lista. */
export async function addToList(list, row, { query = "", lib = {}, show } = {}) {
  let keys;
  if (row.entry) keys = [row.entry.key];
  else {
    const out = await saveResults([row.result], query, lib);
    if (!out?.keys.length) {
      show?.(out?.skipped
        ? `«${row.title}» solo tiene un avance de 30 s y no se puede añadir`
        : `No se pudo guardar «${row.title}». No se añadió a la lista. Inténtalo de nuevo.`);
      return false;
    }
    keys = out.keys;
    if (out.fresh.length) show?.(`«${row.title}» guardada en tu biblioteca y añadida a «${list.name}»`);
  }
  playlists.addKeys(list.id, keys);
  return true;
}

function Art({ row }) {
  const tone = coverTone(row.artist, row.album);
  return (
    <span className={`art ${toneClass(tone)}`} style={toneVars(tone)} aria-hidden="true">
      {initial(row.artist)}
      {row.art && (
        <img className="art__img" src={row.art} alt="" width="48" height="48" loading="lazy" decoding="async"
          onError={(e) => { e.currentTarget.hidden = true; }} />
      )}
    </span>
  );
}

function Row({ row, listName, added, busy, onAdd }) {
  return (
    <div className="ladd__row">
      <Art row={row} />
      <span className="ladd__txt">
        <span className="ladd__t">{row.title}</span>
        <span className="ladd__m">{row.album ? `${row.artist} · ${row.album}` : row.artist}</span>
      </span>
      {added ? (
        <span className="ladd__ok"><Icon name="Check" size="sm" /> Añadida</span>
      ) : (
        <button type="button" className="findbtn" disabled={busy} aria-busy={busy || undefined}
          aria-label={`Añadir ${row.title} a ${listName}`} onClick={() => onAdd(row)}>
          {busy ? "Añadiendo…" : "Añadir"}
        </button>
      )}
    </div>
  );
}

export default function ListAdd({ pl, index, byKey, savedById, show, onAdded, onClose }) {
  const [text, setText] = useState("");
  /* Lo que trajo el catálogo: { q, rows, state: idle | loading | ok | fail }. */
  const [cat, setCat] = useState({ q: "", rows: [], state: "idle" });
  const [done, setDone] = useState(() => new Set());
  const [busy, setBusy] = useState(() => new Set());
  /* Lo que lee el lector de pantalla al añadir (la fila cambia sola de botón a «Añadida»). */
  const [said, setSaid] = useState("");
  const input = useRef(null);
  const seq = useRef(0);
  const abort = useRef(null);
  const taken = useRef(new Set());
  const q = text.trim();

  useEffect(() => {
    input.current?.focus?.({ preventScroll: true });
    return () => abort.current?.abort();
  }, []);

  const have = useMemo(() => new Set(pl.keys), [pl.keys]);
  const term = libraryQuery(q);
  const mine = useMemo(
    () => (term ? searchSongs(index, term).slice(0, SHOWN) : []).map((entry) => ({
      id: `lib:${entry.key}`, entry, title: entry.title, artist: entry.artist, album: entry.album,
      art: entry.thumbKey ? keyUrl(entry.thumbKey) : "", inList: have.has(entry.key),
    })),
    [index, term, have]
  );
  /* Del catálogo, lo que no es ya una de las de arriba. */
  const online = useMemo(() => {
    const shown = new Set(mine.map((r) => r.entry.key));
    return cat.rows.flatMap((t) => {
      const owned = ownedEntryFor(t, index.entries, savedById, byKey);
      if (owned && shown.has(owned.key)) return [];
      return [{
        id: `cat:${rowKey(t)}`, result: t, title: t.title, artist: t.artist, album: t.album,
        art: t.artwork_url ? thumbUrl(t.artwork_url) : "", inList: Boolean(owned && have.has(owned.key)),
      }];
    });
  }, [cat.rows, mine, index.entries, savedById, byKey, have]);

  const search = async () => {
    if (!q) return;
    const mySeq = ++seq.current;
    abort.current?.abort();
    const ac = new AbortController();
    abort.current = ac;
    setCat({ q, rows: [], state: "loading" });
    try {
      const r = await fetch(`${API}/search?${buildSearchParams(q, "matched")}`, { signal: ac.signal });
      if (!r.ok) throw new Error("search");
      const d = await r.json();
      if (mySeq === seq.current) setCat({ q, rows: uniqueResults(d.results), state: "ok" });
    } catch (e) {
      if (e.name !== "AbortError" && mySeq === seq.current) setCat({ q, rows: [], state: "fail" });
    }
  };

  const mark = (set, id, on) => set((cur) => {
    const next = new Set(cur);
    if (on) next.add(id);
    else next.delete(id);
    return next;
  });
  /* `taken` frena el segundo toque, que puede llegar antes del repintado. */
  const add = async (row) => {
    if (taken.current.has(row.id)) return;
    taken.current.add(row.id);
    /* Antes de escribir: al entrar la primera cancion la lista deja de estar
       vacia y el buscador tiene que seguir abierto. */
    onAdded?.();
    mark(setBusy, row.id, true);
    const ok = await addToList(pl, row, { query: cat.q, lib: { entries: index.entries, byKey }, show });
    taken.current.delete(row.id);
    mark(setBusy, row.id, false);
    if (!ok) return;
    mark(setDone, row.id, true);
    setSaid(`«${row.title}» añadida a ${pl.name}`);
  };

  const rows = (list) => list.map((row) => (
    <Row key={row.id} row={row} listName={pl.name} added={row.inList || done.has(row.id)}
      busy={busy.has(row.id)} onAdd={add} />
  ));

  return (
    <section className="ladd" aria-label="Añadir canciones a esta lista">
      <form className="ladd__bar" role="search" onSubmit={(e) => { e.preventDefault(); search(); }}
        onKeyDown={(e) => {
          if (e.key !== "Escape" || !onClose) return;
          e.stopPropagation();
          onClose();
        }}>
        <label className="lsearch">
          <Icon name="MagnifyingGlass" size="sm" />
          <span className="sr-only">Buscar canciones para añadir</span>
          <input ref={input} type="search" value={text} placeholder="Buscar canciones para añadir"
            autoComplete="off" enterKeyHint="search" onChange={(e) => setText(e.target.value)} />
        </label>
        <button type="submit" className="lbtn" disabled={!q}>Buscar</button>
        {onClose && <button type="button" className="lbtn lbtn--go" onClick={onClose}>Listo</button>}
      </form>
      <p className="sr-only" role="status">{said}</p>
      {!q && (
        <p className="ladd__hint">Escribe para buscar en tu biblioteca; con «Buscar» miras también en el catálogo.</p>
      )}
      {mine.length > 0 && (
        <div className="ladd__list" role="group" aria-label="En tu biblioteca">
          <h2 className="sh2">En tu biblioteca</h2>
          {rows(mine)}
        </div>
      )}
      {q && cat.state !== "idle" && (cat.state !== "ok" || online.length > 0 || !cat.rows.length) && (
        <div className="ladd__list" role="group" aria-label="Del catálogo" aria-busy={cat.state === "loading" || undefined}>
          <h2 className="sh2">Del catálogo</h2>
          {cat.state === "loading" && <p className="ladd__hint">Buscando…</p>}
          {cat.state === "fail" && <p className="ladd__hint" role="alert">No se pudo buscar en el catálogo. Inténtalo de nuevo.</p>}
          {cat.state === "ok" && !online.length && <p className="ladd__hint">Sin resultados en el catálogo para «{cat.q}».</p>}
          {rows(online)}
        </div>
      )}
    </section>
  );
}
