import { useEffect, useMemo, useState } from "react";
import { useNav } from "../app/useNav.js";
import { crossGo } from "../app/crossMode.js";
import { requestSearch } from "../download/searchRequest.js";
import { useReco } from "../discover/reco.js";
import { artistView, fetchArtistGenres, relatedArtists } from "./entityLinks.js";
import { SectionHead } from "./cards.jsx";

/* Artistas similares a uno de la biblioteca: se usan los datos que Descubrir ya
   dejo en el dispositivo. Sin recomendaciones no hay con que comparar y ni se
   piden los generos. Un similar de la biblioteca abre su pagina; si no, se
   busca por su nombre. */
export default function SimilarArtists({ name, entries }) {
  const nav = useNav();
  const recoArtists = useReco((s) => s.artists);
  const ask = Boolean(name) && recoArtists.length > 0;
  const [own, setOwn] = useState({ name: "", list: [] });
  useEffect(() => {
    if (!ask) return undefined;
    let vivo = true;
    fetchArtistGenres(name).then((list) => {
      if (vivo) setOwn({ name, list });
    });
    return () => {
      vivo = false;
    };
  }, [ask, name]);
  const similar = useMemo(
    () => (own.name === name ? relatedArtists(name, own.list, recoArtists) : []),
    [own, name, recoArtists]
  );
  if (!similar.length) return null;
  return (
    <section className="sec" aria-labelledby="h-similares">
      <SectionHead id="h-similares" title="Artistas similares" />
      <div className="chips">
        {similar.map((a) => (
          <button
            key={a.name}
            type="button"
            className="chip chip--why"
            onClick={() => {
              const view = artistView(a.name, entries);
              if (view) crossGo(nav, view, { tab: nav.tab, label: name });
              else {
                requestSearch(a.name);
                nav.goTab("search", { root: true });
              }
            }}
          >
            {a.name}
            <small>{a.genre}</small>
          </button>
        ))}
      </div>
    </section>
  );
}
