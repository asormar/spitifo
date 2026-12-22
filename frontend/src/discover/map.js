/* ---------------------------------------------------------------------------
   MAPA DE GENEROS: matematica pura

   Sin React ni DOM: se prueba en node. El lienzo (mapCanvas.js) solo dibuja y
   mueve la vista; todo lo que decide dónde cae un punto, qué se toca, qué
   etiqueta cabe o a dónde vuela la cámara vive acá.

   Convenciones
     mundo   cuadrado 0..1 (x, y). El JSON trae enteros 0..65535.
     vista   { x, y, k }: centro en el mundo y píxeles CSS por unidad de mundo.
     tamaño  { w, h } del lienzo en píxeles CSS.
   ------------------------------------------------------------------------- */

export const CLUSTERS = 16;
/* Acercamiento máximo, en veces sobre el encuadre de todo el mapa. */
export const MAX_ZOOM = 40;
/* Margen del encuadre y holgura de paneo, en unidades de mundo. */
export const FIT_PAD = 0.04;
export const SLACK = 0.12;
export const MAX_LABELS = 34;

const ASCII = /^[\x00-\x7f]*$/;

/* Minúsculas sin acentos ni mayúsculas: "Bossa Nová" y "bossa nova" coinciden. */
export function normalize(text) {
  const s = String(text ?? "");
  /* Casi todos los géneros son ASCII: sin NFD ni marcas que quitar. */
  if (ASCII.test(s)) return s.toLowerCase().replace(/\s+/g, " ").trim();
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/* --- Decodificación --------------------------------------------------------- */

/* Rejilla uniforme en CSR (inicio por celda + índices): se arma una vez y sirve
   para tocar un género sin recorrer los miles. */
export function buildGrid(xs, ys, cells) {
  const n = xs.length;
  const g = cells || Math.max(8, Math.min(128, Math.round(Math.sqrt(n / 3))));
  const at = (v) => Math.min(g - 1, Math.max(0, Math.floor(v * g)));
  const start = new Uint32Array(g * g + 1);
  for (let i = 0; i < n; i++) start[at(ys[i]) * g + at(xs[i]) + 1]++;
  for (let c = 0; c < g * g; c++) start[c + 1] += start[c];
  const fill = start.slice(0, g * g);
  const items = new Uint32Array(n);
  for (let i = 0; i < n; i++) items[fill[at(ys[i]) * g + at(xs[i])]++] = i;
  return { cells: g, start, items };
}

/* Columnas JSON -> arreglos tipados. Lanza si el archivo no es el esperado, para
   que la pantalla muestre el error en vez de dibujar basura. */
export function decodeMap(raw) {
  const names = raw?.n;
  const count = Array.isArray(names) ? names.length : 0;
  const cols = [raw?.x, raw?.y, raw?.c, raw?.w];
  if (!count || cols.some((a) => !Array.isArray(a) || a.length !== count)) {
    throw new Error("El mapa de géneros no tiene el formato esperado");
  }
  const xs = new Float32Array(count);
  const ys = new Float32Array(count);
  const c = new Uint8Array(count);
  const w = new Uint8Array(count);
  const rStart = new Uint32Array(count + 1);
  const flat = [];
  /* seen[j] === i: j ya está en la lista de i (sin un Set por género). */
  const seen = new Int32Array(count).fill(-1);
  for (let i = 0; i < count; i++) {
    xs[i] = raw.x[i] / 65535;
    ys[i] = raw.y[i] / 65535;
    c[i] = Math.min(CLUSTERS - 1, Math.max(0, raw.c[i] | 0));
    w[i] = Math.min(100, Math.max(0, Math.round(raw.w[i]) || 0));
    /* Un índice fuera de rango o repetido se descarta: nunca rompe el dibujo. */
    for (const j of raw.r?.[i] || []) {
      if (Number.isInteger(j) && j >= 0 && j < count && j !== i && seen[j] !== i) {
        seen[j] = i;
        flat.push(j);
      }
    }
    rStart[i + 1] = flat.length;
  }
  /* Los más centrales primero: es el orden en que compiten por una etiqueta. */
  const order = Uint32Array.from({ length: count }, (_, i) => i).sort(
    (a, b) => w[b] - w[a] || a - b
  );
  /* Por color, para dibujar un trazo por color y no uno por punto. */
  const clStart = new Uint32Array(CLUSTERS + 1);
  for (let i = 0; i < count; i++) clStart[c[i] + 1]++;
  for (let k = 0; k < CLUSTERS; k++) clStart[k + 1] += clStart[k];
  const fill = clStart.slice(0, CLUSTERS);
  const clIdx = new Uint32Array(count);
  for (let i = 0; i < count; i++) clIdx[fill[c[i]]++] = i;

  return {
    count,
    names,
    norm: names.map(normalize),
    mb: raw.mb || [],
    x: xs,
    y: ys,
    c,
    w,
    rStart,
    rIdx: Uint32Array.from(flat),
    order,
    clStart,
    clIdx,
    grid: buildGrid(xs, ys),
  };
}

export function related(data, i) {
  return data.rIdx.subarray(data.rStart[i], data.rStart[i + 1]);
}

/* Nombre normalizado -> indice. Con nombres repetidos gana el primero. */
export function genreIndex(data) {
  const map = new Map();
  data.norm.forEach((name, i) => {
    if (!map.has(name)) map.set(name, i);
  });
  return map;
}

/* "Para explorar": generos vecinos de los del usuario que el usuario aun no
   tiene. Cada genero del usuario (los primeros `from`, en su orden) aporta sus
   vecinos mas centrales y se reparten por turnos, para que el primero no se
   quede con todos los sitios. Devuelve [{ i, near }]: `near` es el genero del
   usuario del que cuelga. */
export function exploreGenres(data, mine, limit = 6, from = 5) {
  const own = new Set(mine);
  const lists = mine.slice(0, from).map((near) => ({
    near,
    rest: Array.from(related(data, near))
      .filter((j) => !own.has(j))
      .sort((a, b) => data.w[b] - data.w[a] || a - b),
  }));
  const out = [];
  const taken = new Set();
  for (let round = 0; out.length < limit && lists.some((l) => l.rest.length); round++) {
    for (const l of lists) {
      while (l.rest.length && taken.has(l.rest[0])) l.rest.shift();
      const j = l.rest.shift();
      if (j === undefined) continue;
      taken.add(j);
      out.push({ i: j, near: l.near });
      if (out.length >= limit) break;
    }
  }
  return out;
}

/* --- Vista ------------------------------------------------------------------ */

export const fitScale = (size, pad = FIT_PAD) => Math.min(size.w, size.h) / (1 + 2 * pad);

export function limits(size) {
  const min = fitScale(size);
  return { min, max: min * MAX_ZOOM };
}

export const toScreen = (v, size, wx, wy) => ({
  x: (wx - v.x) * v.k + size.w / 2,
  y: (wy - v.y) * v.k + size.h / 2,
});

export const toWorld = (v, size, sx, sy) => ({
  x: (sx - size.w / 2) / v.k + v.x,
  y: (sy - size.h / 2) / v.k + v.y,
});

/* Si el cuadro cabe entero en un eje, ese eje queda centrado; si no, el centro
   no puede salirse del mundo más la holgura. */
function clampAxis(c, extent, slack) {
  const lo = -slack;
  const hi = 1 + slack;
  if (extent >= hi - lo) return 0.5;
  return Math.min(hi - extent / 2, Math.max(lo + extent / 2, c));
}

export function clampView(v, size, lim = limits(size), slack = SLACK) {
  const k = Math.min(lim.max, Math.max(lim.min, v.k));
  return { k, x: clampAxis(v.x, size.w / k, slack), y: clampAxis(v.y, size.h / k, slack) };
}

export function panBy(v, size, dx, dy, lim = limits(size)) {
  return clampView({ k: v.k, x: v.x - dx / v.k, y: v.y - dy / v.k }, size, lim);
}

/* El punto del mundo bajo (sx, sy) no se mueve al escalar. */
export function zoomAt(v, size, sx, sy, factor, lim = limits(size)) {
  const k = Math.min(lim.max, Math.max(lim.min, v.k * factor));
  const p = toWorld(v, size, sx, sy);
  return clampView(
    { k, x: p.x - (sx - size.w / 2) / k, y: p.y - (sy - size.h / 2) / k },
    size,
    lim
  );
}

/* Vista con (wx, wy) en la pantalla en (sx, sy). Sin sx/sy, centrado. */
export function centerOn(size, wx, wy, k, lim, sx = size.w / 2, sy = size.h / 2) {
  return clampView(
    { k, x: wx - (sx - size.w / 2) / k, y: wy - (sy - size.h / 2) / k },
    size,
    lim
  );
}

export const easeOut = (t) => 1 - Math.pow(1 - Math.min(1, Math.max(0, t)), 4);

/* Vuelo entre dos vistas (e = 0..1, ya suavizado). El zoom es exponencial y el
   centro avanza con el mismo ritmo en pantalla: el destino no se sale del
   cuadro a mitad de camino aunque el acercamiento sea grande. */
export function flyView(a, b, e) {
  if (e <= 0) return a;
  if (e >= 1) return b;
  const k = a.k * Math.pow(b.k / a.k, e);
  const span = 1 / a.k - 1 / b.k;
  const s = Math.abs(span) < 1e-12 ? e : (1 / a.k - 1 / k) / span;
  return { k, x: a.x + (b.x - a.x) * s, y: a.y + (b.y - a.y) * s };
}

/* --- Inercia ---------------------------------------------------------------- */

/* Velocidad (px/s) con las muestras de los últimos `win` ms del arrastre. */
export function releaseVelocity(samples, now, win = 90) {
  const recent = samples.filter((s) => now - s.t <= win);
  if (recent.length < 2) return { vx: 0, vy: 0 };
  const a = recent[0];
  const b = recent[recent.length - 1];
  const dt = (b.t - a.t) / 1000;
  if (dt <= 0) return { vx: 0, vy: 0 };
  return { vx: (b.x - a.x) / dt, vy: (b.y - a.y) / dt };
}

/* Frenado exponencial: devuelve la velocidad nueva y el desplazamiento exacto
   de este paso (no depende de la tasa de fotogramas). */
export function inertiaStep(vx, vy, dtMs, tau = 0.325) {
  const dt = dtMs / 1000;
  const f = Math.exp(-dt / tau);
  const run = tau * (1 - f);
  return { vx: vx * f, vy: vy * f, dx: vx * run, dy: vy * run };
}

/* --- Tocar un género -------------------------------------------------------- */

/* El más cercano a (wx, wy) dentro de `radius` (unidades de mundo), o -1.
   Con `size(i)` (el radio dibujado, en la unidad que sea) la distancia cuenta en
   radios de cada punto: entre dos vecinos gana el que se ve más grande, y el
   diminuto solo si el dedo cae encima de él. */
export function hitTest(grid, xs, ys, wx, wy, radius, size) {
  const { cells, start, items } = grid;
  const at = (v) => Math.min(cells - 1, Math.max(0, Math.floor(v * cells)));
  const x0 = at(wx - radius);
  const x1 = at(wx + radius);
  const y0 = at(wy - radius);
  const y1 = at(wy + radius);
  let best = -1;
  let bestD = size ? Infinity : radius * radius;
  for (let cy = y0; cy <= y1; cy++) {
    for (let cx = x0; cx <= x1; cx++) {
      const c = cy * cells + cx;
      for (let p = start[c]; p < start[c + 1]; p++) {
        const i = items[p];
        const dx = xs[i] - wx;
        const dy = ys[i] - wy;
        let d = dx * dx + dy * dy;
        if (size) d = d > radius * radius ? Infinity : d / size(i) ** 2;
        if (d < Infinity && d <= bestD) {
          bestD = d;
          best = i;
        }
      }
    }
  }
  return best;
}

/* La etiqueta bajo (x, y), o -1. `boxes`: [{ i, x0, x1, y }] en píxeles, con `y`
   en el centro del texto. `pad` agranda cada caja; si el punto cae en el margen
   de varias, gana la más cercana. */
export function hitLabel(boxes, x, y, pad = 0, half = 7) {
  let best = -1;
  let bestD = pad * pad;
  for (const b of boxes) {
    const dx = Math.max(b.x0 - x, 0, x - b.x1);
    const dy = Math.max(Math.abs(y - b.y) - half, 0);
    const d = dx * dx + dy * dy;
    if (d <= bestD) {
      bestD = d;
      best = b.i;
    }
  }
  return best;
}

/* --- Etiquetas con nivel de detalle ---------------------------------------- */

/* Nombres centrados bajo su punto. Van por orden (`first`: el elegido y los
   suyos; luego, los de mas peso) y solo entra el que cabe entero sin tocar a
   otro ni a lo que tapan los controles (`avoid`: [x0, y0, x1, y1]). Al acercar
   hay mas sitio y salen otros. Devuelve [{ i, x, y }], el centro del texto. */
export function placeLabels({ order, xs, ys, view, size, center, measure, radius, first = [], avoid = [], max = MAX_LABELS, height = 18, edge = 4 }) {
  const rects = [...avoid];
  const out = [];
  const tryPlace = (i) => {
    const x = (xs[i] - view.x) * view.k + center.x;
    const y = (ys[i] - view.y) * view.k + center.y;
    if (x < 0 || y < 0 || x > size.w || y > size.h) return;
    const y0 = y + radius(i) + 4;
    const y1 = y0 + height;
    if (y1 > size.h - edge) return;
    /* Si ni un texto de ancho cero cabe, no hace falta medirlo. */
    if (rects.some((q) => x > q[0] && x < q[2] && y0 < q[3] && y1 > q[1])) return;
    const half = measure(i) / 2 + 5;
    if (x - half < edge || x + half > size.w - edge) return;
    if (rects.some((q) => x - half < q[2] && x + half > q[0] && y0 < q[3] && y1 > q[1])) return;
    rects.push([x - half, y0, x + half, y1]);
    out.push({ i, x, y: (y0 + y1) / 2 });
  };
  first.forEach(tryPlace);
  const taken = new Set(first);
  for (let p = 0; p < order.length && out.length < max; p++) if (!taken.has(order[p])) tryPlace(order[p]);
  return out;
}

/* --- Buscador --------------------------------------------------------------- */

/* Prefijo del nombre > prefijo de una palabra > contiene. Dentro de cada grupo,
   el más central primero y, a igualdad, el nombre más corto. */
export function searchGenres(data, query, limit = 8) {
  const q = normalize(query);
  if (!q) return [];
  const groups = [[], [], []];
  for (let i = 0; i < data.count; i++) {
    const at = data.norm[i].indexOf(q);
    if (at < 0) continue;
    const prev = at > 0 ? data.norm[i][at - 1] : "";
    groups[at === 0 ? 0 : prev === " " || prev === "-" ? 1 : 2].push(i);
  }
  const byRank = (a, b) =>
    data.w[b] - data.w[a] || data.norm[a].length - data.norm[b].length || a - b;
  const out = [];
  for (const g of groups) {
    g.sort(byRank);
    for (const i of g) {
      if (out.length >= limit) return out;
      out.push(i);
    }
  }
  return out;
}

/* "360ms" o "0.36s" -> milisegundos. */
export function parseMs(text, fallback = 360) {
  const m = /^\s*([\d.]+)\s*(ms|s)\s*$/.exec(text || "");
  if (!m) return fallback;
  return m[2] === "s" ? parseFloat(m[1]) * 1000 : parseFloat(m[1]);
}
