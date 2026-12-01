import { setBoundedMap } from "./bounded.js";

/* ---------------------------------------------------------------------------
   COLOR DE LA CABECERA (R43)

   La portada se dibuja en un canvas de 8x8, se toma su color dominante y se
   ajusta el brillo para cada tema hasta que el texto de la cabecera cumpla AA
   en el punto mas fuerte del degradado (55 % del tono sobre el suelo,
   pinkPlay.css). Sin lectura (error de carga o canvas contaminado) no hay tono
   y la cabecera se queda con el de coverTone.
   ------------------------------------------------------------------------- */

const SIDE = 8;
const PEAK = 0.55;
const CAP = 100;

/* Por tema, de tokens.css: --mut (el texto mas flojo), el suelo mas dificil
   (--bg en claro, --s1 de la hoja en oscuro) y hacia donde se mueve el brillo. */
const THEMES = {
  l: { mut: [88, 88, 112], base: [245, 245, 250], to: 255 },
  d: { mut: [167, 167, 191], base: [24, 24, 38], to: 0 },
};

/* El grupo con mas pixeles (3 bits por canal), promediado. Si al menos un 10 %
   de la portada tiene color, cuenta solo ese: los bordes negros, blancos o grises
   no deben ganar a lo que se ve. Los transparentes no cuentan; sin ninguno, null. */
const VIVID = 0.1;
const colourful = (r, g, b) => {
  const hi = Math.max(r, g, b);
  return hi >= 48 && (hi - Math.min(r, g, b)) / hi >= 0.25;
};

export function dominantColor(data) {
  const all = new Map();
  const vivid = new Map();
  let total = 0;
  let coloured = 0;
  const add = (groups, key, i) => {
    let g = groups.get(key);
    if (!g) groups.set(key, (g = [0, 0, 0, 0]));
    for (let c = 0; c < 3; c++) g[c] += data[i + c];
    g[3] += 1;
  };
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 128) continue;
    const key = ((data[i] >> 5) << 6) | ((data[i + 1] >> 5) << 3) | (data[i + 2] >> 5);
    total += 1;
    add(all, key, i);
    if (colourful(data[i], data[i + 1], data[i + 2])) {
      coloured += 1;
      add(vivid, key, i);
    }
  }
  let best = null;
  for (const g of (coloured && coloured >= total * VIVID ? vivid : all).values()) {
    if (!best || g[3] > best[3]) best = g;
  }
  return best && best.slice(0, 3).map((sum) => Math.round(sum / best[3]));
}

const lum = (rgb) =>
  rgb.reduce((total, v, i) => {
    const c = v / 255;
    const lin = c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    return total + lin * [0.2126, 0.7152, 0.0722][i];
  }, 0);

/* El tono mas cercano al original (en pasos del 5 % hacia blanco o negro) cuyo
   punto mas fuerte deja el texto a 4.6:1, con margen sobre el 4.5 de AA. */
function fit(rgb, { mut, base, to }) {
  const text = lum(mut) + 0.05;
  let tone = rgb;
  for (let step = 1; step <= 20; step++) {
    const back = lum(tone.map((v, i) => v * PEAK + base[i] * (1 - PEAK))) + 0.05;
    if ((to ? back / text : text / back) >= 4.6) break;
    tone = rgb.map((v) => Math.round(v + ((to - v) * step) / 20));
  }
  return `rgb(${tone})`;
}

export const headerTones = (rgb) => ({ l: fit(rgb, THEMES.l), d: fit(rgb, THEMES.d) });

const cache = new Map();
export const cachedTones = (url) => cache.get(url);

/* Promesa de { l, d } o null. Solo se guarda lo que se pudo leer: un fallo sin
   red se vuelve a intentar en la siguiente visita. */
export function loadCoverTones(url) {
  if (cache.has(url)) return Promise.resolve(cache.get(url));
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onerror = () => resolve(null);
    img.onload = () => {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = SIDE;
        const g = canvas.getContext("2d");
        g.drawImage(img, 0, 0, SIDE, SIDE);
        const rgb = dominantColor(g.getImageData(0, 0, SIDE, SIDE).data);
        const tones = rgb && headerTones(rgb);
        if (tones) setBoundedMap(cache, url, tones, CAP);
        resolve(tones);
      } catch {
        resolve(null);
      }
    };
    img.src = url;
  });
}
