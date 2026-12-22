import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { usePc } from "../shared/viewport.js";
import { useOnline } from "../shared/online.js";
import { coverTone } from "../shared/cover.js";
import { useNav } from "../app/useNav.js";
import { enqueueAll, engine } from "../player/engine.js";
import { useListen } from "../listen/ListenProvider.jsx";
import { useHistory } from "../listen/history.js";
import { Cover } from "../listen/cards.jsx";
import { useMap } from "../discover/mapStore.js";
import { nearGenres } from "../discover/constellation.js";
import { GenreCover, genreVar } from "../discover/GenreArt.jsx";
import { hiddenSongs, lists, PAGE, releaseGroups, sortSongs, useHidden, useList } from "./lists.js";
import { matcher } from "./match.js";
import { ownedOf, trackOf } from "./tracks.js";
import { shuffleWith, weekReplay } from "./replay.js";
import { summary, useSummary } from "./summary.js";
import { entryItem, songItem } from "./items.js";
import { playSongs } from "./play.js";
import { ListCover } from "./covers.jsx";
import { Blank, CATALOG_DOWN } from "./States.jsx";
import { ReleaseRow } from "./Row.jsx";
import {
  cap, copyName, DESC, genreMeta, listIdOf, newsMeta, releaseMeta, replayMeta, sourceOf, TITLES, weeklyMeta,
} from "./meta.js";
import ListPage from "./ListPage.jsx";

/* ---------------------------------------------------------------------------
   LAS LISTAS: DATOS DE CADA UNA

   Un genero, el descubrimiento semanal (el de esta semana y el anterior), las
   novedades, «Vuelve a escucharlas» y las canciones de un lanzamiento. Aqui se
   decide que se ve y en que estado; la pagina es ListPage.jsx.
   ------------------------------------------------------------------------- */

const SORTS = [["top", "Más escuchadas"], ["rare", "Menos conocidas"], ["new", "Las que no tengo"]];
const WEEKS = [["weekly", "Esta semana"], ["previous", "Semana pasada"]];
const TYPES = [["all", "Todo"], ["single", "Sencillos"], ["ep", "EP"], ["album", "Álbumes"]];
/* Las novedades se piden de una en una al reproducirlas todas. */
const NEWS_PLAY_MAX = 20;

const GoGenres = () => {
  const nav = useNav();
  return <button type="button" className="btn btn--acc mbtn" onClick={() => nav.goTab("discover", { root: true })}>Elegir un género</button>;
};

/* El hueco de una lista que no se puede ensenar, o null. */
function blankOf(id, state, { chips }) {
  const retry = <button type="button" className="btn btn--acc mbtn" onClick={() => lists.load(id)}>Reintentar</button>;
  switch (state.status) {
    case "ready":
    case "loading":
    case "building":
      return null;
    case "offline":
      return <Blank icon="WifiSlash" title="Sin conexión" text="Esta lista aún no se ha abierto con red. Vuelve a intentarlo cuando la tengas.">{retry}</Blank>;
    case "few":
      return (
        <Blank icon="MusicNotes" title="Aún no hay suficiente para esta lista"
          text={`Necesita que guardes o escuches a ${state.need === 5 ? "cinco" : state.need} artistas. Llevas ${state.have}.`}>
          <GoGenres />
        </Blank>
      );
    case "empty":
      if (id === "news") return <Blank icon="MusicNotes" title="Tus artistas no han publicado nada en 30 días" text="En cuanto salga algo, aparecerá aquí."><GoGenres /></Blank>;
      if (id.startsWith("genre:")) {
        return (
          <Blank icon="MusicNotes" title={`No encontramos canciones de ${id.slice(6)}`}
            text={chips ? "Es un género con pocos artistas registrados. Prueba con uno cercano:" : "Es un género con pocos artistas registrados."}>
            {chips}
          </Blank>
        );
      }
      if (id === "weekly:previous") return <Blank icon="MusicNotes" title="No hay lista de la semana pasada" />;
      return <Blank icon="MusicNotes" title="Aún no hay suficiente para esta lista"><GoGenres /></Blank>;
    default:
      return <Blank icon="WarningCircle" title="No se pudieron cargar las canciones" text={CATALOG_DOWN}>{retry}</Blank>;
  }
}

function GenreChips({ data, ids, className }) {
  const nav = useNav();
  return (
    <div className={className}>
      {ids.map((i) => (
        <button key={i} type="button" className="chip mgchip" style={genreVar(data, i)} onClick={() => nav.open({ type: "genre", id: data.names[i] })}>
          <i aria-hidden="true" />{cap(data.names[i])}
        </button>
      ))}
    </div>
  );
}

