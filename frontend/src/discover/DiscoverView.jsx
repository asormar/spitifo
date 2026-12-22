import { Suspense, lazy, useEffect, useState } from "react";
import { useNav } from "../app/useNav.js";
import { afterIdle } from "../shared/raf.js";
import { useShow } from "../listen/Notice.jsx";
import PageHost, { loadPageHost } from "../listen/pageLoader.jsx";
import LazyMadePage, { loadMadePage } from "../made/load.jsx";
import DiscoverHome from "./Home.jsx";
import AllGenres from "./AllGenres.jsx";
import { useMap } from "./mapStore.js";
import { reco } from "./reco.js";
import "../shared/chips.css";
import "../shared/pinkPlay.css";
import "../listen/home.css";
import "../listen/pages.css";
import "../made/shelf.css";
import "./discover.css";

export { warmMap } from "./mapStore.js";

/* El mapa entero (lienzo, gestos y ficha) va en su chunk. */
let ReadyMap = null;
const loadMapPage = () =>
  import("./MapPage.jsx").then((m) => {
    ReadyMap = m.default;
    return m;
  });
const LazyMap = lazy(loadMapPage);
function MapPage(props) {
  const [View] = useState(() => ReadyMap ?? LazyMap);
  return (
    <Suspense fallback={null}>
      <View {...props} />
    </Suspense>
  );
}

/* Descubrir: su portada y, encima, las paginas de su pila: todos los generos,
   el mapa, las listas y las fichas de siempre. */
export default function DiscoverView({ active = true }) {
  const nav = useNav();
  const notify = useShow();
  const page = nav.pageOf("discover");
  const map = useMap(active);

  /* Las recomendaciones, solo con Descubrir delante y el mapa ya llegado. */
  const ready = Boolean(map.data) || map.error;
  useEffect(() => (active && ready ? reco.watch() : undefined), [active, ready]);
  useEffect(() => reco.onError((msg) => notify(msg)), [notify]);
  useEffect(() => {
    if (!active || !ready) return undefined;
    return afterIdle(() => {
      for (const load of [loadMadePage, loadMapPage, loadPageHost]) load().catch(() => {});
    });
  }, [active, ready]);

  /* Tirar desde arriba. */
  const { retry } = map;
  useEffect(() => {
    const again = () => {
      retry();
      reco.load(true);
    };
    window.addEventListener("spitifo-refresh", again);
    return () => window.removeEventListener("spitifo-refresh", again);
  }, [retry]);

  switch (page?.type) {
    case "genre":
    case "made":
    case "release":
      return <LazyMadePage view={page} tab="discover" active={active} />;
    case "map":
      return <MapPage map={map} active={active} />;
    case "genres":
      return <section className="listen" aria-label="Todos los géneros"><AllGenres map={map} /></section>;
    case undefined:
      return <section className="listen" aria-label="Descubrir"><DiscoverHome map={map} active={active} /></section>;
    default:
      return <PageHost view={page} tab="discover" active={active} />;
  }
}
