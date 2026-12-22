import { useEffect, useMemo, useState } from "react";
import { useNav } from "../app/useNav.js";
import { crossGo } from "../app/crossMode.js";
import { artistView } from "../listen/entityLinks.js";
import { Icon } from "../listen/icons.jsx";
import { requestGenre } from "../discover/genreRequest.js";
import { requestSearch } from "../download/searchRequest.js";
import { VerdictPill } from "../shared/Verdict.jsx";
import { coverTone, toneVars } from "../shared/cover.js";
import { useListen } from "../listen/ListenProvider.jsx";
import { filePill } from "../listen/fileCheck.js";
import { checkText } from "../listen/fileText.js";
import { useHistory } from "../listen/history.js";
import { initials } from "../shared/format.js";
import { useArtistGenres } from "./genreChips.js";
import { API } from "../shared/api.js";
import { useEngine } from "./useEngine.js";
import { fileFacts, readReco, relatedTo, streamAsk, streamFacts } from "./nowInfo.js";

/* ---------------------------------------------------------------------------
   TARJETAS DE "AHORA SUENA"

   Lo que se sabe de la cancion que suena, solo con datos que la app tiene de
   verdad: cada tarjeta devuelve null si no hay nada que decir. Ninguna trae
   otro chunk al abrirse; solo la de generos pide algo (los generos del artista
   y, si hay, el mapa).
   ------------------------------------------------------------------------- */

/* "Datos del archivo": el veredicto con su frase y, de la fila de la biblioteca,
   de donde salen los datos, el formato, tamano, duracion, donde esta guardada y
   cuantas veces se ha oido. Solo canciones de la biblioteca. `full` (la
   pestana Datos) separa Ficha y Archivo y suma el nombre y la fecha. */
export function FichaCard({ track, full = false, onReveal }) {
  const { model } = useListen();
  const entry = model.byKey.get(track.key);
  const plays = useHistory((s) => s.tracks[track.key]?.plays ?? s.plays?.get(track.key) ?? 0);
  const rows = useMemo(
    () => fileFacts(entry, { plays, storage: model.storage, full }),
    [entry, plays, model.storage, full]
  );
  if (!rows.length) return null;

  return (
    <section className="ncard" aria-label="Datos del archivo">
      <h3 className="ncard__h">Datos del archivo</h3>
      <VerdictPill v={filePill(entry)} />
      <p className="ncard__p">{checkText(entry, { card: true })}</p>
      <dl className="dfacts ncard__facts">
        {rows.map((r) => (
          <div key={r.k}>
            <dt>{r.k}</dt>
            <dd className={r.mono ? "is-mono" : undefined}>{r.v}</dd>
          </div>
        ))}
      </dl>
      <button type="button" className="ncard__go" onClick={() => onReveal(track.key)}>
        Ver en tu biblioteca
      </button>
    </section>
  );
}

