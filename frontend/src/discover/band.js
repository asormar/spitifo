import { cap } from "../made/meta.js";
import { readTheme } from "./mapInk.js";

/* ---------------------------------------------------------------------------
   EL MAPA EN SU TARJETA

   Un dibujo quieto de la zona mas poblada, con los generos propios rodeados y
   unos pocos nombres. El mapa de verdad (mapCanvas.js) solo se carga al abrirlo.
   ------------------------------------------------------------------------- */

const CENTER = [31000 / 65535, 44000 / 65535];
const SPAN = [40000 / 65535, 26000 / 65535];
const LABELS = 16;
/* El boton «Abrir el mapa», abajo a la izquierda: ningun nombre va debajo. */
const PILL = { w: 190, h: 74 };

export function drawBand(canvas, data, own) {
  const { clientWidth: w, clientHeight: h } = canvas;
  if (!w || !h) return;
  const ratio = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.round(w * ratio);
  canvas.height = Math.round(h * ratio);
  const g = canvas.getContext("2d");
  const { palette, ink, halo, font } = readTheme(canvas);
  g.setTransform(ratio, 0, 0, ratio, 0, 0);
  const k = Math.max(w / SPAN[0], h / SPAN[1]);
  const z = Math.min(2.4, Math.max(0.8, Math.sqrt(k / (0.011 * 65535))));
  const seen = [];
  g.globalAlpha = 0.86;
  for (let i = 0; i < data.count; i++) {
    const x = (data.x[i] - CENTER[0]) * k + w / 2;
    const y = (data.y[i] - CENTER[1]) * k + h / 2;
    if (x < -20 || y < -20 || x > w + 20 || y > h + 20) continue;
    const r = (1 + data.w[i] / 32) * z;
    g.fillStyle = palette[data.c[i]];
    g.beginPath();
    g.arc(x, y, r, 0, 7);
    g.fill();
    seen.push({ i, x, y, r, rank: (own.has(i) ? 1000 : 0) + data.w[i] });
  }
  g.globalAlpha = 1;
  g.strokeStyle = ink;
  g.lineWidth = 2;
  for (const p of seen) {
    if (!own.has(p.i)) continue;
    g.beginPath();
    g.arc(p.x, p.y, p.r + 4, 0, 7);
    g.stroke();
  }
  g.textAlign = "center";
  g.lineJoin = "round";
  g.lineWidth = 4;
  g.strokeStyle = halo;
  g.fillStyle = ink;
  const boxes = [];
  for (const p of seen.sort((a, b) => b.rank - a.rank)) {
    if (boxes.length >= LABELS) break;
    const s = own.has(p.i) ? 14 : 12.5;
    g.font = `700 ${s}px ${font}`;
    const text = cap(data.names[p.i]);
    const bw = g.measureText(text).width + 10;
    const box = { x: p.x - bw / 2, y: p.y + p.r + 4, w: bw, h: s + 6 };
    if (box.x < 4 || box.x + bw > w - 4 || box.y + s > h - 4) continue;
    if (box.y > h - PILL.h && box.x < PILL.w) continue;
    if (boxes.some((q) => box.x < q.x + q.w && q.x < box.x + box.w && box.y < q.y + q.h && q.y < box.y + box.h)) continue;
    boxes.push(box);
    g.strokeText(text, p.x, p.y + p.r + s + 3);
    g.fillText(text, p.x, p.y + p.r + s + 3);
  }
}
