import { Fragment, useMemo, useState } from "react";
import { cx } from "../shared/ui.jsx";
import { usePc } from "../shared/viewport.js";
import { useNav } from "../app/useNav.js";
import { useEngine } from "../player/useEngine.js";
import { Icon } from "./icons.jsx";
import { Bars } from "./rows.jsx";
import { AlbumCard, AllSongs, ArtistCard, Cards, Cover, NewListCard, SectionHead, Shelf, coverOf } from "./cards.jsx";
import { albumTone, artistSub, libraryCounts, libraryGrid, mosaicTones, plural, songs, toggleFilter, toneOf, topArtists } from "./home.js";
import { albumSource, artistSource, sameSource } from "./library.js";
import { openNewList } from "./newList.js";
import { useMore } from "./useMore.js";
import { libraryView, viewOf, withView, foldersOf, looseOf } from "./libraryView.js";
import { membersOf, playlists, usePlaylists } from "./playlists.js";
import { useSaved } from "./saved.js";
import { ListMosaic, NameField } from "./PlaylistPicker.jsx";
import { FolderRow, ViewSwitch } from "./PlaylistTools.jsx";
import ImportPromo from "../import/ImportPromo.jsx";
import MadeSlot from "../made/MadeSlot.jsx";
import "../shared/chips.css";
import "./home.css";
import "./libraryTools.css";

/* ---------------------------------------------------------------------------
   TU BIBLIOTECA (consulta vacia)

   Telefono: la tarjeta de Todas tus canciones, cuatro cifras, los estantes y
   ahora tambien vista lista/cuadrícula y una fila de carpetas. En lista, los
   estantes van en filas. Escritorio:
   cifras, filtros y rejilla; la vista se recuerda por pestaña. Lo que suena
   lleva el acento rosa y las barras del ecualizador, igual que en Inicio.
   ------------------------------------------------------------------------- */

const PHONE_SHELF = 12;
const FILTERS = [
  ["all", "Todo"],
  ["lists", "Listas"],
  ["artists", "Artistas"],
  ["albums", "Álbumes"],
];

const Tile = ({ n, icon, label, onClick }) => (
  <button type="button" className="tile" onClick={onClick}>
    {icon ? <Icon name={icon} size="lg" /> : <b className="num">{n}</b>}
    <span>{label}</span>
  </button>
);

/* Fila densa de la vista de lista: portada de 48 px, nombre y subtitulo.
   `source` es el origen de la cola al reproducirlo: si es lo puesto, la fila va
   en rosa con las barras (quietas en pausa), como las tarjetas. */
function Row({ cover, name, sub, source, onClick }) {
  const current = useEngine((s) => sameSource(s.source, source));
  const playing = useEngine((s) => sameSource(s.source, source) && s.playing);
  return (
    <button type="button" className={cx("lrow", current && "lrow--playing")}
      aria-label={`Abrir ${name}, ${sub}`} onClick={onClick}>
      <span className="lrow__cv">{cover}</span>
      <span className="lrow__tx">
        <span className="lrow__t">{name}</span>
        <span className="lrow__s">{sub}</span>
      </span>
      {current && <Bars on={playing} />}
      <span className="lrow__more" aria-hidden="true"><Icon name="CaretRight" size="md" /></span>
    </button>
  );
}

/* Sin ninguna lista: la fila que invita a crear la primera, como NewListCard. */
const NEW_LIST = { kind: "list", item: { id: "new-list", create: true } };
const NewListRow = ({ ctx }) => (
  <button type="button" className="lrow lrow--new" onClick={() => openNewList(null, ctx)}>
    <span className="lrow__cv"><Icon name="Plus" size="lg" /></span>
    <span className="lrow__tx"><span className="lrow__t">Crear tu primera lista</span></span>
  </button>
);

