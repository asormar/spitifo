import { useMemo, useState } from "react";
import { useSelectionScope } from "../app/selection.js";
import { usePc } from "../shared/viewport.js";
import { keyUrl } from "../shared/api.js";
import { useListen } from "./ListenProvider.jsx";
import { AlbumCard, Mosaic, Shelf } from "./cards.jsx";
import { mosaicTones, songs, sortEntries } from "./home.js";
import { artistSource, groupAlbums } from "./library.js";
import { mosaicSources } from "./libraryView.js";

/* ---------------------------------------------------------------------------
   «EN TU BIBLIOTECA» DENTRO DE LA PAGINA DEL ARTISTA

   La pagina del artista es una sola: la del catalogo. Lo que ya tienes de el
   va aqui dentro, con lo que hacia su antigua ficha de la biblioteca: la
   pildora reproduce tus canciones (no el top de iTunes), tus albumes abren su
   ficha y cada fila lleva su menu de siempre (cola, listas, quitar...). Las
   canciones se recortan a unas pocas para que la discografia no quede lejos;
   «Ver más» suma tandas (sin lista virtual: las filas crecen poco a poco).
   ------------------------------------------------------------------------- */

const FIRST = 5;
const STEP = 20;

export default function ArtistMine({ mine, active }) {
  const { ctx, model } = useListen();
  const pc = usePc();
  const [count, setCount] = useState(FIRST);
  const rows = useMemo(() => sortEntries(mine.entries, "az"), [mine.entries]);
  const albums = useMemo(() => groupAlbums(mine.entries), [mine.entries]);
  const keys = useMemo(() => rows.map((e) => e.key), [rows]);
  const from = artistSource(mine.name);
  const shown = rows.slice(0, count);
  const more = rows.length > shown.length;
  useSelectionScope(active, shown);

  return (
    <section className="aps" aria-labelledby="aph-mine">
      <h2 className="sh2" id="aph-mine">En tu biblioteca</h2>
      <button
        type="button"
        className="apown"
        aria-label={`Reproducir tus canciones de ${mine.name}`}
        onClick={() => ctx.playGroup(rows, false, from)}
      >
        <Mosaic tones={mosaicTones(keys, model.byKey)} srcs={mosaicSources(keys, model.byKey, null, keyUrl)} />
        <span>Tus canciones de {mine.name}</span>
        <span className="apown__n">({rows.length})</span>
      </button>
      {albums.length > 0 && (
        <Shelf grid={pc}>
          {albums.map((g) => (
            <AlbumCard key={g.id} g={g} ctx={ctx} sub={songs(g.entries.length)} />
          ))}
        </Shelf>
      )}
      {rows.length > 0 && (
        <div className="lpanel">
          {shown.map((e) => ctx.song(e, rows, { from, visible: shown, sub: e.album || "" }))}
        </div>
      )}
      {more && (
        <button type="button" className="lbtn apmine__all" onClick={() => setCount(count + STEP)}>
          Ver más
        </button>
      )}
    </section>
  );
}
