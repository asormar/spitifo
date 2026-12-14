import { useId } from "react";

/* Los dos controles que repite Ajustes. */

/* Un interruptor: toda la fila es UN boton (el texto tambien lo cambia) y el
   dibujo de la derecha no cuenta para el teclado ni para el lector. */
export function SwitchRow({ label, note, checked, onChange, icon }) {
  const id = useId();
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-describedby={id}
      className={`settings__switch-row ${icon ? "pb__row" : "settings__row"}`}
      onClick={() => onChange(!checked)}
    >
      {icon && <span className="pb__ic">{icon}</span>}
      <span className="settings__swtx">
        <span className="settings__label">{label}</span>
        <span className="settings__note" id={id}>{note}</span>
      </span>
      <span className={`settings__switch ${checked ? "is-on" : ""}`} aria-hidden="true">
        <span />
      </span>
    </button>
  );
}

/* Teclas de un grupo de radios: las flechas, Inicio y Fin mueven el foco y
   eligen. Con `pick` en false solo mueven (elegir se hace con Espacio). Va en el
   onKeyDown del grupo. */
export function radioKeys(e, pick = true) {
  if (e.ctrlKey || e.altKey || e.metaKey) return;
  const all = [...e.currentTarget.querySelectorAll('[role="radio"]:not(:disabled)')];
  const n = all.length;
  const at = all.indexOf(e.target);
  const to = { ArrowRight: at + 1, ArrowDown: at + 1, ArrowLeft: at - 1, ArrowUp: at - 1, Home: 0, End: n - 1 }[e.key];
  if (to === undefined || at < 0) return;
  e.preventDefault();
  const next = all[(to + n) % n];
  next.focus();
  if (pick) next.click();
}
