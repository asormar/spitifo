import { useEffect, useMemo, useRef, useState } from "react";
import ChromeButtons from "../app/ChromeButtons.jsx";
import { useNav } from "../app/useNav.js";
import { usePc } from "../shared/viewport.js";
import { useOnline } from "../shared/online.js";
import { percent } from "../shared/format.js";
import { coverTone } from "../shared/cover.js";
import { engine } from "../player/engine.js";
import { useEngine } from "../player/useEngine.js";
import { useListen } from "../listen/ListenProvider.jsx";
import { Cover, SectionHead } from "../listen/cards.jsx";
import { lists } from "../made/lists.js";
import { playSongs } from "../made/play.js";
import { openArtist } from "../made/artist.js";
import { Note, Skeletons } from "../made/States.jsx";
import { cap, sourceOf, thousands } from "../made/meta.js";
import { Icon } from "./icons.jsx";
import { Con, GenreCover, genreVar } from "./GenreArt.jsx";
import GenreField from "./GenreField.jsx";
import { exploreGenres } from "./map.js";
import { drawBand } from "./band.js";
import { becauseText, reco, useReco, visibleArtists } from "./reco.js";
import { resetAll, resetMap } from "./spots.js";

/* ---------------------------------------------------------------------------
   LA PORTADA DE DESCUBRIR

   Buscar un genero, los tuyos, el mapa en su tarjeta, los que tienes cerca y
   artistas parecidos a los que escuchas. Tocar un genero abre su lista.
   ------------------------------------------------------------------------- */

const START = ["pop", "rock", "hip hop", "reggaeton", "techno", "folk"];
const TILES = 6;
const NEAR = 6;
const ARTISTS = 12;
/* Los artistas que hacen falta para recomendar otros (en el servidor, igual). */
const NEED = 5;
/* Lo que se espera a tus generos antes de ofrecer los conocidos. */
const PATIENCE_MS = 2500;

/* El boton rosa de un genero: pide su lista y la pone a sonar. */
function PlayGenre({ name, className, size, disabled }) {
  const { model, show } = useListen();
  const source = sourceOf(cap(name));
  const playing = useEngine((s) => s.source === source && (s.playing || s.buffering));
  const [busy, setBusy] = useState(false);
  const run = async () => {
    if (engine.getState().source === source) {
      engine.toggle();
      return;
    }
    if (busy) return;
    setBusy(true);
    await lists.ensure(`genre:${name}`);
    setBusy(false);
    const { songs, status } = lists.get(`genre:${name}`);
    if (songs.length) playSongs(songs, { source, lib: model, show });
    else show(status === "empty" ? `No encontramos canciones de ${name}.` : "No se pudieron cargar las canciones. Prueba otra vez en un momento.");
  };
  return (
    <button type="button" className={className} aria-label={`${playing ? "Pausar" : "Reproducir"} ${name}`} disabled={disabled} aria-busy={busy || undefined} onClick={run}>
      {busy ? <Icon name="CircleNotch" weight="bold" size={size} className="mspin" /> : <Icon name={playing ? "Pause" : "Play"} weight="fill" size={size} />}
    </button>
  );
}

/* El mapa en su tarjeta: se dibuja al llegar los datos y al cambiar de tamano,
   de tema o de generos propios. */
function Band({ data, own }) {
  const ref = useRef(null);
  useEffect(() => {
    if (!data) return undefined;
    const draw = () => ref.current && drawBand(ref.current, data, own);
    const ro = new ResizeObserver(draw);
    ro.observe(ref.current);
    const mo = new MutationObserver(draw);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    document.fonts?.ready.then(draw);
    return () => {
      ro.disconnect();
      mo.disconnect();
    };
  }, [data, own]);
  return <canvas ref={ref} aria-hidden="true" />;
}

function Artists({ rec }) {
  const nav = useNav();
  const online = useOnline();
  const { ctx, model, show } = useListen();
  const artists = visibleArtists(rec.artists, rec.hidden).slice(0, ARTISTS);
  const have = model.index?.artists.length ?? 0;
  const hide = (name) => {
    if (reco.dismiss(name)) show(`${name} no volverá a salir.`, { label: "Deshacer", run: () => reco.undo(name) });
  };
  if (artists.length) {
    return (
      <ul className="dnear">
        {artists.map((a) => (
          <li key={a.name} className="drow">
            <button type="button" className="drow__go" onClick={() => openArtist(a.name, { nav, ctx, entries: model.entries, origin: { tab: "discover", label: "Descubrir" } })}>
              <Cover round size={52} className="dav" tone={coverTone(a.name)} label={a.name} />
              <span><b>{a.name}</b><small>{becauseText(a.because) || a.genres.slice(0, 2).join(" · ")}</small></span>
            </button>
            <button type="button" className="mib drow__x" aria-label={`No me interesa ${a.name}`} title="No me interesa" onClick={() => hide(a.name)}>
              <Icon name="Prohibit" size="md" />
            </button>
          </li>
        ))}
      </ul>
    );
  }
  if (rec.hidden.length) return <p className="dsub">Has ocultado todos los artistas.</p>;
  if (rec.status.running || (!rec.ready && !rec.error)) return <div role="status" aria-label="Buscando artistas"><Skeletons n={4} /></div>;
  if (!online) return <p className="dsub">Vuelve a intentarlo cuando tengas red.</p>;
  if (rec.error || rec.status.offline) {
    return <Note icon="WarningCircle" text="No se pudieron cargar los artistas. No es tu conexión." onRetry={() => reco.load(true)} />;
  }
  return (
    <p className="dsub">
      {have < NEED
        ? `Cuando guardes o escuches a cinco artistas, aquí verás otros que se les parecen. Llevas ${have}.`
        : "Todavía no hay artistas que se parezcan a los tuyos."}
    </p>
  );
}

