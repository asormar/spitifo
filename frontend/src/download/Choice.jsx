import { cx } from "../shared/ui.jsx";

/* ---------------------------------------------------------------------------
   UNA ELECCION EN CHIPS

   Los botones llevan aria-pressed: un chip elegido se puede quitar fuera del
   grupo (la fuente elegida, por ejemplo). Tras T91 nadie usa ya la variante
   de radio que tenía este componente (el modo se elige en la hoja de filtros
   y el resto de vistas usa sus propios grupos), así que aquí solo queda el
   toggle que Buscar sigue usando para el tipo y para la fuente.

   options: [{ id, label, title?, dead?, n? }]. `dead` marca una opcion sin
   deshabilitarla (YouTube apagado: el title explica el 0 de resultados). `n` es
   el contador del filtro.
   ------------------------------------------------------------------------- */

export default function Choice({ options, value, onChange, ariaLabel }) {
  return (
    <div className="chips" role="group" aria-label={ariaLabel}>
      {options.map((o) => {
        const on = value === o.id;
        return (
          <button
            key={o.id}
            type="button"
            aria-pressed={on}
            title={o.title}
            className={cx("chip", on && "is-on", o.dead && "is-dead")}
            onClick={() => onChange(o.id)}
          >
            {o.label}
            {o.n != null && <span className="chip__n">{o.n}</span>}
          </button>
        );
      })}
    </div>
  );
}
