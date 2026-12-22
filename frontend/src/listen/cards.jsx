import { cloneElement, useEffect, useMemo, useState } from "react";
import { keyUrl } from "../shared/api.js";
import { cx } from "../shared/ui.jsx";
import { toneClass, toneVars } from "../shared/cover.js";
import { Icon } from "./icons.jsx";
import { Bars, initial } from "./rows.jsx";
import { openNewList } from "./newList.js";
import { albumTone, artistSub, mosaicTones, plural, songs, toneOf } from "./home.js";
import { DOWNLOAD_FILTERS, albumSource, artistSource, rowArt, sameSource } from "./library.js";
import { useMore } from "./useMore.js";
import { useSaved } from "./saved.js";
import { membersOf, usePlaylists } from "./playlists.js";
import { useArtRecord } from "./art.js";
import { artSrc } from "./artLogic.js";
import { useEngine } from "../player/useEngine.js";
import { mosaicSources } from "./libraryView.js";
import "../shared/pinkPlay.css";

/* ---------------------------------------------------------------------------
   PIEZAS DEL INICIO DE ESCUCHAR

   Portada, mosaico y cabecera de seccion: lo que comparten las tarjetas del
   inicio, los resultados de busqueda y las paginas. La portada es el .jpg que
   el backend deja junto a la pista (`thumbKey`); sin el, o si falla al cargar,
   se dibuja un color de genero con una trama suave y la inicial. El color y la
   trama salen de un tono estable por nombre (shared/cover.js); el CSS lo
   pinta (home.css).
   ------------------------------------------------------------------------- */

/* Portadas distintas en orden de aparición, sin huecos. X37: con menos de
   cuatro se enseña solo la primera a tamaño completo; el mosaico de cuatro
   solo sale cuando hay cuatro distintas (varias canciones del mismo disco
   comparten portada y cuentan una vez). */
export const distinctCovers = (srcs) => [...new Set((srcs || []).filter(Boolean))];

/* La primera portada real de un grupo de canciones, o null. Una guardada sin
   archivo trae la portada de la fuente en `artworkUrl`: rowArt la resuelve. */
export const coverOf = (entries) => {
  const hit = entries.find((e) => e.thumbKey || e.artworkUrl);
  return hit ? rowArt(hit, keyUrl) : null;
};

/* `size` es el lado en px (lo lee el CSS con --s); `round` = artista. `target`
   es el id de cancion/album/artista: si tiene foto propia, gana a `src`. */
export function Cover({ tone, label, src, target, size, round, className, children }) {
  const [bad, setBad] = useState(false);
  const record = useArtRecord(target);
  const shown = artSrc(record, keyUrl) || src;
  useEffect(() => setBad(false), [shown]);
  /* Sin foto, una letra sobre un color plano se confunde con el esqueleto de
     carga. En su lugar va un patron de dos tonos sacado del mismo tono. */
  const generated = !(shown && !bad);
  return (
    <span
      className={cx("cv", toneClass(tone), round && "cv--round", className)}
      style={{ ...toneVars(tone), ...(size && { "--s": `${size}px` }) }}
    >
      {generated ? (
        <span className="cv__gen" aria-hidden="true" />
      ) : (
        <span aria-hidden="true">{initial(label)}</span>
      )}
      {shown && !bad && (
        <img
          className="cv__img"
          src={shown}
          alt=""
          loading="lazy"
          decoding="async"
          onError={() => setBad(true)}
        />
      )}
      {children}
    </span>
  );
}

/* La pista que suena sobre una portada: el ecualizador en una pastilla. */
export const NowBadge = ({ on }) => (
  <span className="cv__now">
    <Bars on={on} />
  </span>
);

/* Cuatro tonos en cuadricula 2x2. Si hay portadas reales se pintan encima;
   la primera portada de cada cancion, no un color inventado (U5). */
export function Mosaic({ tones, srcs = [], className, children }) {
  if (!tones.length && !srcs.length) {
    return (
      <span className={cx("mos mos--empty", className)} aria-hidden="true">
        <Icon name="MusicNotes" size="lg" />
        {children}
      </span>
    );
  }
  const cells = tones.length ? tones : srcs.map(() => null);
  return (
    <span className={cx("mos", className)} aria-hidden="true">
      {cells.map((tone, i) => (
        <span key={i} className={cx("cv", tone && toneClass(tone))} style={tone ? toneVars(tone) : undefined}>
          {srcs[i] && <img src={srcs[i]} alt="" loading="lazy" decoding="async" />}
        </span>
      ))}
      {children}
    </span>
  );
}

