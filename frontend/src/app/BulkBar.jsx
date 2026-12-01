import { useLayoutEffect, useRef, useState } from "react";
import { keyUrl } from "../shared/api.js";
import { Icon } from "../shared/icons.jsx";
import Sheet, { SheetBar } from "../shared/Sheet.jsx";
import { engine } from "../player/engine.js";
import { tracksFor } from "../player/savedTrack.js";
import { playlists, usePlaylists } from "../listen/playlists.js";
import { useListen } from "../listen/ListenProvider.jsx";
import { selection, useSelection } from "./selection.js";
import "./selbar.css";

/* ---------------------------------------------------------------------------
   BARRA DE ACCIONES MASIVA

   Aparece cuando hay filas seleccionadas con Ctrl/Shift+clic. Sus dos acciones
   son las del menu de una cancion pero sobre toda la seleccion: encolar y meter
   en una lista. Esta siempre montada (data-state decide si se ve), asi la salida
   se anima y el lector tiene desde el principio donde oir cuantas hay.
   ------------------------------------------------------------------------- */

function PlaylistPicker({ onClose, onPick }) {
  const list = usePlaylists((s) => s.list);
  return (
    <Sheet title="Añadir a una lista" onClose={onClose}>
      <SheetBar title="Añadir a una lista" onClose={onClose} />
      <div className="bulk__picker">
        {list.length ? (
          list.map((p) => (
            <button key={p.id} type="button" className="bulk__pl" onClick={() => onPick(p)}>
              {p.name}
            </button>
          ))
        ) : (
          <p className="bulk__empty">Todavía no tienes listas.</p>
        )}
      </div>
    </Sheet>
  );
}

/* `view` es la vista a la vista (viewKey): otra pestana, otra pagina o volver
   atras borran la seleccion. */
export default function BulkBar({ view }) {
  const picked = useSelection();
  const { ctx, model } = useListen();
  const [picking, setPicking] = useState(false);
  /* La cuenta se conserva mientras la barra sale. */
  const count = useRef(0);
  if (picked.length) count.current = picked.length;
  const open = picked.length > 0;

  const seen = useRef(view);
  useLayoutEffect(() => {
    if (seen.current === view) return;
    seen.current = view;
    selection.clear();
  }, [view]);

  /* Aparta los avisos mientras la barra se ve (CSS: body.has-sel). */
  useLayoutEffect(() => {
    document.body.classList.toggle("has-sel", open);
    return () => document.body.classList.remove("has-sel");
  }, [open]);

  /* El selector de listas no vive en la pila de navegacion: Escape lo cierra
     aqui, antes de que App lo lea como "limpiar" o "atras". */
  useLayoutEffect(() => {
    if (!picking) return undefined;
    if (!open) {
      setPicking(false);
      return undefined;
    }
    const onKey = (e) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setPicking(false);
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [picking, open]);

  const keys = picked.map((e) => e.key);
  const n = count.current;
  const note = n ? `${n} ${n === 1 ? "seleccionada" : "seleccionadas"}` : "";
  const done = (msg) => {
    ctx.show?.(msg);
    selection.clear();
  };

  return (
    <>
      <span className="sr-only" role="status">
        {open ? note : ""}
      </span>
      <div className="selbar" role="toolbar" aria-label="Acciones sobre la selección" data-state={open ? "open" : "closed"}>
        <div className="selbar__pill">
          <b>{note}</b>
          <button
            type="button"
            className="selbar__btn"
            title="Añadir a cola"
            onClick={() => {
              const tracks = tracksFor(picked, model.byKey, model.savedById, keyUrl);
              tracks.forEach((t) => engine.enqueue(t));
              done(tracks.length ? `Añadidas ${tracks.length} a la cola` : "No se pudo añadir a la cola");
            }}
          >
            <Icon name="Queue" size="sm" /> <span className="selbar__txt">Añadir a cola</span>
          </button>
          <button type="button" className="selbar__btn" title="Añadir a playlist" onClick={() => setPicking(true)}>
            <Icon name="Plus" size="sm" /> <span className="selbar__txt">Añadir a playlist</span>
          </button>
          {/* Sin «Quitar»: hideKeys solo oculta hasta reiniciar y no borra.
              Vuelve cuando use el borrado diferido con confirmación y Deshacer. */}
          <button type="button" className="selbar__btn selbar__btn--close" aria-label="Limpiar selección" onClick={selection.clear}>
            <Icon name="X" size="sm" />
          </button>
        </div>
      </div>
      {picking && open && (
        <PlaylistPicker
          onClose={() => setPicking(false)}
          onPick={(p) => {
            playlists.addKeys(p.id, keys);
            setPicking(false);
            done(`Añadidas a ${p.name}`);
          }}
        />
      )}
    </>
  );
}