function SongsPage({ view, lib, active, ...rest }) {
  const nav = useNav();
  const { type, id } = view;
  const listId = listIdOf(view);
  const genre = type === "genre";
  const week = type === "made";
  const state = useList(listId, active);
  const hidden = useHidden();
  const version = useSyncExternalStore(matcher.subscribe, matcher.version);
  const map = useMap(genre);
  const gi = genre ? map.find(id) : -1;
  const near = useMemo(() => (map.data && gi >= 0 ? nearGenres(map.data, gi) : []), [map.data, gi]);
  const { sort, shown } = state.view;

  /* La etiqueta «Nueva» del estante se va al abrirla. Si no se sabe si hay una
     semana anterior (se entro por un enlace), se pregunta. */
  const sum = useSummary();
  useEffect(() => {
    if (!week || !active) return;
    if (!sum.data) summary.load();
    if (id === "weekly" && state.status === "ready") summary.markSeen("weekly", state.week);
  }, [week, active, id, state.status, state.week, sum.data]);

  const visible = useMemo(() => {
    const kept = state.songs.filter((t) => !hidden.has(String(t.extra?.mbid || t.source_id)));
    return genre ? sortSongs(kept, sort, (t) => Boolean(ownedOf(t, lib))) : kept;
  }, [state.songs, hidden, genre, sort, lib]);
  const all = useMemo(() => visible.map((t) => songItem(t, lib)), [visible, lib, version]);
  const groups = useMemo(() => {
    if (!week) return [{ title: null, items: genre ? all.slice(0, shown) : all }];
    const by = new Map(all.map((i) => [i.song, i]));
    return state.groups
      .map((g) => ({ title: `Porque escuchas a ${g.because}`, items: g.songs.map((t) => by.get(t)).filter(Boolean) }))
      .filter((g) => g.items.length);
  }, [week, genre, all, shown, state.groups]);

  /* Quedan por ver o quedan por pedir. */
  const total = genre && state.more && sort !== "new" ? Math.max(state.total - (state.songs.length - visible.length), all.length) : all.length;
  const loadMore = async () => {
    const want = shown + PAGE;
    if (all.length < want && state.more && !(await lists.more(listId))) return;
    lists.setView(listId, { shown: want });
  };

  const release = type === "release"
    ? { ...view, title: view.title || state.songs[0]?.album || state.songs[0]?.title || "Lanzamiento" }
    : null;
  const title = genre ? cap(id) : release ? release.title : TITLES[id];
  const loading = state.status === "loading" || state.status === "building";
  const chips = week
    ? (sum.data?.weekly.previous || id === "previous") && { label: "Semana", options: WEEKS, value: id, onPick: (v) => v !== id && nav.replace({ type: "made", id: v }) }
    : genre && {
      label: "Orden", options: SORTS, value: sort,
      /* Ordenar o filtrar de verdad pide la lista entera. */
      onPick: (v) => {
        lists.setView(listId, { sort: v, shown: PAGE });
        if (v !== "top" && state.more) lists.more(listId, { all: true });
      },
    };
  const release1 = release && state.songs[0];
  return (
    <ListPage
      {...rest}
      active={active}
      lib={lib}
      title={title}
      cover={genre ? <GenreCover data={map.data} i={gi} />
        : release ? <Cover className="mcv" tone={coverTone(release.artist || release1?.artist || "", title)} label={title} src={release.art || release1?.artwork_url} />
          : <ListCover kind="weekly" />}
      meta={state.status !== "ready" ? (state.status === "empty" || state.status === "few" ? "Sin canciones" : release ? releaseMeta(release, []) : "")
        : genre ? genreMeta(state) : release ? releaseMeta(release, state.songs) : weeklyMeta(state, id === "previous")}
      desc={DESC[week ? id : ""]}
      loading={loading}
      blank={blankOf(listId, state, { chips: near.length ? <GenreChips data={map.data} ids={near.slice(0, 4)} className="chips mblank__chips" /> : null })}
      groups={groups}
      all={all}
      flip={!release}
      copy={week ? copyName(state.week) : null}
      chips={chips || null}
      more={genre ? { shown: Math.min(shown, total, all.length), total, step: PAGE, loading: state.loadingMore, error: state.moreError, run: loadMore } : null}
      foot={genre && near.length > 0 && state.status === "ready" && (
        <section className="sec" aria-labelledby="h-near">
          <h2 id="h-near" className="mgh mgh--l">Géneros cercanos</h2>
          <GenreChips data={map.data} ids={near} className="chips" />
        </section>
      )}
    />
  );
}

