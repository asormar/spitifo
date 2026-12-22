import { useEffect, useRef, useState } from "react";
import { loadArtistChunk } from "../download/artistChunk.js";
import { artistLinkFor, peekArtistLink } from "../download/artistLink.js";

/* ---------------------------------------------------------------------------
   LA FICHA DE UN ARTISTA DE LA BIBLIOTECA

   Un solo paso: la ficha es la pagina COMPLETA del catalogo, abierta en la
   pestana actual (atras vuelve a donde estabas), con lo tuyo dentro («En tu
   biblioteca»). El id de iTunes sale de las canciones o de buscar el nombre
   (solo una coincidencia exacta). Sin el (sin coincidencia, sin red, si el
   chunk no carga o si la pagina del catalogo no tiene discos) se queda la
   ficha de la biblioteca de siempre, que llega como `fallback`. Mientras se
   resuelve, una espera breve; si tarda demasiado, la ficha local, sin
   cambiarla despues por debajo del dedo.
   ------------------------------------------------------------------------- */

/* Lo que se espera a la busqueda antes de dar la ficha local. */
export const LINK_WAIT_MS = 2500;

const waiting = (
  <div className="apage apage--msg" aria-busy="true">
    <p className="sr-only">Cargando el artista…</p>
  </div>
);

/* La pagina del catalogo, en su chunk: la usan esta ficha y Buscar. Si el
   chunk no carga, con `onUnavailable` se cede a la ficha local; sin el (en
   Buscar) se ensena el error con «Reintentar». */
export const CatalogArtist = (props) => {
  const { onUnavailable } = props;
  const [state, setState] = useState({ Page: null, error: false });
  const [attempt, setAttempt] = useState(0);
  const unavailable = useRef(onUnavailable);
  unavailable.current = onUnavailable;

  useEffect(() => {
    let vivo = true;
    setState({ Page: null, error: false });
    const fail = () => {
      if (!vivo) return;
      if (unavailable.current) unavailable.current();
      else setState({ Page: null, error: true });
    };
    loadArtistChunk().then((m) => {
      if (!vivo) return;
      if (m?.ArtistPage) setState({ Page: m.ArtistPage, error: false });
      else fail();
    }, fail);
    return () => {
      vivo = false;
    };
  }, [attempt]);

  if (state.error) {
    return (
      <div className="apage apage--msg" role="alert">
        <p>No se pudo cargar el artista.</p>
        <button type="button" className="apbtn" onClick={() => setAttempt((n) => n + 1)}>Reintentar</button>
      </div>
    );
  }
  if (!state.Page) return waiting;
  const Page = state.Page;
  return <Page {...props} />;
};

export default function ArtistHub({ view, active, group: current, fallback }) {
  /* Dejar de seguir a uno sin canciones lo saca de la biblioteca, pero la
     pagina del catalogo abierta se queda. */
  const kept = useRef(null);
  if (current) kept.current = current.entries.length ? null : current;
  const group = current || kept.current;
  const name = group?.name;
  /* undefined = hay que resolver; null = sin coincidencia exacta. */
  const [link, setLink] = useState(() => (name ? peekArtistLink(name, group.entries) : undefined));
  const [local, setLocal] = useState(false);

  useEffect(() => {
    if (!name) return undefined;
    setLocal(false);
    const known = peekArtistLink(name, group.entries);
    if (known !== undefined) {
      setLink(known);
      return undefined;
    }
    setLink(undefined);
    let vivo = true;
    loadArtistChunk().catch(() => {});
    const late = setTimeout(() => vivo && setLocal(true), LINK_WAIT_MS);
    artistLinkFor(name, group.entries).then((found) => {
      clearTimeout(late);
      if (vivo) setLink(found);
    });
    return () => {
      vivo = false;
      clearTimeout(late);
    };
  }, [name]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!group || local || link === null) return fallback;
  if (link === undefined) return waiting;
  return (
    <CatalogArtist
      view={{ ...link, name }}
      active={active}
      localId={view.id}
      onUnavailable={() => setLocal(true)}
    />
  );
}
