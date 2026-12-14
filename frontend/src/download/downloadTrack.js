import { rowKey } from "../shared/api.js";
import { dismissJob, setJobFor } from "./jobsStore.js";
import { queueStore } from "./queueStore.js";
import { resolveResult } from "./resolveResult.js";

/* ---------------------------------------------------------------------------
   DESCARGA DE UNA PISTA

   Todas las fuentes, tambien las directas (archive, jamendo, ...), entran en la
   cola del servidor con una sola peticion: la promesa se resuelve cuando el
   espejo de /api/downloads ve el item terminado (o fallado, o cancelado). Un
   corte de red ya no la marca como fallida: el sondeo del store reintenta y el
   anillo sigue su estado. Un fallo antes de que la cola se haga cargo (resolver
   o encolar) deja el job de la fila en error; despues lo publica el espejo.
   ------------------------------------------------------------------------- */

const asSpec = (track, { query, fmt, media, mode, height }) => ({
  source: track.source,
  track,
  fmt,
  ...(mode === "ytdlp" ? { media } : {}),
  ...(mode === "ytdlp" && media !== "audio" && Number.isInteger(height) ? { height } : {}),
  query,
});

export async function downloadTrack(
  t,
  { query = "", fmt = "m4a", media = "audio", mode = "matched", height } = {}
) {
  const key = rowKey(t);
  /* Un reintento retira el fallo anterior: la fila vuelve a estar en curso. */
  dismissJob(key);
  try {
    let track = { ...t };
    delete track.downloadable;
    /* En modo "matched" el video de YouTube ya viene en webpage_url: no hay
       nada que resolver, la descarga va directo a yt-dlp. El pedido es el mismo
       que usa el corazon de Buscar para guardar una cancion sin resolver. */
    /* Lo de Internet Archive lo resuelve la cola: se ve y se cancela desde el
       primer toque. */
    if (track.source !== "archive") track = await resolveResult(track, query);

    const queued = await queueStore.enqueue({
      items: [asSpec(track, { query, fmt, media, mode, height })],
    });
    const item = queued?.[0];
    if (!item?.id) throw new Error("falló la descarga");
    /* El store ya publico el veredicto al pasar a done; devuelve el mismo
       objeto de siempre para que la fila siga con su aviso. Sin await a
       proposito: desde aqui el fallo lo publica el espejo, no el catch. Las
       pistas de un concierto traen su veredicto en la raiz (/api/setlist). */
    return queueStore.waitForItem(item.id).then((r) => ({
      ...r, match: r.match || t.match, real_title: r.real_title || t.real_title,
    }));
  } catch (e) {
    setJobFor(key, {
      status: "error",
      title: t.title,
      error: e.message,
      /* fetch() tira TypeError cuando no hay red o el servidor no responde. */
      error_code: e instanceof TypeError ? "transient" : null,
    });
    throw e;
  }
}
