import { cx } from "../shared/ui.jsx";
import { toneVars } from "../shared/cover.js";

/* ---------------------------------------------------------------------------
   CABECERA UNICA DE ALBUM, ARTISTA Y LISTA

   Las tres paginas comparten la misma gramatica: portada (cuadrada, o redonda
   para artistas), titulo, linea de datos y Reproducir y Aleatorio, siempre en el
   mismo sitio. "Volver", Compartir y ⋯ van en la barra (DetailActions). El tamano
   y el titulo se leen de --hero-h y --hero-title, que el CSS fija por ancho de
   pantalla; el componente no decide medidas.
   ------------------------------------------------------------------------- */

export default function DetailHero({ art, title, meta, acts, foot, round, tone }) {
  return (
    <header
      className={cx("dhero", round && "dhero--round")}
      style={round ? toneVars(tone) : undefined}
    >
      <div className="dhero__art">{art}</div>
      <div className="dhero__body">
        <div className="dhero__top">{title}</div>
        {meta}
        {acts}
        {foot}
      </div>
    </header>
  );
}
