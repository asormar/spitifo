import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNav } from "../app/useNav.js";
import { jumpFromSheet } from "../app/crossMode.js";
import { coverTone } from "../shared/cover.js";
import { keyUrl, rowKey } from "../shared/api.js";
import { Cover } from "../listen/cards.jsx";
import { ArtistAvatar, DetailBar, MetaLine, PlayActions, useHeaderTint } from "../listen/DetailActions.jsx";
import { minutes, songs } from "../listen/home.js";
import { share } from "../shared/share.js";
import { useListen } from "../listen/ListenProvider.jsx";
import Sheet from "../shared/Sheet.jsx";
import { useDownloadFormat } from "../settings/downloadPrefs.js";
import { thumbUrl } from "./artwork.js";
import { fetchAlbumDetail, mergeMatchedTracks, streamAlbumMatch } from "./albumApi.js";
import { Icon } from "./icons.jsx";
import { loadArtistChunk } from "./artistChunk.js";
import { resolveArtistLink } from "./artistLink.js";
import { ResultRow, Skeleton } from "./ResultRow.jsx";
import { MenuSurface } from "./ResultMenu.jsx";
import { LIST_ITEM, QUEUE_ITEM, mi, pickResultAction, resultMenuGroups } from "./resultMenuActions.js";
import { albumPlayable, matchProgress } from "./albumPlay.js";
import "../shared/pinkPlay.css";
import "./rows.css";
import { enqueueAll, engine } from "../player/engine.js";
import { useEngine } from "../player/useEngine.js";
import { previewTrack, streamTrack } from "./streamTrack.js";
import { albumSource, sameSource, toTrack } from "../listen/library.js";
import { songFromResult } from "../shared/songId.js";
import { saved, useSaved } from "../listen/saved.js";
import { maybeAutoDownloadMany, useSaveTarget } from "../listen/saveSong.js";
import { albumSaveSelection, saveNotice } from "../listen/saveLogic.js";
import { missingSentence, OFFLINE_BANNER, ownedEntries, ownedSlots, trackSlot, trackSpec } from "./albumText.js";
import { BUSY_STATES, groupSummary as serverSummary, queueStore, useQueueState } from "./queueStore.js";
import { useDl } from "./DlRing.jsx";
import QueueRow from "./QueueRow.jsx";
import { YT_OFF_SHEET } from "./searchNotices.js";
import "./album.css";

/* ---------------------------------------------------------------------------
   FICHA DEL ALBUM Y HOJA DE DESCARGAS

   Las dos viven en el mismo chunk perezoso (albumChunk.js). La ficha muestra la
   lista real de iTunes en cuanto llega, mientras /match busca el video de cada
   pista. Todo el estado de descarga sale del espejo de la cola del servidor:
   cerrar y volver a abrir no pierde nada, y la pildora sigue contando en
   cualquier modo.
   ------------------------------------------------------------------------- */

