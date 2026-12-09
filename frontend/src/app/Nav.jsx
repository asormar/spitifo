import { useLayoutEffect, useRef } from "react";
import { TABS } from "./navigation.js";
import { Icon } from "../shared/icons.jsx";

/* Nombres de Phosphor para cada pestana (ver DESIGN.md > Navigation). */
const TAB_ICON = { home: "House", search: "MagnifyingGlass", library: "Books", discover: "VinylRecord" };

/* Una sola lista para las piezas de la navegacion (barra, puntos y menu
   lateral): el orden de TABS manda en el indicador y en las etiquetas. */
export const ITEMS = [
  { id: "home", label: "Inicio" },
  { id: "search", label: "Buscar" },
  { id: "library", label: "Tu biblioteca" },
  { id: "discover", label: "Descubrir" },
];

const indexOf = (tab) => TABS.indexOf(tab);

/* La barra crece con el texto del sistema (shell.css: min-height, etiquetas
   que envuelven), asi que su alto ya no sale de una constante: se mide y se
   publica en --nav-h, que es de donde cuelgan el mini-reproductor, los avisos
   y el aire al final de la pagina. Sin esto, todo eso quedaria calculado con
   el alto nominal y tapado por la barra crecida. Solo se escribe si cambia
   (redondeado hacia arriba: nunca por debajo de la barra real) y al limpiar
   se retira la propiedad, con lo que vuelve el calc() de la hoja. */
export function observeNavHeight(el, target = document.body, RO = globalThis.ResizeObserver) {
  if (!el || !target?.style) return () => {};
  let last = "";
  const publish = () => {
    const h = Math.ceil(el.getBoundingClientRect().height);
    const next = h > 0 ? `${h}px` : "";
    if (next === last) return;
    last = next;
    if (next) target.style.setProperty("--nav-h", next);
    else target.style.removeProperty("--nav-h");
  };
  publish();
  if (typeof RO !== "function") {
    return () => {
      if (last) target.style.removeProperty("--nav-h");
      last = "";
    };
  }
  const ro = new RO(publish);
  ro.observe(el);
  return () => {
    ro.disconnect();
    if (last) target.style.removeProperty("--nav-h");
    last = "";
  };
}

function useNavHeight() {
  const ref = useRef(null);
  useLayoutEffect(() => observeNavHeight(ref.current), []);
  return ref;
}

export function TabBar({ tab, onTab }) {
  const found = indexOf(tab);
  const index = Math.max(0, found);
  const ref = useNavHeight();
  return (
    <nav ref={ref} className="tabbar" aria-label="Modos">
      {/* La pastilla del icono viaja con transform: es lo unico que se mueve al
          cambiar de pestana. Con Ajustes abierta no hay pestana activa. */}
      {found >= 0 && <span className="tabbar__ind" aria-hidden="true" style={{ "--i": index }} />}
      {ITEMS.map(({ id, label }) => {
        const active = tab === id;
        return (
          <button
            key={id}
            type="button"
            className="tabbar__btn"
            aria-current={active ? "page" : undefined}
            onClick={() => onTab(id)}
          >
            <Icon name={TAB_ICON[id]} weight={active ? "fill" : "regular"} size="lg" />
            <span>{label}</span>
          </button>
        );
      })}
    </nav>
  );
}

/* Variante de paginas deslizables: puntos con las cuatro etiquetas SIEMPRE
   visibles (micro, el mismo tipo que la barra), no solo la de la pestana
   activa. El objetivo de toque de cada punto es de 48 px. */
export function SwipeDots({ tab, onTab }) {
  const ref = useNavHeight();
  return (
    <nav ref={ref} className="dots" aria-label="Modos">
      {ITEMS.map(({ id, label }) => {
        const active = tab === id;
        return (
          <span key={id} className="dots__item">
            <button
              type="button"
              className="dots__btn"
              aria-label={label}
              aria-current={active ? "page" : undefined}
              onClick={() => onTab(id)}
            >
              <span className="dots__dot" aria-hidden="true" />
            </button>
            <span className="dots__name" aria-hidden="true">{label}</span>
          </span>
        );
      })}
    </nav>
  );
}
