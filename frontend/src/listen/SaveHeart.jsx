import { useState } from "react";
import { Icon } from "./icons.jsx";
import { cx } from "../shared/ui.jsx";
import { useSaveTarget } from "./saveSong.js";
import { HAPTIC, haptic } from "../shared/haptics.js";
import "./saveHeart.css";

/* ---------------------------------------------------------------------------
   CORAZON DE GUARDAR

   El mismo boton en una fila de Buscar y en "Ahora suena". Solo mira el estado
   que le da useSaveTarget: el relleno dice si ya esta en la biblioteca y el
   nombre accesible dice que hace el toque. El aviso y el deshacer viven del
   ListenProvider, no aqui.
   ------------------------------------------------------------------------- */

export default function SaveHeart({ t, track, query = "", size = "md", className, force = false }) {
  const [pop, setPop] = useState(false);
  const { show, filled, title, toggle } = useSaveTarget({ t, track, query });
  /* `force` la usan las vistas que ofrecen guardar una muestra: el registro
     sigue decidiendo si esta llena y que hace el toque. */
  if (!show && !force) return null;
  const label = filled
    ? `Quitar «${title}» de tu biblioteca`
    : `Guardar «${title}» en tu biblioteca`;

  return (
    <button
      type="button"
      className={cx("shrt", filled && "is-on", pop && "is-pop", className)}
      aria-pressed={filled}
      aria-label={label}
      title={label}
      onClick={() => {
        setPop(true);
        haptic(HAPTIC.CONFIRM);
        toggle();
      }}
      onAnimationEnd={() => setPop(false)}
    >
      <Icon name="Heart" weight={filled ? "fill" : "regular"} size={size} />
    </button>
  );
}