export function AlbumSheet({ album, query, anchor, onClose }) {
  const [detail, setDetail] = useState(null);
  const [detailErr, setDetailErr] = useState(null);
  const [match, setMatch] = useState(null);
  const [matched, setMatched] = useState([]);
  const [matching, setMatching] = useState(true);
  const [err, setErr] = useState(null);
  const matchAbort = useRef(null);
  const queue = useQueueState();
  const gid = `album:${album.id}`;
  const group = queue.groups.find((g) => g.id === gid);
  const items = group?.items || [];
  const done = items.filter((i) => i.status === "done").length;
  const running = items.some((i) => BUSY_STATES.has(i.status));
  /* La lista sale de /detail y cada lote del stream reemplaza su fila en
     cuanto llega: esa pista ya se puede bajar sin esperar a las demas. */
  const tracks = useMemo(
    () => mergeMatchedTracks(detail?.tracks || [], matched),
    [detail, matched]
  );
  /* Lo que ya esta en la biblioteca (mismo album de iTunes, mismo disco y
     numero) no se vuelve a bajar ni se vuelve a guardar. */
  const listen = useListen();
  const entries = listen?.model?.entries;
  const savedById = useSaved((s) => s.byId);
  const owned = useMemo(() => ownedSlots(entries, album.id), [entries, album.id]);
  const isOwned = (t) => owned.has(trackSlot(t.extra?.disc_number, t.extra?.track_number));
  const ownedCount = tracks.filter(isOwned).length;
  const fullTracks = tracks.filter((t) => t.extra?.has_full === true && !isOwned(t));
  const missing = tracks.filter((t) => t.extra?.has_full === false && !isOwned(t));
  const full = fullTracks.length;
  const ask = query || `${album.artist} ${album.title}`;
  const source = useMemo(() => albumSource(album.artist, album.title), [album.artist, album.title]);
  const nav = useNav();
  const [fmt] = useDownloadFormat();
  const menuAt = nav.stack.at(-1)?.type === "downmenu" ? nav.stack.at(-1) : null;
  const menuDl = useDl(menuAt?.t);
  const songSave = useSaveTarget({ t: menuAt?.kind === "song" ? menuAt.t : null, query: ask });
  /* Un solo PUT con las pistas completas que todavia no estan guardadas: el
     match del disco ya les dio id a las que se pueden guardar. */
  const toSave = useMemo(
    () => albumSaveSelection(tracks, { savedIds: savedById, owned }),
    [tracks, savedById, owned]
  );
  const songIds = useMemo(
    () => tracks.map(songFromResult).filter(Boolean).map((s) => s.id),
    [tracks]
  );
  const savedHere = songIds.filter((id) => savedById.has(id));
  /* «Guardado»: todas las pistas tuyas (archivo propio) o todas las que tienen
     id en el registro. Un avance sin id no cuenta como guardado. */
  const allOwned = tracks.length > 0 && tracks.every(isOwned);
  const allSaved = songIds.length > 0 && savedHere.length === songIds.length;
  const isSaved = !matching && (allOwned || allSaved);
  const saveDisabled = matching || toSave.length === 0;
  const saveAlbum = async () => {
    if (saveDisabled) return;
    const pairs = toSave.map((t) => [songFromResult(t), t]).filter(([song]) => song);
    if (!pairs.length || !(await saved.saveAll(pairs.map(([song]) => song)))) {
      listen?.show?.(`No se pudo guardar «${album.title}»`);
      return;
    }
    maybeAutoDownloadMany(pairs.map(([song, t]) => [song, t, { downloaded: false }]));
    listen?.show?.(saveNotice.album(pairs.length, album.title));
  };
  const toggleSave = async () => {
    if (!isSaved) return saveAlbum();
    if (!savedHere.length) {
      listen?.show?.(`«${album.title}» está en tu biblioteca como archivos propios`);
      return;
    }
    if (await saved.remove(savedHere)) listen?.show?.(`Se quitó «${album.title}» de tu biblioteca`);
    else listen?.show?.(`No se pudo quitar «${album.title}»`);
  };
  /* El disco en orden: lo ya tuyo suena del archivo propio, lo emparejado con
     video en streaming y el avance confirmado de 30 s, del preview. Crece con
     cada lote, y la linea de progreso cuenta exactamente lo que puede sonar. */
  const mine = useMemo(() => ownedEntries(entries, album.id), [entries, album.id]);
  const playable = useMemo(
    () => tracks.filter((t) =>
      albumPlayable(t) || owned.has(trackSlot(t.extra?.disc_number, t.extra?.track_number))),
    [tracks, owned]
  );
  const readyCount = playable.length;
  const lista = useMemo(
    () => playable.map((t) => {
      const e = mine.get(trackSlot(t.extra?.disc_number, t.extra?.track_number));
      if (e) return toTrack(e, keyUrl);
      return t.extra?.has_full === false && t.preview_url ? previewTrack(t) : streamTrack(t, source);
    }),
    [playable, mine, source]
  );
  const onAir = useEngine((s) => sameSource(s.source, source) && s.playing);
  const escuchar = () => {
    if (!lista.length) return;
    engine.play(lista[0], { queue: lista, index: 0, source });
  };
  const playPause = () => (onAir ? engine.toggle() : escuchar());
  /* El mismo shuffle de la ficha de la biblioteca: se enciende antes de play y
     el motor deja la elegida primero y baraja el resto de la cola. */
  const aleatorio = () => {
    if (!lista.length) return;
    engine.setShuffle(true);
    engine.play(lista[0], { queue: lista, index: 0, restart: true, source });
  };

  useEffect(() => {
    const ac = new AbortController();
    fetchAlbumDetail(album.id, ac.signal)
      .then(setDetail)
      .catch((e) => {
        if (e.name !== "AbortError") setDetailErr(e.message);
      });
    return () => ac.abort();
  }, [album.id]);

  const runMatch = useCallback(() => {
    matchAbort.current?.abort();
    const ac = new AbortController();
    matchAbort.current = ac;
    setMatching(true);
    setErr(null);
    setMatched([]);
    streamAlbumMatch(album.id, {
      signal: ac.signal,
      onTracks: (lote) => {
        if (ac.signal.aborted) return;
        setMatched((prev) => mergeMatchedTracks(prev, lote));
      },
    })
      .then((d) => {
        if (ac.signal.aborted) return;
        setMatch(d);
        setMatched(d.tracks);  // el `done` trae todas, incluso las que no matchearon
        setMatching(false);
      })
      .catch((e) => {
        if (e.name === "AbortError" || ac.signal.aborted) return;
        setErr(e.message);
        setMatching(false);
      });
  }, [album.id]);

  useEffect(() => {
    runMatch();
    return () => matchAbort.current?.abort();
  }, [runMatch]);

  const spec = useCallback((t) => trackSpec(t, ask), [ask]);
  /* Callbacks estables: las filas son memoizadas y no deben volver a pintarse
     por cada actualizacion de la hoja (lotes del match, cola, avisos...). */
  const onDl = useCallback((one) => queueStore.enqueue({ items: [spec(one)] }), [spec]);
  const onMenu = useCallback(
    (one, el, point) => nav.open({ type: "downmenu", kind: "song", t: one, anchor: el, point }),
    [nav.open]
  );

  /* Un solo POST con todas las pistas y el grupo: el servidor deduce lo que
     falta encolar y dedupe por archivo de salida. */
  const enqueue = useCallback(
    (list) =>
      queueStore.enqueue({
        items: list.map(spec),
        group: { id: gid, title: album.title, artwork_url: album.artwork_url },
      }),
    [album.artwork_url, album.title, gid, spec]
  );

  const ytOff = match && match.ytdlp === false;
  const header = match?.album || detail?.album || album;
  const name = header.title || album.title;
  const art = header.artwork_url ? thumbUrl(header.artwork_url) : undefined;
  const tone = coverTone(header.artist, header.title);
  const tint = useHeaderTint(tone, art);
  /* La duracion es la del disco de iTunes, solo si todas las pistas la traen. */
  const count = album.track_count || tracks.length;
  const secs = detail?.tracks?.map((t) => ({ duration: t.duration_s }));
  const timed = secs?.every((t) => t.duration) && minutes(secs);
  const much = count ? `${songs(count)}${timed ? `, ${timed} min` : ""}` : "";

  /* El menu del album: la descarga (con el formato de Ajustes o el avance) y
     la pagina del artista, cuando hay nombre con el que abrirla. */
  const downloadSub = ytOff
    ? "YouTube desactivado"
    : matching
    ? "Buscando versiones…"
    : running
    ? `Descargando · ${done} de ${items.length}`
    : full
    ? fmt
    : "Sin versiones completas";
  /* Para la cola vale lo que ya suena; para una lista, las pistas completas
     (o tuyas), cuando el match ha terminado y se sabe cuales son. */
  const listable = tracks.filter((t) => isOwned(t) || t.extra?.has_full === true);
  const off = (ready) => (ready ? {} : { disabled: true, sub: matching ? "Buscando versiones…" : "Sin versiones completas" });
  const albumGroups = [
    {
      label: "Escuchar",
      items: [{ ...QUEUE_ITEM, ...off(lista.length) }],
    },
    {
      label: "Tu biblioteca",
      items: [
        { ...LIST_ITEM, ...off(!matching && listable.length) },
        mi("download", "DownloadSimple", "Descargar álbum", { sub: downloadSub, disabled: ytOff || full === 0 }),
      ],
    },
  ];
  if (header.artist) {
    albumGroups.push({
      label: "Ir a",
      items: [mi("artist", "User", `Ir a ${header.artist}`)],
    });
  }
  const songGroups = (t) => {
    const item = queueStore.itemFor(rowKey(t), gid);
    return resultMenuGroups(t, {
      fmt,
      downloaded: isOwned(t) || item?.status === "done",
      dl: menuDl,
      saved: songSave.filled,
      canSave: songSave.show,
    });
  };

  /* Al catalogo con la migaja de vuelta (crossMode.js). */
  const toCatalog = (view) => jumpFromSheet(nav, view, listen?.model);

  const pickAlbum = async (kind) => {
    nav.back();
    if (kind === "download") return enqueue(fullTracks);
    if (kind === "queue") return listen?.show?.(enqueueAll(lista));
    if (kind === "list") return nav.open({ type: "picker", results: listable, query: ask, title: album.title, anchor: menuAt?.anchor });
    if (kind === "artist") {
      loadArtistChunk();
      const view = await resolveArtistLink(
        header.artist,
        tracks.map((t) => ({ artist: t.artist, artist_id: t.extra?.artist_id }))
      );
      if (view) toCatalog(view);
      else listen?.show?.(`No se encontró la página de ${header.artist}`);
    }
  };

  const pickSong = (kind) =>
    pickResultAction(kind, {
      t: menuAt?.t,
      query: ask,
      onDownload: (one) => queueStore.enqueue({ items: [spec(one)] }),
      onSave: songSave.toggle,
      show: listen?.show,
      locationToken: listen?.ctx.locationToken,
      /* Su unico goTo es el salto a la pagina del artista. */
      nav: { ...nav, goTo: (_, view) => toCatalog(view) },
      anchor: menuAt?.anchor,
    });

  return (
    <>
    <Sheet title={`Álbum ${album.title}`} onClose={onClose} anchor={anchor}>
      <div className="als dtint" style={tint}>
        <DetailBar
          className="als__top"
          back={
            <button type="button" className="cbtn" aria-label="Cerrar el álbum" title="Cerrar el álbum" onClick={onClose}>
              <Icon name="CaretLeft" size="lg" />
            </button>
          }
          slot={
            <>
              {running && <span className="sp" aria-hidden="true" />}
              <button
                type="button"
                className="cbtn als__heart"
                aria-label={isSaved ? "Quitar el álbum de tu biblioteca" : "Guardar el álbum"}
                aria-pressed={isSaved || undefined}
                title={isSaved ? "Quitar de tu biblioteca" : "Guardar en tu biblioteca"}
                disabled={saveDisabled && !isSaved ? true : undefined}
                onClick={toggleSave}
              >
                <Icon name="Heart" weight={isSaved ? "fill" : "regular"} size="lg" />
              </button>
            </>
          }
          name={name}
          onShare={() => share({ kind: "album", title: name, artist: header.artist }, listen?.show)}
          onMore={(el) => nav.open({ type: "downmenu", kind: "album", anchor: el })}
        />
        <div className="als__head">
          <Cover tone={tone} label={header.artist || header.title} src={art} className="als__cv" />
          <h2 className="als__title">{name}</h2>
          <MetaLine
            avatar={header.artist && <ArtistAvatar name={header.artist} artists={listen?.model?.index?.artists} />}
            who={header.artist}
            parts={[header.year, much]}
          />
          {!matching && match && (
            <div className="als__sums">
              {ownedCount > 0 && <span className="alp alp--ok">{ownedCount} en tu biblioteca</span>}
              {full > 0 && <span className="alp alp--acc">{full} {full === 1 ? "completa" : "completas"}</span>}
              {missing.length > 0 && (
                <span className="alp alp--mut">{missing.length} solo 30 s</span>
              )}
            </div>
          )}
          {/* La descarga no tiene boton aqui: vive en ⋯. */}
          <PlayActions playing={onAir} onPlay={playPause} onShuffle={aleatorio} disabled={!lista.length} />
          {matching && tracks.length > 0 && (
            <p className="als__match" role="status" aria-live="polite">
              <span className="sp" aria-hidden="true" />
              Buscando versiones completas: {matchProgress(tracks, readyCount)}
            </p>
          )}
        </div>

        <div className="als__body">
          {queue.offline && <p className="qsh__net" role="status">{OFFLINE_BANNER}</p>}
          {ytOff && <p className="als__note">{YT_OFF_SHEET}</p>}

          {err && (
            <div className="als__err" role="alert">
              <p>No se pudieron buscar las versiones completas.</p>
              <button type="button" className="als__retry" onClick={runMatch}>
                Reintentar
              </button>
            </div>
          )}
          {detailErr && <p className="als__note" role="alert">No se pudo abrir el álbum.</p>}

          {tracks.length > 0 ? (
            <ul className="rlist rlist--compact als__list" aria-label="Canciones del álbum" aria-busy={matching || undefined}>
              {tracks.map((t, i) => {
                const key = rowKey(t);
                if (!albumPlayable(t)) {
                  return (
                    <li className="altr is-searching" key={key}>
                      <span className="altr__no num" aria-hidden="true">{i + 1}</span>
                      <span className="altr__tt">
                        <b>{t.title || "sin título"}</b>
                        <span className="altr__wait">
                          <span className="sp" aria-hidden="true" />
                          buscando…
                        </span>
                      </span>
                    </li>
                  );
                }
                const item = queueStore.itemFor(key, gid);
                return (
                  <ResultRow
                    key={key}
                    t={t}
                    i={i}
                    query={ask}
                    queue={playable}
                    source={source}
                    variant="track"
                    albumArtist={header.artist}
                    busy={Boolean(item && BUSY_STATES.has(item.status))}
                    downloaded={isOwned(t) || item?.status === "done"}
                    onDl={onDl}
                    onMenu={onMenu}
                  />
                );
              })}
            </ul>
          ) : matching ? (
            <Skeleton
              className="rlist--compact als__list"
              track
              count={album.track_count || detail?.tracks?.length || 3}
            />
          ) : null}

          {!matching && !err && missing.length > 0 && (
            <p className="als__note">{missingSentence(missing.map((t) => t.title))}</p>
          )}
        </div>
      </div>
    </Sheet>
    {menuAt?.kind === "album" && (
      <MenuSurface
        groups={albumGroups}
        title={header.title || album.title}
        anchor={menuAt.anchor}
        onPick={pickAlbum}
        onClose={nav.back}
      />
    )}
    {menuAt?.kind === "song" && menuAt.t && (
      <MenuSurface
        groups={songGroups(menuAt.t)}
        title={menuAt.t.title || "sin título"}
        anchor={menuAt.anchor}
        point={menuAt.point}
        onPick={pickSong}
        onClose={nav.back}
      />
    )}
    </>
  );
}