/* "Ver todo": se ve de 34 px y se toca en 44 (home.css). */
export const More = ({ onClick, label, text = "Ver todo" }) => (
  <button type="button" className="more" onClick={onClick} aria-label={label}>
    {text}
  </button>
);

/* Titulo de seccion con su "Ver todo". `id` enlaza la seccion con su titulo. */
export function SectionHead({ id, title, onAll, label, text }) {
  return (
    <div className="shead">
      <h2 id={id} className="sh2">
        {title}
      </h2>
      {onAll && <More onClick={onAll} label={label || `Ver todo: ${title}`} text={text} />}
    </div>
  );
}

/* Una tarjeta es UN boton: portada (o mosaico), titulo y subtitulo. La portada
   la arma quien llama (con su barra de progreso o su boton de reproducir como
   hijos). `round` = artista. `current` marca lo puesto, aunque este en pausa;
   quien no pasa `playing` lo da por sonando. */
export function Card({ cover, title, sub, round, current, playing = current, label, onClick }) {
  return (
    <button
      type="button"
      className={cx("card", round && "card--art", current && "is-current", playing && "is-playing")}
      aria-label={label}
      onClick={onClick}
    >
      {cover}
      <span className="card__t">{title}</span>
      {sub != null && <span className="card__s">{sub}</span>}
    </button>
  );
}

/* La tarjeta de un grupo (artista, album o lista), marcada si es lo que suena:
   `source` es el origen que ponen a la cola las fichas y los resultados al
   reproducirlo ("album:X"). Las barras van sobre su portada. */
function GroupCard({ source, cover, ...card }) {
  const current = useEngine((s) => sameSource(s.source, source));
  const playing = useEngine((s) => sameSource(s.source, source) && s.playing);
  return (
    <Card
      {...card}
      current={current}
      playing={playing}
      cover={cloneElement(cover, { children: current && <NowBadge on={playing} /> })}
    />
  );
}

/* Las tarjetas de artista, album y lista: las mismas en Inicio, Tu biblioteca,
   los resultados y las paginas "Ver todo". `sub` solo si la vista lo pide. */
export const ArtistCard = ({ g, ctx, sub }) => (
  <GroupCard
    source={artistSource(g.name)}
    round
    label={`Abrir artista ${g.name}`}
    onClick={() => ctx.open({ type: "artist", id: g.id, name: g.name })}
    cover={<Cover tone={toneOf(g.name)} label={g.name} src={coverOf(g.entries)} target={g.id} round />}
    title={g.name}
    sub={sub}
  />
);

export const AlbumCard = ({ g, ctx, sub = g.artist }) => (
  <GroupCard
    source={albumSource(g.artist, g.name)}
    label={`Abrir álbum ${g.name}, ${g.artist}`}
    onClick={() => ctx.open({ type: "album", id: g.id, name: g.name })}
    cover={<Cover tone={albumTone(g.artist, g.name)} label={g.name} src={coverOf(g.entries)} target={g.id} />}
    title={g.name}
    sub={sub}
  />
);

/* `sub` por defecto: cuantas canciones suyas siguen en la biblioteca. */
export function ListCard({ list, byKey, ctx, sub }) {
  const tones = useMemo(() => mosaicTones(list.keys, byKey), [list.keys, byKey]);
  const savedById = useSaved((s) => s.byId);
  const srcs = useMemo(
    () => list.is_folder ? [] : mosaicSources(list.keys, byKey, savedById, keyUrl),
    [list, byKey, savedById]
  );
  const count = useMemo(
    () => list.keys.filter((k) => byKey.has(k) || savedById.has(k)).length,
    [list.keys, byKey, savedById]
  );
  const members = usePlaylists((s) => membersOf(s.list, list).length);
  const text = list.is_folder
    ? plural(members, "lista", "listas")
    : songs(count);
  /* X37: una sola portada (`Cover`) hasta tener cuatro distintas. */
  const covers = distinctCovers(srcs);
  return (
    <GroupCard
      source={`list:${list.name}`}
      label={`${list.is_folder ? "Carpeta" : "Lista"} ${list.name}, ${text}`}
      onClick={() => ctx.open({ type: "list", id: list.id, name: list.name })}
      cover={
        list.cover_key
          ? <Cover tone={tones[0]} label={list.name} src={keyUrl(list.cover_key)} />
          : covers.length >= 4
            ? <Mosaic tones={tones} srcs={covers} />
            : covers[0]
              ? <Cover tone={tones[0]} label={list.name} src={covers[0]} />
              : <Mosaic tones={tones} srcs={srcs} />
      }
      title={list.name}
      sub={sub ? `${sub} · ${text}` : text}
    />
  );
}

