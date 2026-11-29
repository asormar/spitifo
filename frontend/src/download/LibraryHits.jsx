import { useMemo } from "react";
import { useListen } from "../listen/ListenProvider.jsx";
import useLibraryHits from "./useLibraryHits.js";

/* ---------------------------------------------------------------------------
   EN TU BIBLIOTECA

   Las canciones de la biblioteca que casan con lo que se escribe, bajo el campo
   y en vivo (desde 2 letras, sin tocar la red). Son las mismas filas de la
   biblioteca: tocar suena, el menu de los tres puntos y el selector de listas
   ya los trae el ListenProvider. Mas de SHOWN: «Ver las N canciones» abre la
   pagina de resultados. Sin canciones no se pinta nada.
   ------------------------------------------------------------------------- */

const SHOWN = 4;

export default function LibraryHits({ active }) {
  const { ctx } = useListen();
  const lib = useLibraryHits(active);
  const shown = useMemo(() => lib?.songs.slice(0, SHOWN), [lib]);
  if (!lib || !lib.songs.length) return null;

  const { songs, q } = lib;
  const from = `search:${q}`;
  return (
    <section className="lhits" aria-labelledby="lhits-h">
      <h2 className="sh2" id="lhits-h">
        En tu biblioteca
      </h2>
      <div className="lpanel">{shown.map((e) => ctx.song(e, songs, { from, visible: shown }))}</div>
      {songs.length > SHOWN && (
        <button type="button" className="lhits__all" onClick={() => ctx.open({ type: "all", what: "r-songs", q })}>
          Ver las {songs.length} canciones
        </button>
      )}
    </section>
  );
}