/* La hoja que abre la pildora: grupos, sus pistas y cancelar lo que falta. */
export function QueueSheet({ anchor, onClose }) {
  const queue = useQueueState();
  const nav = useNav();
  const groups = queue.groups.filter((g) => g.items.length);

  useEffect(() => {
    queueStore.setSheetOpen(true);
    return () => queueStore.setSheetOpen(false);
  }, []);

  return (
    <Sheet title="Descargas" onClose={onClose} anchor={anchor}>
      <div className="qsh">
        <div className="qsh__top">
          <h2 className="sh2">Descargas</h2>
          <button type="button" className="cbtn cbtn--sm" aria-label="Cerrar descargas" onClick={onClose}>
            <Icon name="X" size="md" />
          </button>
        </div>
        <div className="qsh__body">
          {queue.offline && (
            <p className="qsh__net" role="status">{OFFLINE_BANNER}</p>
          )}
          {!groups.length && <p className="als__note">No hay descargas en curso.</p>}
          {groups.map((g) => {
            const s = serverSummary(g);
            const f = s.total ? s.done / s.total : 0;
            const state = s.ended
              ? s.failed
                ? `Terminado · ${s.failed} ${s.failed === 1 ? "falló" : "fallaron"}`
                : "Terminado"
              : queue.offline && s.running
              ? "En pausa hasta que vuelva la red"
              : s.running
              ? `Bajando · ${s.done} de ${s.total}`
              : "Esperando turno";
            return (
              <section className="qgrp" key={g.id}>
                <header className="qgrp__h">
                  <Cover
                    tone={coverTone(g.artist, g.title)}
                    label={g.artist || g.title}
                    src={g.artwork_url ? thumbUrl(g.artwork_url) : undefined}
                    className="qgrp__cv"
                  />
                  <div>
                    <b>{g.title}</b>
                    <span>{state}</span>
                  </div>
                </header>
                <div className="qgrp__bar" aria-hidden="true">
                  <i style={{ transform: `scaleX(${f})` }} />
                </div>
                <ol className="ql">
                  {g.items.map((i) => (
                    <QueueRow
                      key={i.id}
                      item={i}
                      offline={queue.offline}
                      onRetry={queueStore.retry}
                      onCancel={queueStore.cancel}
                      onImportCookies={() => nav.openSettings("cookies")}
                    />
                  ))}
                </ol>
                {/* Una suelta ya se cancela en su fila. */}
                {!s.ended && !g.single && (
                  <button
                    type="button"
                    className="ql__cancel"
                    onClick={() => queueStore.cancelGroup(g.id)}
                  >
                    Cancelar las que faltan
                  </button>
                )}
              </section>
            );
          })}
        </div>
      </div>
    </Sheet>
  );
}