/* Filtro de descargas de una lista de canciones: los mismos chips que los
   ordenes, con el activo senalado tambien para lectores de pantalla. */
export function DownloadChips({ filter, onChange }) {
  return (
    <div className="chips" role="group" aria-label="Mostrar">
      {DOWNLOAD_FILTERS.map(([id, label]) => (
        <button
          key={id}
          type="button"
          className={cx("chip", filter === id && "is-on")}
          aria-pressed={filter === id}
          onClick={() => onChange(id)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

/* Sin ninguna lista: la tarjeta que invita a crear la primera. */
export const NewListCard = ({ ctx }) => (
  <Card
    onClick={() => openNewList(null, ctx)}
    cover={
      <span className="cv card__add">
        <Icon name="Plus" size="xl" />
      </span>
    }
    title="Crear tu primera lista"
  />
);

/* Una tarjeta por elemento ({ kind, item }), de a 60 (useMore); un cambio de
   lista se resuelve con una `key` en quien la usa. `tag`: el subtitulo lleva el
   tipo ("Lista · 4 canciones"). */
export function Cards({ cards, byKey, ctx, tag }) {
  const [shown, more] = useMore(cards.length);
  return (
    <>
      {cards.slice(0, shown).map(({ kind, item }) =>
        kind === "list" ? (
          <ListCard key={item.id} list={item} byKey={byKey} ctx={ctx} sub={tag && "Lista"} />
        ) : kind === "artist" ? (
          <ArtistCard
            key={item.id}
            g={item}
            ctx={ctx}
            sub={artistSub(item, tag)}
          />
        ) : (
          <AlbumCard key={item.id} g={item} ctx={ctx} sub={tag ? `Álbum · ${item.artist}` : undefined} />
        )
      )}
      {more && <div ref={more} className="sentinel" />}
    </>
  );
}

/* Todas tus canciones: cuantas hay y donde estan, y cuantas se comprobaron
   (`check`, de checkedSummary: vacio si ninguna). El cuerpo abre la pagina
   (`onOpen`); el boton rosa las reproduce y uno suave las baraja, en el orden de la
   cabecera de PC (F16). */
export function AllSongs({ n, storage, check, onOpen, onPlay, onShuffle }) {
  const body = (
    <>
      <b className="num">{n}</b>
      <span>Todas tus canciones</span>
      <small>
        En {storage}
        {check && ` · ${check}`}
      </small>
    </>
  );
  return (
    <div className="allsongs">
      {onOpen ? (
        <button type="button" className="allsongs__main" onClick={onOpen}>
          {body}
        </button>
      ) : (
        <div className="allsongs__main">{body}</div>
      )}
      <button type="button" className="cbtn cbtn--soft allsongs__alt" aria-label="Reproducir en aleatorio" onClick={onShuffle}>
        <Icon name="Shuffle" size="lg" />
      </button>
      <button type="button" className="pk" aria-label="Reproducir todo" onClick={onPlay}>
        <Icon name="Play" weight="fill" size="lg" />
      </button>
    </div>
  );
}

/* Telefono: carrusel horizontal. Escritorio (`grid`): rejilla de cinco; los
   artistas, de seis (`wide`). */
export const Shelf = ({ grid, wide, children }) => (
  <div className={grid ? cx("grid", wide && "grid--6") : "shelf"}>{children}</div>
);

/* Progreso de "Seguir escuchando" sobre la portada: solo transform. */
export const Prog = ({ p }) => (
  <span className="pbar">
    <i style={{ transform: `scaleX(${p})` }} />
  </span>
);

/* Boton rosa que aparece sobre la portada con el raton (solo escritorio). */
export const PlayOverlay = () => (
  <span className="po" aria-hidden="true">
    <Icon name="Play" weight="fill" size="lg" />
  </span>
);