const getJson = (path) => fetch(`${API}${path}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
/* El año de un disco no cambia: se pregunta una vez por sesion. */
const albums = new Map();

/* "Datos del audio" de una cancion en streaming. Pinta al momento lo que la
   pista ya trae. Solo con esta pestana abierta pregunta lo que falta: el
   formato (el servidor lo tiene en memoria, no sale a la red) y, si es de un
   disco conocido, su año. Nada de esto toca lo que esta sonando. */
export function StreamCard({ track, ficha, onReveal }) {
  const { model } = useListen();
  const song = model.savedById.get(track.sid) || track.song || null;
  const plays = useHistory((s) => s.tracks[track.sid]?.plays ?? s.tracks[track.key]?.plays ?? s.plays?.get(track.sid) ?? 0);
  /* Al abrir la ficha la pista puede estar aun resolviendose: al sonar, otra vez. */
  const playing = useEngine((s) => s.playing);
  const ask = streamAsk(track, song);
  const [got, setGot] = useState({});
  const audio = got.audioOf === ask.audio ? got.audio : null;
  const album = albums.get(ask.album) || null;

  useEffect(() => {
    if (!ask.audio || audio) return undefined;
    let on = true;
    getJson(ask.audio).then((d) => on && d?.ext && setGot({ audioOf: ask.audio, audio: d }));
    return () => {
      on = false;
    };
  }, [ask.audio, playing]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!ask.album || albums.has(ask.album)) return undefined;
    let on = true;
    getJson(ask.album).then((d) => {
      if (!d?.album) return;
      albums.set(ask.album, { year: d.album.year });
      if (on) setGot((g) => ({ ...g }));
    });
    return () => {
      on = false;
    };
  }, [ask.album]);

  const rows = streamFacts(track, { song, audio, album, plays });
  return (
    <section className="ncard" aria-label="Datos del audio">
      <h3 className="ncard__h">Datos del audio</h3>
      <p className="ncard__p">{ficha.where}</p>
      <p className="ncard__p">{ficha.saved}</p>
      {rows.length > 0 && (
        <dl className="dfacts ncard__facts">
          {rows.map((r) => (
            <div key={r.k}>
              <dt>{r.k}</dt>
              <dd>{r.v}</dd>
            </div>
          ))}
        </dl>
      )}
      {ficha.link && (
        <button type="button" className="ncard__go" onClick={() => onReveal(track.sid || track.key)}>
          Ver en tu biblioteca
        </button>
      )}
    </section>
  );
}

/* "Si te gusta, prueba": artistas de "Para ti" cuya razon nombra a este. Lee la
   foto que Descubrir dejo en el dispositivo (sin pedirla): vacia hasta que
   Descubrir o Buscar la hayan cargado una vez. */
export function TryCard({ artist, trackKey }) {
  const nav = useNav();
  const { model } = useListen();
  const list = useMemo(() => relatedTo(artist, readReco()), [artist, trackKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const openArtist = (name) => {
    /* Un mismo nombre abre la misma pagina que el menu ⋯ o los metadatos. */
    const view = artistView(name, model.entries);
    if (view) crossGo(nav, view, { tab: nav.tab, label: name });
    else {
      requestSearch(name);
      nav.goTab("search", { root: true });
    }
  };
  if (!list.length) return null;

  return (
    <section className="ncard" aria-label="Si te gusta, prueba">
      <h3 className="ncard__h">Si te gusta, prueba</h3>
      <ul className="try">
        {list.map(({ name, reason }) => (
          <li key={name} className="try__row">
            <span
              className="cv cv--round try__av"
              style={{ ...toneVars(coverTone(name)), "--s": "44px" }}
              aria-hidden="true"
            >
              <span>{initials(name)}</span>
            </span>
            <span className="try__tx">
              <b>{name}</b>
              <small>{reason}</small>
            </span>
            <button
              type="button"
              className="cbtn cbtn--w"
              aria-label={`Ver a ${name}`}
              title={`Ver a ${name}`}
              onClick={() => openArtist(name)}
            >
              <Icon name="MagnifyingGlass" size="md" />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/* "En el mapa de generos": los generos reales del artista que el mapa conoce,
   cada uno con el color de su zona. Un toque abre Descubrir en ese genero. No
   hay esqueleto: sin datos (artista sin perfilar, sin mapa) no hay tarjeta. */
export function GenresCard({ artist }) {
  const nav = useNav();
  const chips = useArtistGenres(artist);
  if (!chips.length) return null;

  return (
    <section className="ncard" aria-label="En el mapa de géneros">
      <h3 className="ncard__h">En el mapa de géneros</h3>
      <div className="gchips">
        {chips.map(({ name, cluster }) => (
          <button
            key={name}
            type="button"
            className="gchip"
            style={{ "--gc": `var(--genre-${cluster})` }}
            aria-label={`${name}. Abrir en Descubrir`}
            onClick={() => {
              requestGenre(name);
              nav.goTab("discover");
            }}
          >
            <span className="gd" aria-hidden="true" />
            <span className="gchip__t">{name}</span>
          </button>
        ))}
      </div>
      <p className="ncard__n">Cerca = comparten artistas, no suenan parecido.</p>
    </section>
  );
}

/* Las tarjetas de la vista principal, cada una independiente. Los datos del
   archivo ya no se repiten aqui: solo se pintan en la pestana Datos (con `full`). */
export default function NowCards({ artist, trackKey }) {
  return (
    <>
      <GenresCard artist={artist} />
      <TryCard artist={artist} trackKey={trackKey} />
    </>
  );
}
