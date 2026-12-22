/* ---------------------------------------------------------------------------
   LO ÚLTIMO QUE SONÓ, PARA LOS WIDGETS DE ANDROID

   Con nada sonando, el botón del widget vuelve a poner la última canción. Las
   guarda Kotlin en el almacenamiento privado de la app (RecentSongs.kt), con la
   pista tal como la usa el motor; aquí se vuelve a poner y se olvidan las que
   ya no están en la biblioteca (borradas, u otra cuenta).
   ------------------------------------------------------------------------- */

const native = () => (typeof window === "undefined" ? null : window.SpitifoAndroid);

/* De la más nueva a la más vieja. Un shell anterior no tiene el método. */
export function recentTracks(bridge = native()) {
  try {
    const list = JSON.parse(bridge.recentTracks());
    return Array.isArray(list) ? list.filter((t) => t?.key && t.src) : [];
  } catch {
    return [];
  }
}

/* Con una sesión a medias, seguirla es volver a poner la última. */
export function replayLast(engine, bridge = native()) {
  if (engine.getState().track) {
    engine.resume();
    return true;
  }
  const [last] = recentTracks(bridge);
  if (!last) return false;
  engine.play(last);
  return true;
}

/* Solo los archivos dependen de la biblioteca: un stream o un avance suena
   igual sin ella. `files` es la lista completa que acaba de dar el servidor. */
export function forgetMissing(files, bridge = native()) {
  const tracks = recentTracks(bridge).filter((t) => t.kind === "library");
  if (!tracks.length) return;
  const have = new Set(files.map((f) => f.key));
  const gone = tracks.map((t) => t.key).filter((key) => !have.has(key));
  if (gone.length) bridge.forgetTracks(JSON.stringify(gone));
}