function LibraryRow({ list, byKey, savedById, ctx }) {
  const total = list.keys.filter((k) => byKey.has(k) || savedById.has(k)).length;
  const members = usePlaylists((s) => membersOf(s.list, list).length);
  const sub = list.is_folder
    ? `Carpeta · ${plural(members, "lista", "listas")}`
    : `Lista · ${songs(total)}`;
  return (
    <Row name={list.name} sub={sub} source={list.is_folder ? null : `list:${list.name}`}
      onClick={() => ctx.open({ type: "list", id: list.id, name: list.name })}
      cover={list.is_folder
        ? <span className="cv" aria-hidden="true"><Icon name="Folder" weight="fill" size="lg" /></span>
        : <ListMosaic p={list} byKey={byKey} tones={mosaicTones(list.keys, byKey)} />} />
  );
}

const TITLES = { list: "Listas", artist: "Artistas", album: "Álbumes" };
const asCards = (kind, items) => items.map((item) => ({ kind, item }));

/* Los mismos { kind, item } que la cuadricula, en filas y de a 60. `heads`:
   un titulo al empezar cada tipo. */
function Rows({ cards, model, savedById, ctx, heads }) {
  const [shown, more] = useMore(cards.length);
  return (
    <div className="lrows">
      {cards.slice(0, shown).map(({ kind, item }, i) => {
        const artist = kind === "artist";
        return (
          <Fragment key={item.id}>
            {heads && kind !== cards[i - 1]?.kind && <SectionHead title={TITLES[kind]} />}
            {item.create ? (
              <NewListRow ctx={ctx} />
            ) : kind === "list" ? (
              <LibraryRow list={item} byKey={model.byKey} savedById={savedById} ctx={ctx} />
            ) : (
              <Row name={item.name}
                sub={artist ? artistSub(item, true) : `Álbum · ${item.artist}`}
                source={artist ? artistSource(item.name) : albumSource(item.artist, item.name)}
                onClick={() => ctx.open({ type: kind, id: item.id, name: item.name })}
                cover={<Cover size={48} round={artist} label={item.name} target={item.id}
                  tone={artist ? toneOf(item.name) : albumTone(item.artist, item.name)}
                  src={coverOf(item.entries)} />} />
            )}
          </Fragment>
        );
      })}
      {more && <div ref={more} className="sentinel" />}
    </div>
  );
}

