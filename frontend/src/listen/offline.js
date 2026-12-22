/* ---------------------------------------------------------------------------
   ESCUCHAR SIN CONEXION

   Funciones puras: ni React ni window. Con red todo sigue igual; sin red una
   cancion guardada sin archivo no puede sonar.
   ------------------------------------------------------------------------- */

import { OFFLINE_HEAD } from "../download/searchNotices.js";

export const OFFLINE_EMPTY =
  "Sin conexión no hay nada descargado para escuchar aquí.";

export const offlineNotice = (entry) =>
  `${OFFLINE_HEAD} «${entry.title}» no está descargada.`;

export const offlineLabel = (entry) =>
  `«${entry.title}» no está descargada: sin conexión no se puede escuchar`;

/* Una canción importada (T115) para la que no se encontró nada que suene:
   «imp.src» es "none" y no tiene fuente. Se ve en gris con «Buscar a mano». */
export const isMissing = (entry) => {
  const imp = entry?.song?.imp;
  return Boolean(imp) && imp.src === "none" && !imp.stream;
};

export const missingNotice = (entry) =>
  `No encontramos «${entry.title}» para escucharla. Búscala a mano.`;

/* Estado de una fila: se atenua y avisa, pero sigue siendo pulsable para
   poder explicar por que no suena. */
export const rowState = (entry, online) => {
  if (isMissing(entry)) {
    return { blocked: true, missing: true, label: `«${entry.title}» no encontrada`, notice: missingNotice(entry) };
  }
  const blocked = !online && Boolean(entry) && entry.downloaded === false;
  return {
    blocked,
    label: blocked ? offlineLabel(entry) : "",
    notice: blocked ? offlineNotice(entry) : "",
  };
};

/* Entradas que pueden entrar en una cola. Un archivo siempre puede; una
   guardada sin archivo solo con red. */
export const playableEntries = (entries, online) =>
  (entries || []).filter((e) => e && !isMissing(e) && (online || e.downloaded !== false));

/* Diferencia entre "no habia nada" y "habia, pero no se podia escuchar". */
export const allBlocked = (entries, online) =>
  !online && Boolean(entries?.length) &&
  entries.every((e) => e && e.downloaded === false);
