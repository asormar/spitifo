import { useEffect } from "react";
import { cx } from "../shared/ui.jsx";
import { imports, progressOf, useImports } from "./importStore.js";
import { nf } from "./importPrefs.js";
import "./importStrip.css";

/* ---------------------------------------------------------------------------
   «COMPLETANDO N DE M…» (T115)

   Una línea discreta, cobalto (no es sonido), arriba de la pantalla en la que
   esté el usuario mientras se completan los datos de una importación. No
   bloquea nada; tocarla abre el resultado. Al acabar dice «Tu música de
   Spotify está completa · Ver» hasta que se abre. `here` es la versión del
   propio resultado: sin botón ni «Ver». Es un aviso de estado: se anuncia al
   empezar y al acabar, no en cada número.
   ------------------------------------------------------------------------- */

const NAMES = { spotify: "Spotify", youtube: "YouTube Music", apple: "Apple Music", other: "otra app" };

export default function ImportStrip({ here = false, onOpen }) {
  const { batches, offline, ready } = useImports();
  useEffect(() => {
    if (!ready) imports.refresh();
  }, [ready]);
  const p = progressOf(batches);
  const latest = batches[0];
  if (p.active) {
    const count = `${nf(Math.min(p.done, p.total))} de ${nf(p.total)}`;
    const text = offline
      ? `Sin conexión · completando ${count}, seguirá al volver`
      : p.total ? `Completando ${count}…` : "Completando tus álbumes…";
    const pct = p.total ? Math.round((p.done / p.total) * 100) : 0;
    const Tag = here ? "div" : "button";
    return (
      <Tag
        {...(here ? {} : { type: "button", onClick: () => onOpen?.(latest?.id) })}
        className={cx("istrip", here && "istrip--here")}
      >
        <span className={cx("istrip__ring", offline && "is-off")} style={{ "--p": pct }} aria-hidden="true" />
        <span className="istrip__tx" role="status">{text}</span>
        {!here && <span className="istrip__go">Ver</span>}
      </Tag>
    );
  }
  if (here || !latest || latest.seen || !latest.progress) return null;
  return (
    <button type="button" className="istrip" onClick={() => onOpen?.(latest.id)}>
      <span className="istrip__ok" aria-hidden="true">✓</span>
      <span className="istrip__tx" role="status">Tu música de {NAMES[latest.service] || "otra app"} está completa</span>
      <span className="istrip__go">Ver</span>
    </button>
  );
}
