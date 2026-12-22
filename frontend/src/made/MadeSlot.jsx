import { useEffect, useState } from "react";
import { afterIdle } from "../shared/raf.js";
import { useNav } from "../app/useNav.js";
import "./shelf.css";

/* ---------------------------------------------------------------------------
   EL SITIO DE «HECHAS PARA TI»

   Inicio y Tu biblioteca pintan primero lo suyo: el estante guarda su hueco y
   su codigo y su peticion llegan con la app ya parada.
   ------------------------------------------------------------------------- */

let Ready = null;

export const ShelfSkeleton = () => (
  <div className="made__shelf" role="status" aria-label="Preparando tus listas">
    {[0, 1, 2].map((i) => (
      <span key={i} className="made__card made__sk" style={{ "--i": i }}>
        <span className="msk" /><span className="msk" /><span className="msk" />
      </span>
    ))}
  </div>
);

export default function MadeSlot({ tab }) {
  const active = useNav()?.activeId === tab;
  const [Shelf, setShelf] = useState(() => Ready);
  useEffect(() => {
    if (Shelf || !active) return undefined;
    let alive = true;
    const cancel = afterIdle(() => {
      import("./MadeShelf.jsx").then((m) => {
        Ready = m.default;
        if (alive) setShelf(() => Ready);
      }, () => {});
    });
    return () => {
      alive = false;
      cancel();
    };
  }, [Shelf, active]);
  if (Shelf) return <Shelf tab={tab} active={active} />;
  return (
    <section className="sec made">
      <div className="shead"><h2 className="sh2">Hechas para ti</h2></div>
      <ShelfSkeleton />
    </section>
  );
}
