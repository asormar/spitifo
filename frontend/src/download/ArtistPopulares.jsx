import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNav } from "../app/useNav.js";
import { useDownloadFormat } from "../settings/downloadPrefs.js";
import { artistPopulares, fetchArtistTop } from "./artistTop.js";
import { resultMenuGroups } from "./resultMenu.js";
import { MenuSurface } from "./ResultMenu.jsx";
import { pickResultAction } from "./resultMenuActions.js";
import { ResultRow, Skeleton } from "./ResultRow.jsx";
import { useDl } from "./DlRing.jsx";
import { queueStore } from "./queueStore.js";
import { trackSpec } from "./albumText.js";
import { Icon } from "./icons.jsx";
import { motionAfter } from "../shared/motion.js";
import nudge from "../shared/nudge.js";
import { rowKey } from "../shared/api.js";
import { songIdOf } from "../shared/songId.js";
import { useShow } from "../listen/Notice.jsx";
import { useListen } from "../listen/ListenProvider.jsx";
import { useSaveTarget } from "../listen/saveSong.js";
import { artistSource } from "../listen/library.js";
import "./rows.css";
import "./artistChunk.css";

/* Estados cortos: el minificador no acorta cadenas y este chunk es perezoso. */
const LOAD = "l", OK = "o", ERR = "e", RETRY = "r";

/* ---------------------------------------------------------------------------
   POPULARES EN LA FICHA DEL ARTISTA (Buscar y biblioteca)

   Una sola implementacion de la lista, el menu y el esqueleto para las dos
   paginas. El id de iTunes lo resuelve quien llama: la ficha de la biblioteca
   con "Mas de <artista>" y la pagina de Buscar con el id de la entrada. El top
   se pide aparte, despues del primer pintado: sin id no hay seccion; con
   iTunes caido sale una tarjeta en su sitio con «Reintentar» en vez de filas.
   `results` es el descarte de la Buscar cuando el top viene vacio de verdad.
   El boton rosa de la ficha sigue sonando las canciones guardadas: la pagina
   de Buscar recibe las mismas filas con `onSongs` para su play grande.
   ------------------------------------------------------------------------- */

export default function ArtistPopulares({ name, artistId, results, query = name, onSongs }) {
  const nav = useNav();
  const { model, ctx } = useListen();
  const show = useShow();
  const [fmt] = useDownloadFormat();
  /* loading | ok | error | retrying: el ultimo mantiene la tarjeta con el
     boton en spinner mientras llega el segundo intento. */
  const [top, setTop] = useState({ status: LOAD, songs: [] });
  const cardRef = useRef(null);
  const listRef = useRef(null);
  const [retryTick, setRetryTick] = useState(0);
  const menuAt = nav.stack.at(-1)?.type === "downmenu" ? nav.stack.at(-1) : null;

  useEffect(() => {
    const ac = new AbortController();
    let vivo = true;
    if (artistId == null) {
      setTop({ status: OK, songs: [] });
      return undefined;
    }
    /* Un reintento deja la tarjeta en pantalla con su boton en spinner: no
       vuelve el esqueleto de la primera carga. */
    if (top.status !== RETRY) setTop({ status: LOAD, songs: [] });
    const fallo = () => {
      if (top.status === OK) {
        /* La lista se queda montada 180 ms con la clase de salida. */
        listRef.current?.classList.add("is-out");
        motionAfter(() => {
          if (!vivo) return;
          setTop({ status: ERR, songs: [] });
          nudge(cardRef.current);
        }, 180);
      } else {
        setTop({ status: ERR, songs: [] });
        /* Sin tarjeta que menear en la primera carga, `nudge(null)` no hace nada. */
        nudge(cardRef.current);
      }
    };
    (async () => {
      const songs = await fetchArtistTop(artistId, ac.signal);
      /* La tarjeta se va en el mismo pintado; las filas entran en cascada. */
      if (vivo) songs.failed ? fallo() : setTop({ status: OK, songs });
    })().catch((e) => {
      if (vivo && e.name !== "AbortError") fallo();
    });
    return () => {
      vivo = false;
      ac.abort();
    };
  }, [artistId, retryTick]);

  const error = top.status === ERR || top.status === RETRY;
  const songs = useMemo(
    () => (error ? [] : artistPopulares(top.songs, results, name)),
    [error, top.songs, results, name]
  );
  /* La pagina de Buscar necesita las MISMAS canciones para su play grande. */
  useEffect(() => {
    onSongs?.(songs);
  }, [onSongs, songs]);

  /* El punto verde dice "descargada" cuando el id de la cancion ya esta en la
     biblioteca con archivo. El corazon lo calcula SaveHeart con el mismo id. */
  const downloadedIds = useMemo(
    () => new Set((model?.entries || []).filter((e) => e.downloaded && e.sid).map((e) => e.sid)),
    [model?.entries]
  );
  const onDl = useCallback(
    (one) => queueStore.enqueue({ items: [trackSpec(one, name || "")] }),
    [name]
  );
  const onMenu = useCallback(
    (one, el, point) => nav.open({ type: "downmenu", kind: "song", t: one, anchor: el, point }),
    [nav.open]
  );
  const menuDl = useDl(menuAt?.t);
  const menuSave = useSaveTarget({ t: menuAt?.t || null, query });
  const pickSongMenu = (kind) =>
    pickResultAction(kind, {
      t: menuAt?.t,
      query,
      onDownload: onDl,
      onSave: menuSave.toggle,
      show,
      locationToken: ctx.locationToken,
      nav,
      anchor: menuAt?.anchor,
    });

  return (
    <>
      {(top.status === LOAD || error || songs.length > 0) && (
        <section className="aps appop" aria-labelledby="h-lpop">
          <h2 className="sh2" id="h-lpop">Populares</h2>
          {top.status === LOAD ? (
            <Skeleton count={5} className="rlist--compact rlist--pop" />
          ) : error ? (
            <div ref={cardRef} className="inl" role="alert">
              <Icon name="Warning" size="md" />
              <div>
                <p>No pudimos cargar las canciones populares.</p>
                <button
                  type="button"
                  className="vf"
                  onClick={() => {
                    setTop({ status: RETRY, songs: [] });
                    setRetryTick((n) => n + 1);
                  }}
                >
                  {top.status === RETRY ? (
                    <>
                      <Icon name="CircleNotch" className="spin" /> Reintentando
                    </>
                  ) : "Reintentar"}
                </button>
              </div>
            </div>
          ) : (
            <ul ref={listRef} className="rlist rlist--compact rlist--pop" data-in="">
              {songs.map((t, i) => (
                <ResultRow
                  key={rowKey(t)}
                  t={t}
                  i={i}
                  query={query}
                  queue={songs}
                  source={artistSource(name)}
                  variant="popular"
                  downloaded={downloadedIds.has(songIdOf(t))}
                  onDl={onDl}
                  onMenu={onMenu}
                />
              ))}
            </ul>
          )}
        </section>
      )}
      {menuAt?.kind === "song" && menuAt.t && (
        <MenuSurface
          groups={resultMenuGroups(menuAt.t, { fmt, dl: menuDl, saved: menuSave.filled, canSave: menuSave.show })}
          title={menuAt.t.title || "sin título"}
          anchor={menuAt.anchor}
          point={menuAt.point}
          onPick={pickSongMenu}
          onClose={nav.back}
        />
      )}
    </>
  );
}
