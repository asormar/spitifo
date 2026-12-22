import { API } from "../shared/api.js";
import { withStreamQuality } from "../settings/playbackSettings.js";
import { streamTrack } from "../download/streamTrack.js";
import { tracksFor } from "../player/savedTrack.js";
import { ownedEntryFor } from "../listen/saveLogic.js";
import { matcher } from "./match.js";
import { madeId } from "./owned.js";

/* ---------------------------------------------------------------------------
   PISTAS DEL MOTOR PARA LAS LISTAS

   Puro salvo por la memoria de made/match.js. Cada pista lleva `mid`, el id de
   catalogo, para que la fila sepa que es la que suena sea cual sea su clave:
     - ya es tuya: la de la biblioteca (el archivo si lo hay);
     - ya se busco: la misma pista de streaming que daria Buscar;
     - aun no: /api/made/stream/{id}, SIN `sid`. El id guardable, con el que se
       apunta la escucha, llega al sonar (made/play.js);
     - solo hay avance: /api/made/preview/{id}, que redirige a un mp3 recien
       pedido (los enlaces caducan: nunca se guarda uno).
   ------------------------------------------------------------------------- */

const UNKNOWN = "Artista desconocido";

export const previewOf = (t) => ({
  key: `madepv:${madeId(t)}`,
  src: API + "/made/preview/" + encodeURIComponent(madeId(t)),
  title: t.title || "sin título",
  label: `el avance de ${t.title || "sin título"}`,
  meta: `${t.artist || UNKNOWN} · avance de 30 s`,
  duration: 30,
  artwork: t.artwork_url || null,
  artist: t.artist || null,
  kind: "preview",
  mid: madeId(t),
  made: t,
  result: t,
});

export const pendingTrack = (t) => {
  const title = t.title || "sin título";
  return {
    key: `made:${madeId(t)}`,
    src: withStreamQuality(`${API}/made/stream/${encodeURIComponent(madeId(t))}`),
    title,
    label: title,
    meta: [t.artist || UNKNOWN, t.album && t.album !== title ? t.album : null].filter(Boolean).join(" · "),
    duration: t.duration_s ?? null,
    artwork: t.artwork_url || null,
    artist: t.artist || null,
    kind: "stream",
    sid: null,
    mid: madeId(t),
    made: t,
    result: t,
  };
};

export const ownedOf = (t, lib) => ownedEntryFor(t, lib?.entries, lib?.savedById, lib?.byKey);

/* `mode`: "full" o "preview" (los avances, tambien de lo que ya es tuyo). */
export function trackOf(t, lib, mode = "full", memory = matcher) {
  if (mode === "preview") return previewOf(t);
  const own = ownedOf(t, lib);
  const mine = own && tracksFor([own], lib.byKey, lib.savedById)[0];
  if (mine) return { ...mine, mid: madeId(t) };
  const full = memory.resultFor(t);
  if (full) return { ...streamTrack(full), mid: madeId(t) };
  return memory.stateOf(t) === "none" ? previewOf(t) : pendingTrack(t);
}

/* Sin red solo suena lo descargado. */
export const canPlay = (t, lib, online) => online || Boolean(ownedOf(t, lib)?.downloaded);
