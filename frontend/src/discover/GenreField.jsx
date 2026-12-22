import { useId, useMemo, useRef, useState } from "react";
import { cx } from "../shared/ui.jsx";
import { Icon } from "./icons.jsx";
import { genreVar } from "./GenreArt.jsx";
import { cap } from "../made/meta.js";
import { searchGenres } from "./map.js";

const MAX = 6;

/* El buscador de generos de Descubrir y del mapa: sugerencias con el color de
   cada uno. Enter abre la primera. */
export default function GenreField({ data, placeholder, label = placeholder, onPick, className }) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState(0);
  const ref = useRef(null);
  const id = useId();
  const found = useMemo(() => (data ? searchGenres(data, query, MAX) : []), [data, query]);
  const show = open && Boolean(data) && query.trim() !== "";
  const list = show && found.length > 0;

  const reset = () => {
    setQuery("");
    setOpen(false);
    setAt(0);
  };
  const pick = (i) => {
    reset();
    ref.current?.blur();
    onPick(i);
  };
  const onKeyDown = (e) => {
    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && found.length) {
      e.preventDefault();
      setOpen(true);
      setAt((n) => (n + (e.key === "ArrowDown" ? 1 : -1) + found.length) % found.length);
    } else if (e.key === "Enter" && found.length && !e.nativeEvent?.isComposing && !e.isComposing) {
      e.preventDefault();
      pick(found[Math.min(at, found.length - 1)]);
    } else if (e.key === "Escape" && query) {
      /* Primero se borra lo escrito; la pagina se queda. */
      e.preventDefault();
      e.stopPropagation();
      reset();
    }
  };

  return (
    <div className={cx("gf", className)} role="search">
      <Icon name="MagnifyingGlass" size="md" className="gf__i" />
      <input
        ref={ref}
        type="text"
        inputMode="search"
        enterKeyHint="search"
        className="gf__in"
        role="combobox"
        aria-expanded={list}
        aria-controls={id}
        aria-autocomplete="list"
        aria-activedescendant={list ? `${id}-${at}` : undefined}
        aria-label={label}
        placeholder={placeholder}
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setAt(0);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={onKeyDown}
      />
      {/* mousedown no le quita el foco al campo antes del click */}
      {list && (
        <ul className="gf__s" id={id} role="listbox" aria-label="Géneros encontrados" onMouseDown={(e) => e.preventDefault()}>
          {found.map((i, n) => (
            <li key={i} id={`${id}-${n}`} className="gf__o" role="option" aria-selected={n === at} style={genreVar(data, i)} onClick={() => pick(i)}>
              <i aria-hidden="true" />{cap(data.names[i])}
            </li>
          ))}
        </ul>
      )}
      {show && !list && <p className="gf__s gf__no" role="status">Ningún género se llama así.</p>}
    </div>
  );
}