export default function DiscoverHome({ map, active = true }) {
  const pc = usePc();
  const online = useOnline();
  const nav = useNav();
  const rec = useReco();
  const { data, find } = map;

  const mine = useMemo(
    () => [...rec.genres].sort((a, b) => b.share - a.share).map((g) => ({ ...g, i: find(g.name) })).filter((g) => !data || g.i >= 0),
    [rec.genres, data, find]
  );
  const own = useMemo(() => new Set(mine.map((g) => g.i)), [mine]);
  const near = useMemo(() => (data && own.size ? exploreGenres(data, [...own], NEAR) : []), [data, own]);
  /* Sin escuchas no hay generos propios: se ofrecen seis conocidos. Tambien si
     se estan calculando y tardan; entonces se quedan hasta que salgas de
     Descubrir, para que nada cambie bajo el dedo. */
  const [late, setLate] = useState(false);
  const pending = !mine.length && !late;
  useEffect(() => {
    if (!active) setLate(false);
    if (!active || !pending) return undefined;
    const timer = setTimeout(() => setLate(true), PATIENCE_MS);
    return () => clearTimeout(timer);
  }, [active, pending]);
  const starting = late || (!mine.length && !rec.status.running && (rec.ready || rec.error));
  const tiles = starting ? START.map((name) => ({ name, i: find(name) })) : mine.slice(0, TILES);
  const waiting = (!data && !map.error) || (!mine.length && !starting);
  const openGenre = (name) => nav.open({ type: "genre", id: name });

  return (
    <>
      <header className="lhead dhead">
        <h1 className="lhead__h">Descubrir</h1>
        {!pc && <ChromeButtons />}
      </header>
      <GenreField data={data} label="Buscar un género" placeholder={data ? `Buscar entre ${thousands(data.count)} géneros` : "Buscar un género"}
        onPick={(i) => openGenre(data.names[i])} />
      {!online && <Note icon="WifiSlash" text="Sin conexión. Puedes mirar el mapa y las listas que ya abriste." />}
      <div className="dhome">
        <section aria-labelledby="d-gen">
          <SectionHead id="d-gen" title={starting ? "Empieza por un género" : "Tus géneros"} label="Ver todos los géneros" text="Ver todos"
            onAll={() => {
              resetAll();
              nav.open({ type: "genres" });
            }} />
          {waiting ? (
            <div className="dtiles" role="status" aria-label="Cargando tus géneros">
              {START.map((g, i) => <span key={g} className="msk dtile" style={{ "--i": i }} />)}
            </div>
          ) : (
            <div className="dtiles">
              {tiles.map(({ name, share, i }) => (
                <div key={name} className="dtilew" style={genreVar(data, i)}>
                  <button type="button" className="dtile gcv" aria-label={`Abrir la lista de ${name}${share ? `, ${percent(share)} de tus escuchas` : ""}`}
                    onClick={() => openGenre(name)}>
                    <Con data={data} i={i} />
                    <b>{cap(name)}</b>
                    {share > 0 && <small>{`${percent(share)} de tus escuchas`}</small>}
                  </button>
                  <PlayGenre name={name} className="pk" size="md" disabled={!online} />
                </div>
              ))}
            </div>
          )}
        </section>
        <section aria-labelledby="d-map">
          <SectionHead id="d-map" title="Mapa de géneros" />
          {map.error ? <Note icon="WarningCircle" text="No se pudo cargar el mapa de géneros." onRetry={map.retry} /> : (
            <button type="button" className="dmap" aria-label="Abrir el mapa de géneros"
              onClick={() => {
                resetMap();
                nav.open({ type: "map" });
              }}>
              <Band data={data} own={own} />
              <span className="btn btn--acc mbtn"><Icon name="MapTrifold" size="md" />Abrir el mapa</span>
            </button>
          )}
        </section>
      </div>
      {near.length > 0 && (
        <section className="sec" aria-labelledby="d-near">
          <SectionHead id="d-near" title="Cerca de lo que escuchas" />
          <ul className="dnear">
            {near.map(({ i, near: from }) => {
              const name = data.names[i];
              return (
                <li key={i} className="drow">
                  <button type="button" className="drow__go" onClick={() => openGenre(name)}>
                    <GenreCover data={data} i={i} className="dcon gcv" />
                    <span><b>{cap(name)}</b><small>{`Cerca de ${data.names[from]}`}</small></span>
                  </button>
                  <PlayGenre name={name} className="mib drow__p" size="lg" disabled={!online} />
                </li>
              );
            })}
          </ul>
        </section>
      )}
      <section className="sec" aria-labelledby="d-art">
        <SectionHead id="d-art" title="Artistas para ti" />
        <Artists rec={rec} />
        <p className="dpriv"><Icon name="LockSimple" size="sm" /><span>Tus escuchas no salen de tu equipo. Fuera solo se consultan nombres de artistas y de géneros.</span></p>
      </section>
    </>
  );
}
