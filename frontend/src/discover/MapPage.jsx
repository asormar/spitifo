import { useMemo, useRef } from "react";
import { useNav } from "../app/useNav.js";
import { backToLabel } from "../app/crossMode.js";
import { Back, useFocusBack } from "../listen/Pages.jsx";
import { loadMadePage } from "../made/load.jsx";
import GenreMap from "./GenreMap.jsx";
import { useReco } from "./reco.js";
import "./mapPage.css";

/* El mapa a pantalla completa. */
export default function MapPage({ map, active }) {
  const nav = useNav();
  const backRef = useRef(null);
  useFocusBack(backRef);
  const { data, find } = map;
  const genres = useReco((s) => s.genres);
  const mine = useMemo(() => new Set(genres.map((g) => find(g.name)).filter((i) => i >= 0)), [genres, find]);
  const back = <Back bref={backRef} onClick={nav.back} label={backToLabel(nav)} />;
  const open = (id) => {
    loadMadePage().catch(() => {});
    nav.open({ type: "genre", id });
  };

  return (
    <>
      <h1 className="sr-only">Mapa de géneros</h1>
      {data ? (
        <GenreMap data={data} highlight={mine} active={active} back={back} onOpen={open}
          onFlip={(name) => {
            open(name);
            nav.open({ type: "flip" });
          }} />
      ) : (
        <div className="gmap">
          <div className="gmap__top">{back}</div>
          <div className="gmap__wait" role={map.error ? "alert" : "status"}>
            {!map.error && <span className="gmap__pulse" aria-hidden="true" />}
            <p>{map.error ? "No se pudo cargar el mapa de géneros." : "Cargando el mapa de géneros…"}</p>
            {map.error && <button type="button" className="btn btn--acc mbtn" onClick={map.retry}>Reintentar</button>}
          </div>
        </div>
      )}
    </>
  );
}
