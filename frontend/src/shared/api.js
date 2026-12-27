import { isOnline } from "./online.js";
import { DOWN, OFFLINE } from "../download/searchNotices.js";

export const API = "/api";
/* Cabecera de las peticiones con cuerpo JSON: un solo objeto para todos los
   que escriben; fetch no lo muta al leerlo. */
export const JSON_HEADERS = { "Content-Type": "application/json" };
/* Las opciones de fetch para mandar `body` como JSON. */
export const jsonBody = (body, method = "POST") => ({ method, headers: JSON_HEADERS, body: JSON.stringify(body) });
/* El cuerpo de una respuesta; {} si no trae JSON. */
export const jsonOf = (r) => r.json().catch(() => ({}));
/* El `detail` de FastAPI no siempre es un string: en un 422 es un array de
   {loc, msg, type}. Con `new Error(detail)` eso se convierte en
   "[object Object]" y el usuario lee eso en el aviso. Aplanar a los `msg`.
   Un string se devuelve tal cual; si no hay nada util, el fallback. */
export function errMsg(d, fallback) {
  const detail = d?.detail;
  if (typeof detail === "string" && detail) return detail;
  if (Array.isArray(detail)) {
    const parts = detail
      .map((e) => (typeof e === "string" ? e : e?.msg))
      .filter(Boolean);
    if (parts.length) return parts.join("; ");
  }
  return fallback;
}
/* fetch() tira TypeError con "Failed to fetch" (en ingles) cuando el server esta
   caido o se corta la red. Sin esto el usuario lee eso crudo en el aviso.
   Sin conexion y spitifo sin respuesta son casos distintos (se elige con la
   misma senal que useOnline()): con red, el backend embebido no contesto;
   sin red, no hay nada que contactar. */
export function fetchErr(e, fallback) {
  const m = typeof e?.message === "string" ? e.message : "";
  if (/failed to fetch|networkerror|load failed/i.test(m)) {
    return isOnline() ? DOWN : OFFLINE;
  }
  return fallback;
}
/* Una URL que viene del servidor no se pone en `href` sin revisarle el
   esquema.

   Motivo concreto: `item_url` y `webpage_url` vienen de APIs externas
   (archive.org, iTunes, YouTube) y llegan tal cual al DOM. Con
   `javascript:...` en un href, un click ejecuta codigo en el ORIGEN de esta
   pagina, no en el sitio de la URL. No se demostro que hoy exista una URL
   asi —las fuentes actuales no la producen y el HeadlessChrome la bloquea—,
   pero el dato es externo y no verificado: la defensa va aca y no depende de
   que la fuente de hoy sea benigna.

   Solo pasan http/https. Una src relativa tambien, porque la genera la propia
   app. Cualquier otra cosa (javascript:, data:, vbscript:, blob:) devuelve
   null y el link no se renderiza. */
export function safeUrl(u) {
  if (typeof u !== "string") return null;
  const s = u.trim();
  if (!s) return null;
  /* Relativa de un solo slash: la genera la app (ej. /api/audio?key=...).
     Un `//host` NO: es protocol-relativa, y `new URL` la resolveria contra
     el origin dandonos un http:// VALIDO que nunca fue una URL absoluta del
     servidor. Por eso se rechazan las dos barras. */
  if (s.startsWith("/")) return s.startsWith("//") ? null : s;
  /* Sin esquema explicito NO se toca. `new URL("basura", origin)` no lanza:
     la resuelve como ruta relativa y devuelve un http:// propio, o sea,
     ACEPTARIA cualquier cadena sin esquema como si fuera nuestra. Solo pasan
     las que traen http:// o https:// de verdad. */
  if (!/^https?:\/\//i.test(s)) return null;
  try {
    const parsed = new URL(s);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? parsed.href
      : null;
  } catch {
    return null;
  }
}
/* La clave que identifica una fila para el estado de "descargando". Antes se
   usaba `t.source + t.source_id` en Track pero SOLO `s.source_id` en las
   pistas del setlist (ShowGroup), asi que el ahi nunca coincidia con lo que
   guardaba onDownload y su spinner no aparebia nunca. Una sola funcion. */
export const rowKey = (t) => (t?.source || "") + (t?.source_id || "");
/* Todos los bytes de la biblioteca (audio, video o su miniatura) se piden por
   clave al mismo endpoint, que responde con Range. Un solo armador de URL para
   que no haya dos formas de pedir el mismo archivo. */
export const keyUrl = (key) => `${API}/audio?key=${encodeURIComponent(key)}`;
/* Mientras el backend cambia de cuenta de Drive, una peticion que cogio el
   adapter de la cuenta que se deja recibe 503 `account_changed`; repetida ya va
   con la nueva. Envuelve un fetch y la repite UNA vez tras una espera corta.
   Solo para lecturas y escrituras idempotentes (un PUT entero, un borrado por
   id). Si sigue fallando, el llamador ve el 503 de siempre, con su cuerpo. */
export const retrySwitch = (f) => async (...a) => {
  const r = await f(...a);
  if (r.status !== 503) return r;
  /* Se lee una copia: otro 503 vuelve tal cual, con su cuerpo y sus cabeceras
     (sin clone, como en algunos fetch de prueba, uno con el mismo cuerpo). */
  const d = await (r.clone ? r.clone() : r).json().catch(() => ({}));
  if (d.code !== "account_changed") return r.clone ? r : { ok: false, status: 503, json: async () => d };
  await new Promise((go) => setTimeout(go, 700));
  return f(...a);
};