function NewsPage({ lib, active, ...rest }) {
  const pc = usePc();
  const nav = useNav();
  const online = useOnline();
  const { show } = useListen();
  const state = useList("news", active);
  const { filter } = state.view;
  const latest = state.releases[0]?.date;
  useEffect(() => {
    if (active && latest) summary.markSeen("news", latest);
  }, [active, latest]);
  const groups = useMemo(
    () => releaseGroups(state.releases, filter),
    [state.releases, filter]
  );
  const open = useCallback(
    (r) => nav.open({ type: "release", id: r.id, name: r.title, title: r.title, artist: r.artist, kind: r.type, art: r.artwork_url }),
    [nav.open]
  );

  /* Las canciones de un lanzamiento se piden al reproducirlo: la primera
     arranca y las demas se suman mientras siga sonando esta lista. */
  const run = useRef(0);
  const start = async ({ mode, shuffle }) => {
    const mine = ++run.current;
    const source = sourceOf(TITLES.news);
    const shown = groups.flatMap((g) => g.items);
    let going = false;
    for (const r of (shuffle ? shuffleWith(shown, Math.random) : shown).slice(0, NEWS_PLAY_MAX)) {
      await lists.ensure(`release:${r.id}`);
      if (mine !== run.current || (going && engine.getState().source !== source)) return;
      const songs = lists.get(`release:${r.id}`).songs.filter((t) => !hiddenSongs.get().has(String(t.extra?.mbid || t.source_id)));
      const part = mode === "preview" ? songs.slice(0, 1) : songs;
      if (!part.length) continue;
      if (going) enqueueAll(part.map((t) => trackOf(t, lib, mode)));
      else going = playSongs(part, { at: 0, mode, source, lib, online, show });
    }
    if (!going && mine === run.current) show("No se pudieron cargar las canciones. Prueba otra vez en un momento.");
  };
  /* «Pasar avances» solo necesita saber que hay algo que pasar. */
  const some = useMemo(() => (state.releases.length ? [{ id: "news", song: {} }] : []), [state.releases]);

  return (
    <ListPage
      {...rest}
      active={active}
      lib={lib}
      title={TITLES.news}
      cover={<ListCover kind="news" />}
      meta={state.status === "ready" ? newsMeta(state) : state.status === "empty" ? "Sin canciones" : ""}
      desc={DESC.news}
      loading={state.status === "loading" || state.status === "building"}
      blank={blankOf("news", state, {})}
      groups={groups}
      all={some}
      flip
      tap={false}
      onStart={start}
      chips={{ label: "Tipo", options: TYPES, value: filter, onPick: (v) => lists.setView("news", { filter: v }) }}
      renderRow={(r, n, enter) => <ReleaseRow key={r.id} release={r} n={n} enter={enter} pc={pc} onOpen={open} />}
    />
  );
}

function ReplayPage({ lib, active, ready, ...rest }) {
  const plays = useHistory((s) => s.plays);
  const lasts = useHistory((s) => s.lasts);
  const loaded = useHistory((s) => s.ready);
  const hidden = useHidden();
  /* La lista de la semana queda fija: escuchar una no la quita. */
  const { rows } = useMemo(() => weekReplay({ plays, lasts }, lib.byKey), [plays, lasts, lib]);
  const all = useMemo(
    () => rows.filter((r) => !hidden.has(r.entry.key)).map((r) => entryItem(r, new Date())),
    [rows, hidden]
  );
  const loading = !all.length && (!ready || !loaded);
  return (
    <ListPage
      {...rest}
      active={active}
      lib={lib}
      title={TITLES.replay}
      cover={<ListCover kind="replay" />}
      meta={all.length ? replayMeta(all.length) : loading ? "" : "Sin canciones"}
      desc={DESC.replay}
      loading={loading}
      blank={!loading && !rows.length
        ? <Blank icon="MusicNotes" title="Aún no hay suficiente para esta lista" text="Aparece cuando hay diez canciones que escuchabas mucho y llevas más de dos meses sin poner."><GoGenres /></Blank>
        : null}
      groups={[{ title: null, items: all }]}
      all={all}
      tap={false}
    />
  );
}

export default function MadePage({ view, tab, active }) {
  const { model } = useListen();
  const { entries, byKey, savedById, ready } = model;
  const lib = useMemo(() => ({ entries, byKey, savedById }), [entries, byKey, savedById]);
  const props = { view, tab, active, lib };
  const View = view.type === "made" && view.id === "replay" ? ReplayPage
    : view.type === "made" && view.id === "news" ? NewsPage
      : listIdOf(view) ? SongsPage : null;
  if (!View) return <Blank icon="MusicNotes" title="Esta lista no existe"><GoGenres /></Blank>;
  return (
    <div className="listen">
      <View key={`${view.type}:${view.id}`} {...props} ready={ready} />
    </div>
  );
}
