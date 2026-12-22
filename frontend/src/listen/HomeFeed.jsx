import { memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import { engine } from "../player/engine.js";
import { useEngine, useEngineTime } from "../player/useEngine.js";
import { usePc } from "../shared/viewport.js";
import { Icon } from "./icons.jsx";
import { useHistory } from "./history.js";
import {
  AlbumCard,
  ArtistCard,
  Card,
  Cover,
  ListCard,
  NewListCard,
  NowBadge,
  PlayOverlay,
  Prog,
  SectionHead,
  Shelf,
  coverOf,
} from "./cards.jsx";
import Mezcla from "./Mezcla.jsx";
import MadeSlot from "../made/MadeSlot.jsx";
import { Thead } from "./rows.jsx";
import {
  TOP_ALL,
  continueItems,
  entryTone,
  finishedItems,
  plural,
  progressLabel,
  recentAlbums,
  recentEntries,
  topArtists,
  topItems,
} from "./home.js";
import "../shared/chips.css";
import "./home.css";

/* ---------------------------------------------------------------------------
   INICIO DE ESCUCHAR (consulta vacia)

   La Mezcla, Seguir escuchando, Añadido hace poco, Lo que más escuchas, Tus
   listas, Álbumes, Artistas y la puerta a Explorar la biblioteca, en este orden
   y en un solo HTML. Telefono y escritorio comparten secciones; cuantas
   tarjetas y que variante (carrusel o rejilla, filas o tabla) lo decide
   `usePc()` aqui y no el CSS, asi no se montan las que no se ven.
   ------------------------------------------------------------------------- */

/* Las columnas que la rejilla de PC mete en `width`: tarjetas de 176 px como
   minimo con 20 de hueco (.listen .grid, listen.css). */
export const rowCap = (width) => Math.max(1, Math.floor((width + 20) / 196));

/* El cupo sigue al ancho del feed. Oculto (ancho 0) conserva el ultimo; el
   primer aviso del observador llega antes de pintar. */
function useRowCap(pc) {
  const ref = useRef(null);
  const [n, setN] = useState(5);
  useLayoutEffect(() => {
    if (!pc) return;
    const ro = new ResizeObserver(([{ contentRect: r }]) => r.width && setN(rowCap(r.width)));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, [pc]);
  return [ref, n];
}

/* Preguntas al motor como booleanos: con el motor emitiendo cuatro veces por
   segundo, una tarjeta solo se repinta si cambia lo suyo. */
function useNow(key) {
  const current = useEngine((s) => s.track?.key === key);
  const playing = useEngine((s) => s.track?.key === key && s.playing);
  return [current, playing];
}

/* --- Seguir escuchando ------------------------------------------------------- */

function ContinueCard({ item, items, ctx, active, pc }) {
  const { entry } = item;
  const [current, playing] = useNow(entry.key);
  /* El progreso en vivo solo lo sigue la tarjeta que suena y solo con el
     inicio a la vista; las demas, el guardado. */
  const time = useEngineTime((s) => (active && s.track?.key === entry.key ? s.time : -1));
  const live = useEngine((s) => (active && s.track?.key === entry.key ? s.duration : 0));
  const dur = time >= 0 && live ? live : item.dur;
  const pos = time >= 0 ? time : item.pos;
  const left = Math.max(0, dur - pos);

  return (
    <Card
      current={current}
      label={`${playing ? "Pausar" : "Seguir con"} ${entry.title}, ${entry.artist}`}
      onClick={() => (current ? engine.toggle() : ctx.resume(item, items, "library:Seguir escuchando"))}
      cover={
        <Cover tone={entryTone(entry)} label={entry.title} src={coverOf([entry])}>
          <Prog p={dur > 0 ? Math.min(1, pos / dur) : 0} />
          {pc && <PlayOverlay />}
        </Cover>
      }
      title={entry.title}
      sub={<span className="num">{progressLabel({ finished: item.finished, left }, current)}</span>}
    />
  );
}

/* --- Añadido hace poco -------------------------------------------------------- */

function AddedCard({ entry, list, ctx, pc }) {
  const [current, playing] = useNow(entry.key);
  return (
    <Card
      current={current}
      label={`${playing ? "Pausar" : "Reproducir"} ${entry.title}, ${entry.artist}`}
      onClick={(e) => (current ? engine.toggle() : ctx.play(entry, e.currentTarget, list, "library:Añadido hace poco"))}
      cover={
        <Cover tone={entryTone(entry)} label={entry.title} src={coverOf([entry])}>
          {current && <NowBadge on={playing} />}
          {pc && <PlayOverlay />}
        </Cover>
      }
      title={entry.title}
      sub={entry.artist}
    />
  );
}

/* --- Lo que más escuchas (tarjetas en el telefono) --------------------------- */

function TopCard({ entry, plays, list, ctx, pc }) {
  const [current, playing] = useNow(entry.key);
  return (
    <Card
      current={current}
      label={`${playing ? "Pausar" : "Reproducir"} ${entry.title}, ${entry.artist}`}
      onClick={(e) => (current ? engine.toggle() : ctx.play(entry, e.currentTarget, list, "library:Lo que más escuchas"))}
      cover={
        <Cover tone={entryTone(entry)} label={entry.title} src={coverOf([entry])}>
          {current && <NowBadge on={playing} />}
          {pc && <PlayOverlay />}
        </Cover>
      }
      title={entry.title}
      sub={`${entry.artist} · ${plural(plays, "reproducción", "reproducciones")}`}
    />
  );
}

/* --- Ya escuchadas ---------------------------------------------------------- */

function FinishedCard({ item, ctx, pc }) {
  const { entry } = item;
  const [current, playing] = useNow(entry.key);
  return (
    <Card
      current={current}
      label={`${playing ? "Pausar" : "Volver a escuchar"} ${entry.title}, ${entry.artist}`}
      onClick={(e) =>
        current ? engine.toggle() : ctx.play(entry, e.currentTarget, [entry], "library:Ya escuchadas")
      }
      cover={
        <Cover tone={entryTone(entry)} label={entry.title} src={coverOf([entry])}>
          {current && <NowBadge on={playing} />}
          {pc && <PlayOverlay />}
        </Cover>
      }
      title={entry.title}
      sub={entry.artist}
    />
  );
}

/* Memo: un menu abierto cambia la pila de navegacion y repinta la pantalla; el
   feed no cambia con ello. */
export default memo(function HomeFeed({ index, byKey, lists, listsReady, ctx, active }) {
  const pc = usePc();
  const hist = useHistory();
  const entries = index.entries;
  const [feed, cols] = useRowCap(pc);
  /* Cupo de cada estante: en el telefono ocho, para que haya "Ver todo" de
     verdad (Decision 2); en PC una fila completa y la tabla en cinco. */
  const n = pc ? cols : 8;
  const topCap = pc ? 5 : 8;

  const cont = useMemo(() => continueItems(hist, byKey, n), [hist, byKey, n]);
  const done = useMemo(() => finishedItems(hist, byKey, n), [hist, byKey, n]);
  const top = useMemo(() => topItems(hist, byKey, TOP_ALL), [hist, byKey]);
  const added = useMemo(() => recentEntries(entries, n), [entries, n]);
  const artists = useMemo(() => topArtists(index.artists, n), [index, n]);
  const albums = useMemo(() => recentAlbums(index.albums, n), [index, n]);

  const topEntries = useMemo(() => top.map((i) => i.entry), [top]);
  /* Las filas que ensena la tabla: el rango de Mayus+clic no sale de ellas. */
  const topShown = useMemo(() => topEntries.slice(0, topCap), [topEntries, topCap]);

  const open = (what) => () => ctx.open({ type: "all", what });

  return (
    <div className="hfeed" ref={feed}>
      <Mezcla entries={entries} byKey={byKey} ctx={ctx} top={top} recent={added} />

      <MadeSlot tab="home" />

      {cont.length > 0 && (
        <section className="sec sec--cont" aria-labelledby="h-cont">
          <SectionHead id="h-cont" title="Seguir escuchando" onAll={open("continue")} />
          <Shelf grid={pc}>
            {cont.map((item) => (
              <ContinueCard key={item.entry.key} item={item} items={cont} ctx={ctx} active={active} pc={pc} />
            ))}
          </Shelf>
        </section>
      )}

      {done.length > 0 && (
        <section className="sec sec--done" aria-labelledby="h-done">
          <SectionHead id="h-done" title="Ya escuchadas" />
          <Shelf grid={pc}>
            {done.map((item) => (
              <FinishedCard key={item.entry.key} item={item} ctx={ctx} pc={pc} />
            ))}
          </Shelf>
        </section>
      )}

      {/* El gusto real va antes que la fecha de guardado (Hallazgo 5). */}
      {top.length > 0 && (
        <section className="sec" aria-labelledby="h-top">
          <SectionHead id="h-top" title="Lo que más escuchas" onAll={open("top")} />
          {pc ? (
            <>
              <Thead />
              {top.slice(0, topCap).map(({ entry, plays }, i) =>
                ctx.song(entry, topEntries, {
                  rank: i + 1,
                  visible: topShown,
                  table: true,
                  from: "library:Lo que más escuchas",
                  sub: `${entry.artist} · ${plural(plays, "reproducción", "reproducciones")}`,
                })
              )}
            </>
          ) : (
            <Shelf>
              {top.slice(0, topCap).map(({ entry, plays }) => (
                <TopCard
                  key={entry.key}
                  entry={entry}
                  plays={plays}
                  list={topEntries}
                  ctx={ctx}
                  pc={false}
                />
              ))}
            </Shelf>
          )}
        </section>
      )}

      {added.length > 0 && (
        <section className="sec" aria-labelledby="h-rec">
          <SectionHead id="h-rec" title="Añadido hace poco" onAll={open("recent")} />
          <Shelf grid={pc}>
            {added.map((entry) => (
              <AddedCard key={entry.key} entry={entry} list={added} ctx={ctx} pc={pc} />
            ))}
          </Shelf>
        </section>
      )}

      {listsReady && (
        <section className="sec" aria-labelledby="h-lis">
          <SectionHead id="h-lis" title="Tus listas" onAll={lists.length ? open("lists") : undefined} />
          <Shelf grid={pc}>
            {lists.length ? (
              lists.slice(0, n).map((p) => <ListCard key={p.id} list={p} byKey={byKey} ctx={ctx} />)
            ) : (
              <NewListCard ctx={ctx} />
            )}
          </Shelf>
        </section>
      )}

      {albums.length > 0 && (
        <section className="sec" aria-labelledby="h-alb">
          <SectionHead id="h-alb" title="Álbumes" onAll={open("albums")} />
          <Shelf grid={pc}>
            {albums.map((g) => (
              <AlbumCard key={g.id} g={g} ctx={ctx} />
            ))}
          </Shelf>
        </section>
      )}

      {artists.length > 0 && (
        <section className="sec" aria-labelledby="h-art">
          <SectionHead id="h-art" title="Artistas" onAll={open("artists")} />
          <Shelf grid={pc} wide>
            {artists.map((g) => (
              <ArtistCard key={g.id} g={g} ctx={ctx} />
            ))}
          </Shelf>
        </section>
      )}

      <button type="button" className="xcard" onClick={() => ctx.open({ type: "library", sort: "recent" })}>
        <span className="xcard__ico">
          <Icon name="MusicNotes" size="lg" />
        </span>
        <span className="xcard__txt">
          <span className="xcard__t">Explorar la biblioteca</span>
          <span className="xcard__s">{plural(entries.length, "tema", "temas")} · A–Z, recientes, artista</span>
        </span>
        <Icon name="CaretRight" size="md" />
      </button>
    </div>
  );
});
