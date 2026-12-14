import { useLayoutEffect, useRef, useState } from "react";
import { keyUrl } from "../shared/api.js";
import { Icon } from "../listen/icons.jsx";
import { engine } from "../player/engine.js";
import { tracksFor } from "../player/savedTrack.js";
import { resultTrackFor } from "../download/resultPlayback.js";
import PlaylistPicker from "../listen/PlaylistPicker.jsx";
import { useListen } from "../listen/ListenProvider.jsx";
import { selection, useSelecting, useSelection } from "./selection.js";
import "./selbar.css";

/* ---------------------------------------------------------------------------
   BARRA DE ACCIONES MASIVA

   Aparece con «Seleccionar» o con filas elegidas con Ctrl/Shift+clic. Sus
   acciones son las del menu de una cancion pero sobre toda la seleccion: encolar,
   meter en una lista y, en la pagina de una lista, quitar de ella. Esta siempre montada (data-state decide si se ve), asi la salida
   se anima y el lector tiene desde el principio donde oir cuantas hay.
   ------------------------------------------------------------------------- */

/* La hoja de listas es la del menu de una cancion (listen/PlaylistPicker.jsx):
   mosaico, nombre, numero de canciones y rueda que acaba en check. Aqui se
   abre con todas las claves elegidas (`songKeys`); el aviso lo da ella y la
   seleccion se limpia al cerrarse tras guardar, no al cerrar a mano. */

/* `view` es la vista a la vista (viewKey): otra pestana, otra pagina o volver
   atras borran la seleccion. */
export default function BulkBar({ view }) {
  const picked = useSelection();
  const selecting = useSelecting();
  const { ctx, model } = useListen();
  const [picking, setPicking] = useState(false);
  /* Ya guardada la selección en una lista: al cerrar la hoja se limpia. */
  const added = useRef(false);
  /* La cuenta se conserva mientras la barra sale. */
  const count = useRef(0);
  const open = selecting || picked.length > 0;
  if (open) count.current = picked.length;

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

  /* Escape lo cierra la propia hoja (PlaylistPicker: en captura y antes que
     App lea "limpiar" o "atras"). Sin selección, la hoja no queda abierta
     para la siguiente tanda. */
  useLayoutEffect(() => {
    if (open) return;
    setPicking(false);
    added.current = false;
  }, [open]);

  /* En Buscar conviven canciones de la biblioteca y resultados que aun no son
     tuyos: esos se resuelven al encolar y se guardan al ir a una lista. */
  const results = picked.filter((e) => e.result);
  const keys = picked.filter((e) => !e.result).map((e) => e.key);
  const trackOf = (e) => e.result
    ? resultTrackFor(e.result, { query: e.query, source: `search:${e.query}` }).catch(() => null)
    : tracksFor([e], model.byKey, model.savedById, keyUrl)[0];
  const n = count.current;
  const note = n === 1 ? "1 seleccionada" : `${n} seleccionadas`;
  const remove = open && selection.scope?.remove;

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
            disabled={!picked.length}
            onClick={async () => {
              const list = picked.map(trackOf);
              /* Fuera ya: resolver tarda y un segundo toque encolaria dos veces. */
              selection.clear();
              const tracks = (results.length ? await Promise.all(list) : list).filter(Boolean);
              tracks.forEach((t) => engine.enqueue(t));
              const some = tracks.length < list.length ? `${tracks.length} de ${list.length}` : tracks.length;
              ctx.show?.(tracks.length ? `Añadidas ${some} a la cola` : "No se pudo añadir a la cola");
            }}
          >
            <Icon name="Queue" size="sm" /> <span className="selbar__txt">Añadir a cola</span>
          </button>
          <button type="button" className="selbar__btn" title="Añadir a lista" disabled={!picked.length} onClick={() => setPicking(true)}>
            <Icon name="Plus" size="sm" /> <span className="selbar__txt">Añadir a lista</span>
          </button>
          {/* Solo de una lista: borrar archivos en bloque no tiene confirmación.
              El scope se lee al pulsar, no al pintar: la página lo renueva sin
              que la barra se repinte y el de al pintar dejaría el deshacer viejo. */}
          {remove && (
            <button type="button" className="selbar__btn selbar__btn--icon" aria-label="Quitar de la lista" title="Quitar de la lista"
              disabled={!picked.length} onClick={() => selection.scope?.remove?.()}>
              <Icon name="Trash" size="sm" />
            </button>
          )}
          <button type="button" className="selbar__btn selbar__btn--icon" aria-label="Limpiar selección" onClick={selection.clear}>
            <Icon name="X" size="sm" />
          </button>
        </div>
      </div>
      {picking && open && (
        <PlaylistPicker
          heading="Añadir a una lista"
          songKeys={keys}
          results={results.length ? results.map((e) => e.result) : undefined}
          query={results[0]?.query}
          title="la selección"
          entries={model.entries}
          byKey={model.byKey}
          onNotice={(text, action, ok = true) => {
            /* Solo un aviso de «se añadió» da la selección por guardada: si
               guardar falló, al cerrar la hoja se queda para reintentar. */
            if (ok) added.current = true;
            ctx.show?.(text, action);
          }}
          onClose={() => {
            setPicking(false);
            if (added.current) {
              added.current = false;
              selection.clear();
            }
          }}
        />
      )}
    </>
  );
}
