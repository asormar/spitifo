import { useCallback, useEffect, useState } from "react";
import { Icon } from "../shared/icons.jsx";
import SearchField from "../shared/SearchField.jsx";
import { useTheme } from "../shared/theme.js";
import { cx } from "../shared/ui.jsx";
import { PLACEHOLDER, isYouTubeUrl } from "../download/constants.js";
import { searchTyped, useSearchBusy, useSearchDraft, useSearchSuggestions } from "../download/searchDraft.js";
import { requestSearch } from "../download/searchRequest.js";
import { useNav } from "./useNav.js";
import { backToLabel } from "./crossMode.js";

/* ---------------------------------------------------------------------------
   BARRA DE ARRIBA (escritorio)

   "Volver" mientras hay una pagina abierta o Ajustes (en escritorio no pintan
   el suyo; una hoja o un menu no son paginas), EL buscador de la app y el tema. El buscador comparte el
   texto con Buscar (searchDraft): escribir lleva a Buscar (a su raiz, donde
   estan los resultados) y sugiere, y Enter lanza la busqueda de descargas.
   Enfocarlo no cambia de vista.
   ------------------------------------------------------------------------- */

/* Pegar un enlace de YouTube (solo el enlace: es lo que Enter trata como tal)
   lo deja en el campo y lo confirma. El aviso se va al cambiar el texto o al
   buscar. Lo usan este campo y el de Buscar en el telefono. */
export function usePasteNote(q, setQ, busy) {
  const [pasted, setPasted] = useState("");
  useEffect(() => {
    setPasted((p) => (p === q ? p : ""));
  }, [q]);
  useEffect(() => {
    if (busy) setPasted("");
  }, [busy]);
  const onPaste = useCallback(
    (e) => {
      const text = (e.clipboardData?.getData("text") || "").trim();
      if (!isYouTubeUrl(text)) return false;
      e.preventDefault();
      setQ(text);
      setPasted(text);
      return true;
    },
    [setQ]
  );
  const clear = useCallback(() => setPasted(""), []);
  return { shown: Boolean(pasted) && pasted === q, onPaste, clear };
}

/* Va debajo del campo. La region viva esta siempre montada y solo cambia su
   texto: asi el lector de pantalla lo anuncia, y una vez (hay un campo a la
   vista). `float`: en la barra de arriba flota sobre la pagina. */
export function PasteNote({ shown, float }) {
  return (
    <div className={cx(shown && (float ? "sfcombo" : "sscr__field"))}>
      <p
        role="status"
        className={cx("rhead__progress", shown && float && "sfcombo__row")}
        style={float ? { cursor: "auto" } : undefined}
      >
        {shown && (
          <>
            <span aria-hidden="true">✓</span> Enlace de YouTube detectado · listo para buscar
          </>
        )}
      </p>
    </div>
  );
}

export default function TopBar({ onHelp }) {
  const nav = useNav();
  const [q, setQ] = useSearchDraft();
  const busy = useSearchBusy();
  const [suggestions] = useSearchSuggestions();
  const [theme, chooseTheme] = useTheme();
  const dark = theme === "dark";
  const toggle = `Cambiar al tema ${dark ? "claro" : "oscuro"}`;

  const showResults = () => nav.goTab("search", { root: true });
  const note = usePasteNote(q, setQ, busy);

  const type = (text) => {
    setQ(text);
    if (text) showResults();
  };

  const submit = () => {
    note.clear();
    requestSearch(q, { remember: true });
    showResults();
  };

  const pick = (item) => {
    const text = item?.title || "";
    setQ(text);
    requestSearch(text, { remember: true });
    showResults();
  };

  /* En PC el campo esta aqui: bajar con la lista cerrada lleva el foco a la
     primera fila de resultados en vez de no hacer nada. */
  const arrowDown = (e) => {
    /* Las pantallas ocultas siguen montadas y tambien tienen filas. */
    const row = [
      ...document.querySelectorAll(".rlist .res__main, .rlist .typerow__main, .rlist .disc"),
    ].find((el) => el.getClientRects().length);
    if (!row) return;
    e.preventDefault();
    row.focus({ preventScroll: true });
  };

  return (
    <header className="topbar">
      {(nav.pageOf(nav.tab) || nav.settings) && (
        <button
          type="button"
          className="cbtn cbtn--soft"
          aria-label={backToLabel(nav)}
          title={backToLabel(nav)}
          onClick={nav.back}
        >
          <Icon name="CaretLeft" size="lg" />
        </button>
      )}

      <div className="topbar__field sfwrap">
        <SearchField
          value={q}
          onChange={type}
          onTyping={searchTyped.set}
          onSubmit={submit}
          onPaste={(e) => note.onPaste(e) && showResults()}
          go="Buscar"
          ghost
          busy={busy}
          listId="topbar-combo"
          suggestions={suggestions}
          onPickSuggestion={pick}
          onArrowDown={arrowDown}
          placeholder={PLACEHOLDER.default}
          label="Qué quieres escuchar"
        />
        <PasteNote shown={note.shown} float />
      </div>

      <button
        type="button"
        className="cbtn"
        aria-label="Ver atajos de teclado"
        title="Atajos de teclado (?)"
        onClick={onHelp}
      >
        <Icon name="Keyboard" size="lg" />
      </button>

      <button
        type="button"
        className="cbtn topbar__theme"
        aria-label={toggle}
        title={toggle}
        onClick={() => chooseTheme(dark ? "light" : "dark")}
      >
        <Icon name={dark ? "Sun" : "Moon"} weight="fill" size="lg" />
      </button>
    </header>
  );
}
