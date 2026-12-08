/* El chunk de las filas de Escuchar (rows.jsx: SongRow, QueueRow, Thead...).
   ListenProvider las pinta en todas las pantallas, pero ninguna pinta en el
   primer cuadro del shell: el chunk se adelanta al arrancar en las pestanas
   que muestran filas y con la app ociosa en el resto (App.jsx), igual que el
   de la ficha del album (download/albumChunk.js). */
export const loadRowsChunk = () => import("./rows.jsx");
