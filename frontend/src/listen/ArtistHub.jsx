import { lazy, Suspense, useEffect, useState } from "react";
import { loadArtistChunk } from "../download/artistChunk.js";
import { artistLinkFor, peekArtistLink } from "../download/artistLink.js";

/* ---------------------------------------------------------------------------
   LA FICHA DE UN ARTISTA DE LA BIBLIOTECA

   Un solo paso: la ficha es la pagina COMPLETA del catalogo, abierta en la
   pestana actual (atras vuelve a donde estabas), con lo tuyo dentro («En tu
   biblioteca»). El id de iTunes sale de las canciones o de buscar el nombre
   (solo una coincidencia exacta). Sin el (sin coincidencia, sin red o si la
   pagina del catalogo falla o no tiene discos) se queda la ficha de la
   biblioteca de siempre, que llega como `fallback`. Mientras se resuelve, una
   espera breve; si tarda demasiado, la ficha local, sin cambiarla despues
   por debajo del dedo.
   ------------------------------------------------------------------------- */

const ArtistPage = lazy(() => loadArtistChunk().then((m) => ({ default: m.ArtistPage })));

/* Lo que se espera a la busqueda antes de dar la ficha local. */
export const LINK_WAIT_MS = 2500;

const waiting = (
  <div className="apage apage--msg" aria-busy="true">
    <p className="sr-only">Cargando el artista…</p>
  </div>
);

/* La pagina del catalogo, en su chunk: la usan esta ficha y Buscar. */
export const CatalogArtist = (props) => (
  <Suspense fallback={waiting}>
    <ArtistPage {...props} />
  </Suspense>
);

export default function ArtistHub({ view, active, group, fallback }) {
  const name = group?.name;
  const [link, setLink] = useState(() => (name ? peekArtistLink(name, group.entries) : null));
  const [local, setLocal] = useState(false);

  useEffect(() => {
    if (!name || link !== undefined) return undefined;
    let vivo = true;
    loadArtistChunk();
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
