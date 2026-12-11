import { coverTone } from "../shared/cover.js";
import { VerdictPill } from "../shared/Verdict.jsx";
import { thumbUrl } from "./artwork.js";
import { loadArtistChunk } from "./artistChunk.js";
import { bestResultSong } from "./bestResultSong.js";
import { useResultPlayback } from "./resultPlayback.js";
import { useVerdict, verdictKey, verdictOf } from "./verdict.js";
import BestCard from "./BestCard.jsx";
import "./bestResult.css";

/* ---------------------------------------------------------------------------
   MEJOR RESULTADO (Buscar)

   Tarjeta encima del estante de albumes. Antes solo existia si el texto nombraba
   entero a un artista y siempre dibujaba una portada redonda; ahora la elige
   bestPick.js entre cancion, album y artista, y dibuja el tipo que gano con su
   etiqueta. El boton rosa reproduce la primera cancion que se pueda tocar, por
   el mismo camino que una fila. Tocar la tarjeta abre la ficha del tipo.
   ------------------------------------------------------------------------- */

const KIND_LABEL = { song: "Canción", album: "Álbum", artist: "Artista" };

export function playableSong(best, results = []) {
  if (!best) return null;
  if (best.kind === "song") return best.item;
  if (best.kind === "artist") return bestResultSong(results, best.item);
  return results.find((t) => t?.album && best.item?.title && t.album === best.item.title) || null;
}

/* Envuelve el hook aparte: asi solo se monta cuando hay cancion, sin condicionar
   hooks dentro de la tarjeta. */
function WithPlay({ song, query, queue, source, afterQueue, ...card }) {
  const { play, intent, isCurrent, playing } = useResultPlayback({ t: song, query, queue, source, afterQueue });
  const on = isCurrent && playing;
  const title = song.title || "esta canción";
  const artist = song.artist || "artista desconocido";
  return (
    <BestCard
      {...card}
      play={{ on, label: `${on ? "Pausar" : "Reproducir"} ${title}, de ${artist}`, onClick: play, intent }}
    />
  );
}

/* «Coincide» solo cuando alguien comprobo el audio: el mismo veredicto que
   pinta la fila de esa cancion para esta consulta. */
function SongVerdict({ t, query }) {
  const v = verdictOf(t, useVerdict(verdictKey(t, query)));
  return v === "match" ? <VerdictPill v={v} /> : null;
}

/* El hueco de la tarjeta mientras llega el catalogo: las mismas cajas (y alto),
   quietas y sin texto. Los estilos .shk viven con el estante de albumes. */
export function BestResultSkeleton() {
  return (
    <div className="bestsec shk" aria-hidden="true">
      <span className="sh2">Mejor resultado</span>
      <div className="bestc">
        <span className="bestc__main">
          <span className="cv bestc__cv" />
          <span className="bestc__txt">
            <span className="bestc__t">&nbsp;</span>
            <span className="bestc__m">&nbsp;</span>
          </span>
        </span>
      </div>
    </div>
  );
}

export default function BestResult({ best, results = [], query = "", onOpen, afterQueue = null }) {
  if (!best) return null;
  const song = playableSong(best, results);
  const source = query ? `search:${query}` : null;
  const round = best.kind === "artist";
  const card = {
    kind: KIND_LABEL[best.kind] || "Resultado",
    title: best.title,
    sub: (
      <>
        {best.sub}
        {best.kind === "song" && <SongVerdict t={best.item} query={query} />}
      </>
    ),
    cover: {
      tone: coverTone(best.title, best.sub),
      label: best.title,
      src: best.artwork_url ? thumbUrl(best.artwork_url) : undefined,
      round,
    },
    open: {
      label: `Abrir ${KIND_LABEL[best.kind] || "resultado"} ${best.title}`,
      onPointerEnter: round ? loadArtistChunk : undefined,
      onFocus: round ? loadArtistChunk : undefined,
      onClick: (e) => onOpen(best, e.currentTarget),
    },
  };
  return song ? (
    <WithPlay {...card} song={song} query={query} queue={results} source={source}
      afterQueue={best.kind === "song" ? afterQueue : null} />
  ) : (
    <BestCard {...card} />
  );
}
