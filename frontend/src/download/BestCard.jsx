import { Cover } from "../listen/cards.jsx";
import { Icon } from "../shared/icons.jsx";
import "../shared/pinkPlay.css";
import "./bestResult.css";

/* La tarjeta de «Mejor resultado», solo lo que se ve: portada, tipo, titulo,
   linea gris y el rosa. La usan Buscar (BestResult.jsx) y la biblioteca
   (SearchResults.jsx); cada una pone sus datos y lo que hace al tocar.
   `open`: { label, onClick, onPointerEnter, onFocus }; `play`: { on, label,
   onClick, intent } o nada; `intent` son los avisos de puntero que adelantan
   la preparacion del stream. */
export default function BestCard({ kind, title, sub, cover, open, play }) {
  return (
    <div className="bestc">
      <button
        type="button"
        className="bestc__main"
        aria-label={open.label}
        onPointerEnter={open.onPointerEnter}
        onFocus={open.onFocus}
        onClick={open.onClick}
      >
        <Cover {...cover} size={72} className="bestc__cv" />
        <span className="bestc__txt">
          <span className="bestc__kind">{kind}</span>
          <span className="bestc__t">{title}</span>
          <span className="bestc__m">{sub}</span>
        </span>
      </button>
      {play && (
        <button type="button" className="pk pk--s" aria-label={play.label} onClick={play.onClick} {...play.intent}>
          <Icon name={play.on ? "Pause" : "Play"} weight="fill" size="lg" />
        </button>
      )}
    </div>
  );
}
