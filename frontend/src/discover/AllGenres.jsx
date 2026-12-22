import { useMemo, useRef, useState } from "react";
import { useNav } from "../app/useNav.js";
import { backToLabel } from "../app/crossMode.js";
import { Back, useFocusBack } from "../listen/Pages.jsx";
import { Blank, Note, Skeletons } from "../made/States.jsx";
import { cap, thousands } from "../made/meta.js";
import { Icon } from "./icons.jsx";
import { GenreCover } from "./GenreArt.jsx";
import { searchGenres } from "./map.js";
import { allSpot, STEP } from "./spots.js";

export default function AllGenres({ map }) {
  const nav = useNav();
  const backRef = useRef(null);
  useFocusBack(backRef);
  const { data } = map;
  const [q, setQ] = useState(allSpot.q);
  const [shown, setShown] = useState(allSpot.shown);
  const found = useMemo(
    () => (!data ? [] : q.trim() ? searchGenres(data, q, data.count) : Array.from({ length: data.count }, (_, i) => i)),
    [data, q]
  );
  const more = (n) => setShown((allSpot.shown = n));
  return (
    <>
      <Back bref={backRef} onClick={nav.back} label={backToLabel(nav)} />
      <h1 className="lhead__h dall__h">Todos los géneros</h1>
      <div className="gf" role="search">
        <Icon name="MagnifyingGlass" size="md" className="gf__i" />
        <input type="text" inputMode="search" className="gf__in" placeholder="Filtrar por nombre" aria-label="Filtrar por nombre"
          autoComplete="off" autoCorrect="off" spellCheck={false} value={q}
          onChange={(e) => {
            setQ((allSpot.q = e.target.value));
            more(STEP);
          }} />
      </div>
      {map.error && <Note icon="WarningCircle" text="No se pudo cargar el mapa de géneros." onRetry={map.retry} />}
      {!data && !map.error && <Skeletons n={8} />}
      {data && !found.length && <Blank icon="MagnifyingGlass" title="Ningún género se llama así" text="Prueba con menos letras." />}
      {found.length > 0 && (
        <>
          <p className="dsub dall__n" role="status">{`${thousands(found.length)} ${found.length === 1 ? "género" : "géneros"}`}</p>
          <ul className="dnear dnear--all">
            {found.slice(0, shown).map((i) => (
              <li key={i} className="drow">
                <button type="button" className="drow__go" onClick={() => nav.open({ type: "genre", id: data.names[i] })}>
                  <GenreCover data={data} i={i} className="dcon dcon--s gcv" />
                  <b>{cap(data.names[i])}</b>
                </button>
              </li>
            ))}
          </ul>
          {found.length > shown && (
            <button type="button" className="btn btn--ghost mbtn dall__more" onClick={() => more(shown + STEP)}>
              {`Mostrar ${Math.min(STEP, found.length - shown)} más`}
            </button>
          )}
        </>
      )}
    </>
  );
}
