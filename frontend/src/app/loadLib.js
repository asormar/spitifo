/* ---------------------------------------------------------------------------
   CARGA DE LA BIBLIOTECA

   Pide /api/library y se la entrega a App. Tres reglas:

   1. Si el ETag es el de la lista que ya esta a la vista, no se parsea, no se
      expande y no se aplica: `files` conserva su identidad y con ella los
      indices de Escuchar (P-large-library-scale-6).
   2. Una respuesta pendiente (el servidor sigue escaneando) se reintenta con
      espera creciente y, tras RETRY_LIMIT intentos, acaba en error visible. Un
      corte de red gasta un intento; un error del servidor corta la cadena. Las
      cargas ajenas no reinician la cuenta.
   3. Solo la respuesta de la ultima carga toca algo. Otra mas nueva o un
      cambio de storage (`reset`) dejan viejas a las anteriores.
   4. El primer escaneo de una carpeta nueva llega por partes (T85): filas
      con lo que dicen los nombres y `leidas/total` en la cabecera de
      progreso. Mientras las leidas suban se pide de nuevo cada ~1,2 s (sin
      gastar reintentos ni alargar la espera) y las filas parciales no van al
      espejo. El servidor las manda en el orden final de la biblioteca: las
      filas se completan sin cambiar de sitio.

   Sin React ni window: se prueba en Node.
   ------------------------------------------------------------------------- */
import { COMPACT_FIELDS, compactLibraryRows, expandCompactLibrary } from "./libraryCompact.js";

const RETRY_MS = 1200;
const RETRY_MAX_MS = 15000;
export const RETRY_LIMIT = 20;

export function createLibraryLoader({
  url,
  deletes,
  current, // la lista a la vista
  apply, // la reemplaza; tiene que verse en `current()` en el acto
  cache, // (fields, rows) para el espejo local
  after, // lo que se recarga junto a la biblioteca
  status, // (error, codigo, pendiente, atascado, progreso { read, total } | null)
}) {
  let timer = null;
  /* Reintentos ya lanzados de la cadena, y la hora del programado (0: ninguno).
     Una carga ajena lo vuelve a poner a su hora, sin gastar intento. */
  let tries = 0;
  let due = 0;
  /* Sube con cada carga y con `reset`. */
  let turn = 0;
  /* La ultima respuesta aplicada: su ETag y sus filas sin filtrar. */
  let last = null;
  /* Se agoto o se corto el reintento: sigue en error hasta que algo responda. */
  let stalled = false;
  /* Primer escaneo: cuantas filas tenian ya sus etiquetas en la ultima
     respuesta. */
  let seen = -1;

  /* Acaba la cadena; `stuck`: sin biblioteca al dia. */
  const settle = (stuck) => {
    tries = due = 0;
    stalled = stuck;
  };
  const schedule = () => {
    due ||= Date.now() + Math.min(RETRY_MS * 2 ** tries, RETRY_MAX_MS);
    timer = setTimeout(() => {
      due = 0;
      tries += 1;
      run(undefined, true);
    }, due - Date.now());
  };

  const run = async (opts, retry, switched) => {
    /* El borrado confirmado suelta sus claves antes de recargar: lo que no se
       pudo borrar tiene que volver a verse. `opts` puede ser un evento. */
    if (Array.isArray(opts?.release)) deletes.release(opts.release);
    /* Esta carga sustituye al reintento que estuviera programado. */
    clearTimeout(timer);
    const mine = ++turn;
    const fail = (code, network) => {
      if (mine !== turn) return;
      const chained = tries > 0 || due > 0;
      if (network && chained && tries < RETRY_LIMIT) {
        schedule();
        status(false, null, true, false);
        return;
      }
      settle(stalled || chained);
      status(true, code, false, stalled);
    };
    try {
      /* `shape=compact` en la url pide columnas (libraryCompact.js). El
         reintento no revalida: un 304 sin la cabecera de pendiente deja la
         antigua en la cache del navegador. */
      const r = await fetch(url, retry ? { cache: "reload" } : undefined);
      if (!r.ok) {
        /* El 503 del token de la nube se distingue del resto: ahi hay que
           reconectar, no reintentar (ADR 0002, seccion 8). */
        const d = await r.json().catch(() => ({}));
        /* `account_changed`: la peticion cogio el adapter de la cuenta que se
           dejaba; repetida, ya va con la nueva. Una sola vez. */
        if (d.code === "account_changed" && !switched && mine === turn) return run(undefined, true, true);
        fail(d.code || null);
        return;
      }
      const etag = r.headers.get("etag");
      const [read, total] = (r.headers.get("x-spitifo-library-progress") || "").split("/").map(Number);
      const progress = total ? { read, total } : null;
      let files;
      /* Solo vale si a la vista siguen esas mismas filas: un borrado o un
         deshacer obligan a aplicar de nuevo, y una lista en null (cambio de
         storage) tambien. */
      if (etag && etag === last?.etag && current() === last.files && !deletes.size) {
        files = last.files;
        /* Se consume sin parsear, para no dejar la cache HTTP a medias. */
        await r.arrayBuffer().catch(() => {});
      } else {
        const d = await r.json();
        const fields = Array.isArray(d.fields) && d.fields.length ? d.fields : COMPACT_FIELDS;
        const rows = Array.isArray(d.rows) && d.rows;
        files = rows ? expandCompactLibrary(fields, rows) : d.files || [];
        if (mine === turn) {
          apply(deletes.filter(files));
          last = { etag, files };
          /* El espejo se guarda compacto aunque el backend mande `files`. */
          if (!progress) cache(fields, rows || compactLibraryRows(files, fields));
        }
      }
      /* Una respuesta vieja no toca nada, pero el borrado que la pidio si
         mira sus filas. */
      if (mine !== turn) return files;
      after();
      const pending = r.headers.get("x-spitifo-library-pending") === "1";
      /* Mientras las leidas suben no se gastan reintentos ni crece la espera. */
      if (progress && read > seen) tries = 0;
      seen = progress ? read : -1;
      if (pending && tries < RETRY_LIMIT) {
        stalled = false;
        schedule();
      } else settle(pending);
      status(stalled, null, pending && !stalled, stalled, progress);
      /* El borrado mira esta lista, sin filtrar, para saber que se fue. */
      return files;
    } catch {
      /* La lista a la vista no se toca: "no se pudo consultar" no es
         "biblioteca vacia". */
      fail(null, true);
    }
  };

  return {
    load: (opts) => run(opts),
    /* Otro storage, o App se desmonta: nada de lo pedido antes vale ya. */
    reset: () => {
      turn += 1;
      seen = -1;
      clearTimeout(timer);
      settle(false);
    },
  };
}
