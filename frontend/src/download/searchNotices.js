/* ---------------------------------------------------------------------------
   AVISOS DE BUSCAR (puro, sin React ni DOM)

   El texto que llegaba del fetch se mostraba en ingles crudo y sin salida. Aqui
   se convierte a espanol y se dan los textos de los estados que antes callaban.
   Sin imports: shared/api.js y listen/offline.js lo importan sin ciclos.
   ------------------------------------------------------------------------- */

export const SEARCH_FAIL = "No se pudo buscar. Comprueba la conexión e inténtalo de nuevo.";
export const SHELF_FAIL = "No pudimos cargar artistas y álbumes; las canciones sí están.";

/* Red y YouTube: los mismos textos en toda la app. */
export const OFFLINE_HEAD = "Sin conexión.";
export const OFFLINE = `${OFFLINE_HEAD} Puedes escuchar lo descargado.`;
export const DOWN = "spitifo no responde. Vuelve a intentarlo.";
export const YT_OFF = "YouTube no está disponible aquí.";
export const YT_OFF_SHEET = "Para descargar hace falta YouTube, y no está disponible aquí.";

export const shelfErrorText = () => SHELF_FAIL;
export const typoHead = (query) => `No encontré nada para «${query}»`;
export const typoBody = () => "Prueba con menos palabras o con el nombre del artista solo.";
