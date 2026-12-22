import { useMemo } from "react";
import { constellation } from "./constellation.js";

/* El color de un genero, para quien pinta con --gc. */
export const genreVar = (data, i) => (data && i >= 0 ? { "--gc": `var(--tile-${data.c[i]})` } : { "--gc": "var(--tile-2)" });

/* El trozo del mapa alrededor de un genero: adorno, el nombre va al lado. */
export function Con({ data, i, square = false }) {
  const c = useMemo(() => (data && i >= 0 ? constellation(data, i, square) : null), [data, i, square]);
  if (!c) return null;
  return (
    <svg className="con" viewBox={`0 0 ${c.w} 100`} preserveAspectRatio="xMidYMid slice" aria-hidden="true">
      <path d={c.lines} fill="none" stroke="#fff" strokeOpacity=".32" />
      <path d={c.dots} fill="#fff" fillOpacity=".38" />
      <circle cx={c.x} cy={c.y} r={square ? 11 : 9} fill="var(--gc)" stroke="#fff" strokeWidth="3" />
    </svg>
  );
}

export const GenreCover = ({ data, i, className = "mcv gcv" }) => (
  <span className={className} style={genreVar(data, i)}><Con data={data} i={i} square /></span>
);
