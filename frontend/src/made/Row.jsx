import { memo } from "react";
import { cx } from "../shared/ui.jsx";
import { clock } from "../shared/format.js";
import { coverTone } from "../shared/cover.js";
import { useEngine } from "../player/useEngine.js";
import { Bars } from "../listen/rows.jsx";
import { Cover } from "../listen/cards.jsx";
import SaveHeart from "../listen/SaveHeart.jsx";
import { Icon } from "../discover/icons.jsx";
import { TYPE } from "./meta.js";
import { parseDay, shortDay } from "./dates.js";

/* ---------------------------------------------------------------------------
   FILAS DE LAS LISTAS

   `item` lo arma la pagina (made/items.js) y vale para una cancion del catalogo
   y para una de tu biblioteca. La fila pregunta al motor con booleanos, como
   SongRow: solo se repinta la que suena. `act(que, item, evento)` es estable.
   ------------------------------------------------------------------------- */

export const isPlaying = (item, track) => Boolean(track) && (
  track.mid === item.id
  || Boolean(item.own && (track.key === item.own.key || (item.own.sid && track.sid === item.own.sid)))
);

export const Row = memo(function Row({ item, n, enter, pc, selecting, selected, off, act }) {
  const { title, artist, why } = item;
  const current = useEngine((s) => isPlaying(item, s.track));
  const playing = useEngine((s) => s.playing && isPlaying(item, s.track));
  const loading = useEngine((s) => s.buffering && isPlaying(item, s.track) && s.time < 1);
  const preview = useEngine((s) => s.track?.kind === "preview" && isPlaying(item, s.track));
  const only30 = item.only30;
  const pick = (e) => act("check", item, e);
  const menu = (e, point) => {
    e.preventDefault();
    act("menu", item, e, point);
  };
  const check = (pc || selecting) && (
    <button type="button" className="mrow__ckb" role="checkbox" aria-checked={selected} aria-label={`Elegir ${title}`} onClick={pick}>
      {pc && <span className="mrow__n">{current ? <Bars on={playing} /> : n}</span>}
      <span className="mrow__ck"><Icon name="Check" weight="bold" size="sm" /></span>
    </button>
  );
  return (
    <div
      className={cx("mrow", enter != null && "is-in", selected && "is-sel", selecting && "is-picking", current && "is-current", off && "is-off")}
      style={enter != null ? { "--i": enter } : undefined}
      onContextMenu={selecting ? undefined : (e) => menu(e, { x: e.clientX, y: e.clientY })}
    >
      {check}
      <button
        type="button"
        className="mrow__main"
        aria-label={`${selecting ? "Elegir" : playing ? "Pausar" : "Reproducir"} ${title}, ${artist}`}
        aria-disabled={off && !selecting ? "true" : undefined}
        onClick={selecting ? pick : (e) => act("play", item, e)}
      >
        <Cover size={48} tone={coverTone(artist, item.album)} label={artist} src={item.art} />
        <span className="mrow__txt">
          <b>{title}</b>
          <span className="mrow__s">
            {loading ? (
              <>
                <Icon name="CircleNotch" weight="bold" size="sm" className="mspin" />
                <span>{preview ? "Cargando el avance…" : "Buscando la canción entera…"}</span>
              </>
            ) : (
              <>
                {!pc && current && <Bars on={playing} />}
                {only30 && <span className="mtag">Solo 30 s</span>}
                <span>{artist}{!pc && why && ` · ${why}`}</span>
              </>
            )}
          </span>
        </span>
        {pc && <span className="mrow__c">{why || item.album}</span>}
        {pc && <span className="mrow__c mrow__d">{only30 ? "0:30" : item.dur ? clock(Math.round(item.dur)) : ""}</span>}
      </button>
      {!(selecting && !pc) && (
        <>
          {item.song ? <SaveHeart t={item.song} size="lg" /> : <SaveHeart track={item.track} size="lg" />}
          <button type="button" className="mib" aria-label={`Más opciones: ${title}`} aria-haspopup="menu" onClick={(e) => menu(e)}>
            <Icon name="DotsThree" size="lg" />
          </button>
        </>
      )}
    </div>
  );
});

/* Un lanzamiento: abre sus canciones. */
export const ReleaseRow = memo(function ReleaseRow({ release: r, n, enter, pc, onOpen }) {
  return (
    <div className={cx("mrow", enter != null && "is-in")} style={enter != null ? { "--i": enter } : undefined}>
      <button type="button" className="mrow__main" onClick={() => onOpen(r)}>
        {pc && <span className="mrow__n">{n}</span>}
        <Cover size={48} tone={coverTone(r.artist, r.title)} label={r.artist} src={r.artwork_url} />
        <span className="mrow__txt">
          <b>{r.title}</b>
          <span className="mrow__s">
            <span>{[r.artist, TYPE[r.type], shortDay(parseDay(r.date))].filter(Boolean).join(" · ")}</span>
          </span>
        </span>
        {pc && <span className="mrow__c">{r.tracks > 1 ? `${r.tracks} canciones` : ""}</span>}
        <Icon name="CaretRight" size="md" className="mrow__go" />
      </button>
    </div>
  );
});
