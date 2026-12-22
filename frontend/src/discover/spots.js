/* Donde se quedo cada pagina de Descubrir: volver a ella (o girar el telefono)
   la encuentra igual. Abrirla desde la portada empieza de nuevo. */

/* El mapa: el genero elegido y la camara. */
export const mapSpot = { sel: -1, camera: null };
export const resetMap = () => Object.assign(mapSpot, { sel: -1, camera: null });

/* «Todos los géneros»: lo escrito y cuantos se ensenan. */
export const STEP = 60;
export const allSpot = { q: "", shown: STEP };
export const resetAll = () => Object.assign(allSpot, { q: "", shown: STEP });
