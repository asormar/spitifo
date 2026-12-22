import { matcher } from "./match.js";
import { ownedOf } from "./tracks.js";
import { madeId } from "./owned.js";
import { rowArt } from "../listen/library.js";
import { keyUrl } from "../shared/api.js";
import { lastTime } from "./dates.js";

/* Lo que pinta una fila. `own`: tu copia, si la tienes (entonces nunca dice
   «Solo 30 s»). */
export function songItem(song, lib, memory = matcher) {
  const own = ownedOf(song, lib);
  return {
    id: madeId(song),
    song,
    own,
    title: song.title || "sin título",
    artist: song.artist || "Artista desconocido",
    album: song.album || "",
    art: song.artwork_url || null,
    dur: song.duration_s,
    only30: !own && memory.stateOf(song) === "none",
  };
}

export const entryItem = ({ entry, last }, now) => ({
  id: entry.key,
  own: entry,
  entry,
  track: { key: entry.key, sid: entry.sid, kind: "library", title: entry.title },
  title: entry.title,
  artist: entry.artist,
  album: entry.album || "",
  art: rowArt(entry, keyUrl, true),
  dur: entry.duration,
  why: lastTime(last, now),
});

/* La seleccion con Mayus: todo lo que hay entre la ultima marcada y esta. */
export function pickRange(ids, picked, from, to) {
  const [a, b] = [ids.indexOf(from), ids.indexOf(to)].sort((x, y) => x - y);
  return a < 0 ? new Set(picked).add(to) : new Set([...picked, ...ids.slice(a, b + 1)]);
}
