import { Icon } from "../discover/icons.jsx";

/* Los estados que comparten Descubrir, las listas y «Hechas para ti»: un hueco
   con su explicacion, una nota y las filas que aun no llegan. */

export const Blank = ({ icon, title, text, children }) => (
  <div className="mblank">
    <Icon name={icon} size="xl" />
    <h2>{title}</h2>
    {text && <p>{text}</p>}
    {children}
  </div>
);

export const Note = ({ icon, text, onRetry }) => (
  <div className="mnote" role="status">
    <Icon name={icon} size="md" />
    <span>{text}</span>
    {onRetry && <button type="button" className="btn mnote__btn" onClick={onRetry}>Reintentar</button>}
  </div>
);

export const Skeletons = ({ n }) => (
  <div aria-hidden="true">
    {Array.from({ length: n }, (_, i) => (
      <div key={i} className="mskr" style={{ "--i": i }}>
        <span className="msk msk--cv" />
        <span>
          <span className="msk" style={{ width: `${50 + ((i * 13) % 30)}%` }} />
          <span className="msk" style={{ width: `${28 + ((i * 7) % 20)}%` }} />
        </span>
      </div>
    ))}
  </div>
);

export const CATALOG_DOWN = "El catálogo de música no responde. No es tu conexión.";
