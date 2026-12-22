import { songs as songCount, plural } from "../listen/home.js";
import { changesOn, checkedOn, longDay, nextMonday, parseDay } from "./dates.js";

/* Los textos de cabecera de cada lista. Puro. */

export const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : "");
/* «2.216»: con punto tambien en los de cuatro cifras. */
export const thousands = (n) => String(n).replace(/\B(?=(\d{3})+$)/g, ".");

export const TYPE = { single: "Sencillo", ep: "EP", album: "Álbum" };

export const TITLES = {
  weekly: "Descubrimiento semanal",
  previous: "Descubrimiento semanal",
  news: "Novedades de tus artistas",
  replay: "Vuelve a escucharlas",
};
export const DESC = {
  weekly: "Artistas que no tienes, elegidos por parecerse a los que más escuchas.",
  previous: "Artistas que no tienes, elegidos por parecerse a los que más escuchas.",
  news: "Lo último de los artistas que sigues o escuchas, con su fecha de salida.",
  replay: "Canciones que escuchabas mucho y llevas más de dos meses sin poner.",
};

/* La lista del almacen (made/lists.js) de cada pagina. */
export const listIdOf = (view) =>
  view.type === "genre" ? `genre:${view.id}`
    : view.type === "release" ? `release:${view.id}`
      : { weekly: "weekly:current", previous: "weekly:previous", news: "news" }[view.id] ?? null;

export const sourceOf = (title) => `made:${title}`;

export function genreMeta({ songs, more, total }) {
  if (more) return songCount(Math.max(total, songs.length));
  return `${songCount(songs.length)} de ${plural(new Set(songs.map((t) => t.artist)).size, "artista", "artistas")}`;
}

export function weeklyMeta(state, previous) {
  const n = songCount(state.songs.length);
  if (previous) {
    const d = parseDay(state.week);
    return d ? `${n} · semana del ${longDay(d)}` : n;
  }
  const d = parseDay(state.next);
  return d ? `${n} · ${changesOn(d)}` : n;
}

export function newsMeta({ releases, checkedAt }, now = new Date()) {
  return [plural(releases.length, "lanzamiento", "lanzamientos"), checkedOn(checkedAt, now)].filter(Boolean).join(" · ");
}

export const replayMeta = (n, now = new Date()) => `${n} canciones tuyas · ${changesOn(nextMonday(now))}`;

export const releaseMeta = (view, songs) => {
  const artist = view.artist || songs[0]?.artist;
  const head = [TYPE[view.kind], artist].filter(Boolean).join(" de ");
  return [head, songs.length ? songCount(songs.length) : ""].filter(Boolean).join(" · ");
};

/* El nombre de la copia: el de la semana, no el de hoy. */
export const copyName = (week) => {
  const d = parseDay(week);
  return d ? `Descubrimiento del ${longDay(d)}` : "Descubrimiento semanal";
};
