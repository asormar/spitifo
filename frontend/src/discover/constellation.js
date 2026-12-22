import { related } from "./map.js";

/* ---------------------------------------------------------------------------
   EL TROZO DE MAPA DE UN GENERO

   Puro: la geometria de los azulejos y las miniaturas (made/covers.jsx) y los
   generos cercanos que ofrece cada lista.
   ------------------------------------------------------------------------- */

const MAX_DOTS = 130;
const LINES = 6;
const UNITS = 65535;
const n1 = (v) => Number(v.toFixed(1));
const dot = (x, y, r) => `M${n1(x - r)} ${n1(y)}a${r} ${r} 0 1 0 ${n1(2 * r)} 0a${r} ${r} 0 1 0 ${n1(-2 * r)} 0`;

/* { w, x, y, lines, dots }: el genero en (x, y) y dos trazos de SVG, en vez de
   un nodo por punto. */
export function constellation(data, i, square = false) {
  const w = square ? 100 : 200;
  const cx = square ? 50 : 138;
  const cy = square ? 50 : 27;
  const s = (50 / (square ? 1500 : 1900)) * UNITS;
  const pts = [];
  for (let j = 0; j < data.count; j++) {
    if (j === i) continue;
    const x = cx + (data.x[j] - data.x[i]) * s;
    const y = cy + (data.y[j] - data.y[i]) * s;
    if (x > -6 && x < w + 6 && y > -6 && y < 106) pts.push([x, y, n1(1.4 + data.w[j] / 26)]);
  }
  const near = [...pts].sort((a, b) => Math.hypot(a[0] - cx, a[1] - cy) - Math.hypot(b[0] - cx, b[1] - cy)).slice(0, LINES);
  return {
    w,
    x: cx,
    y: cy,
    lines: near.map((q) => `M${cx} ${cy}L${n1(q[0])} ${n1(q[1])}`).join(""),
    dots: pts.slice(0, MAX_DOTS).map((q) => dot(...q)).join(""),
  };
}

/* Los `n` generos cercanos: primero los emparentados y, si faltan, los que
   tiene al lado en el mapa. Indices. */
export function nearGenres(data, i, n = 6) {
  const out = Array.from(related(data, i)).slice(0, n);
  if (out.length >= n) return out;
  const have = new Set([i, ...out]);
  const d = (j) => (data.x[j] - data.x[i]) ** 2 + (data.y[j] - data.y[i]) ** 2;
  const rest = [];
  for (let j = 0; j < data.count; j++) if (!have.has(j)) rest.push(j);
  return [...out, ...rest.sort((a, b) => d(a) - d(b)).slice(0, n - out.length)];
}