export default function LibraryHome({ model, ctx }) {
  const pc = usePc();
  const nav = useNav();
  const tab = nav?.tab || "listen";
  const { index, lists, listsReady } = model;
  const savedById = useSaved((s) => s.byId);
  const [filter, setFilter] = useState("all");
  const [map, setMap] = libraryView.use();
  const view = viewOf(map, tab, pc ? "grid" : "list");
  const setView = (next) => setMap(withView(map, tab, next));
  const [naming, setNaming] = useState(false);
  const count = libraryCounts(index, lists);
  const open = (what) => () => ctx.open({ type: "all", what });

  const allSongs = (
    <AllSongs
      n={count.songs}
      storage={model.storage}
      check={model.check}
      onOpen={() => ctx.open({ type: "library", sort: "recent" })}
      onPlay={() => ctx.playGroup(model.entries, false, "library:")}
      onShuffle={() => ctx.playGroup(model.entries, true, "library:")}
    />
  );
  /* En el telefono, esta rejilla es la de "Tus listas". */
  const kind = pc ? filter : "lists";
  const cards = useMemo(() => libraryGrid(index, looseOf(lists), kind), [index, lists, kind]);
  const artists = useMemo(() => topArtists(index.artists, PHONE_SHELF), [index]);
  const folders = useMemo(() => foldersOf(lists), [lists]);
  const nLists = listsReady ? count.lists - folders.length : "–";
  const albums = index.albums.slice(0, PHONE_SHELF);
  const newFolder = (name) => {
    const id = playlists.createFolder(name);
    setNaming(false);
    /* Si el servidor no la crea, el aviso lo pone el almacen. */
    if (id) playlists.settled(id).then((ok) => ok && ctx.show(`Carpeta «${name}» creada`));
  };

  const folderRow = (
    <FolderRow folders={folders} onOpen={(f) => ctx.open({ type: "list", id: f.id, name: f.name })}
      onNew={() => setNaming(true)} />
  );
  const folderField = naming && (
    <NameField label="Nombre de la nueva carpeta" placeholder="Nombre de la carpeta" submit="Crear"
      onSubmit={newFolder} onCancel={() => setNaming(false)} />
  );

  const carpetasHead = () => (
    <div className="shead">
      <h2 className="sh2">Carpetas</h2>
      <ViewSwitch view={view} onChange={setView} />
    </div>
  );

  const list = view === "list";
  const rows = (of, heads) => (
    <Rows key={kind} cards={of} model={model} savedById={savedById} ctx={ctx} heads={heads} />
  );
  /* Las carpetas abren las filas; en la cuadricula van arriba, en su fila. */
  const none = listsReady && !lists.some((l) => !l.is_folder);
  const items = list ? (
    rows(kind === "all" || kind === "lists"
      ? [...asCards("list", folders), ...(none ? [NEW_LIST] : []), ...cards]
      : cards, kind === "all")
  ) : (
    <div className={pc ? "grid grid--6" : "grid"}>
      {(kind === "lists" || kind === "all") && none && <NewListCard ctx={ctx} />}
      <Cards key={filter} cards={cards} byKey={model.byKey} ctx={ctx} tag />
    </div>
  );

  if (pc) {
    return (
      <div className="lhome">
        <ImportPromo songs={count.songs} />
        <div className="tiles">
          {allSongs}
          <Tile icon="ChartBar" label="Lo que más escuchas" onClick={open("top")} />
          <Tile icon="Clock" label="Añadido hace poco" onClick={open("recent")} />
        </div>
        <MadeSlot tab="library" />
        {carpetasHead()}
        {folderRow}
        {folderField}
        <div className="chips" role="group" aria-label="Qué mostrar">
          {FILTERS.map(([id, label]) => (
            <button key={id} type="button"
              className={cx("chip", filter === id && "is-on")}
              aria-pressed={filter === id}
              onClick={() => setFilter((cur) => toggleFilter(cur, id))}>
              {label}
              {id !== "all" && (
                <span className="chip__n">
                  {{ lists: nLists, artists: count.artists, albums: count.albums }[id]}
                </span>
              )}
            </button>
          ))}
        </div>
        {items}
      </div>
    );
  }

  return (
    <div className="lhome">
      <ImportPromo songs={count.songs} />
      {allSongs}
      <div className="tiles">
        <Tile n={nLists} label="Listas" onClick={open("lists")} />
        <Tile n={count.albums} label="Álbumes" onClick={open("albums")} />
        <Tile n={count.artists} label="Artistas" onClick={open("artists")} />
        <Tile icon="ChartBar" label="Lo que más escuchas" onClick={open("top")} />
      </div>
      <MadeSlot tab="library" />
      {carpetasHead()}
      {folderRow}
      {folderField}
      {listsReady && (
        <section className="sec" aria-labelledby="l-lis">
          <SectionHead id="l-lis" title="Tus listas" onAll={open("lists")} label="Ver todas tus listas" />
          {items}
        </section>
      )}
      {artists.length > 0 && (
        <section className="sec" aria-labelledby="l-art">
          <SectionHead id="l-art" title="Artistas" onAll={open("artists")} label="Ver todos los artistas" />
          {list ? rows(asCards("artist", artists)) : (
            <Shelf>
              {artists.map((g) => <ArtistCard key={g.id} g={g} ctx={ctx} />)}
            </Shelf>
          )}
        </section>
      )}
      {count.albums > 0 && (
        <section className="sec" aria-labelledby="l-alb">
          <SectionHead id="l-alb" title="Álbumes" onAll={open("albums")} label="Ver todos los álbumes" />
          {list ? rows(asCards("album", albums)) : (
            <Shelf>
              {albums.map((g) => <AlbumCard key={g.id} g={g} ctx={ctx} />)}
            </Shelf>
          )}
        </section>
      )}
    </div>
  );
}

