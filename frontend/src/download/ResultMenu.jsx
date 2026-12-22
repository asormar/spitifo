import { useRef } from "react";
import Sheet, { Popover, SheetBar } from "../shared/Sheet.jsx";
import { usePc } from "../shared/viewport.js";
import { Icon } from "./icons.jsx";
import { menuKeys } from "./menuKeys.js";
import "./rows.css";

/* ---------------------------------------------------------------------------
   MENUS DEL MODO DESCARGAR

   La misma infraestructura que el menu de resoluciones y el de la biblioteca:
   hoja en telefono, popover en escritorio, en la pila de navegacion (así Escape
   y el atras de Android lo cierran) y con el foco de vuelta en el boton. Flechas
   recorren los items, Inicio y Fin saltan a los extremos. Los grupos llevan su
   etiqueta para el lector de pantalla (un menu plano, como el de una lista, va
   en un solo grupo sin etiqueta); los que no tienen items no se pintan.
   ------------------------------------------------------------------------- */

/* `icon`: el componente de iconos de quien llama. Cada vista registra solo los
   glifos que usa (listen/icons.jsx, discover/icons.jsx): con el de aqui, los
   menus de lista o de las listas hechas para ti saldrian sin icono. */
export function MenuBody({ groups, title, onPick, icon: Glyph = Icon }) {
  const ref = useRef(null);
  const first = groups.flatMap((g) => g.items).find((it) => !it.disabled)?.kind;

  return (
    <div
      ref={ref}
      className="rm"
      role="menu"
      aria-label={`Opciones de ${title}`}
      tabIndex={-1}
      onKeyDown={(e) => menuKeys(e, ref.current, '[role="menuitem"]:not(:disabled)')}
    >
      {groups.map((g, n) => (
        <div key={g.label || n} role="group" aria-label={g.label}>
          {g.label && <p className="rm__g" aria-hidden="true">{g.label}</p>}
          {g.items.map((it) => (
            <button
              key={it.kind}
              type="button"
              role="menuitem"
              className={it.danger ? "rm__i rm__i--bad" : "rm__i"}
              data-autofocus={it.kind === first ? "" : undefined}
              disabled={it.disabled || undefined}
              onClick={() => onPick(it.kind)}
            >
              <span className="rm__h">
                <Glyph name={it.icon} size="md" />
                {it.sub ? (
                  <span className="rm__tx">
                    {it.text}
                    <small>{it.sub}</small>
                  </span>
                ) : (
                  it.text
                )}
              </span>
            </button>
          ))}
        </div>
      ))}
    </div>
  );
}

/* La misma hoja/popover para cualquier menu en modo Descargar: el de una fila,
   el del album y el del artista, y el de una cancion de la biblioteca (que le
   anade una cabecera con la portada). Asi comparten foco, teclado y aspecto. */
export function MenuSurface({ groups, title, anchor, point, onPick, onClose, head, width, icon }) {
  const pc = usePc();
  const body = (
    <>
      {head}
      <MenuBody groups={groups} title={title} onPick={onPick} icon={icon} />
    </>
  );

  if (pc) return <Popover anchor={anchor} point={point} onClose={onClose} width={width}>{body}</Popover>;
  return (
    <Sheet title={`Opciones de ${title}`} onClose={onClose} anchor={anchor}>
      <SheetBar title={`Opciones de ${title}`} onClose={onClose} quiet={!!head} />
      {body}
    </Sheet>
  );
}
