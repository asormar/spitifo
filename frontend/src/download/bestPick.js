import { fold } from "../listen/library.js";

/* ---------------------------------------------------------------------------
   MEJOR RESULTADO (pura, sin React ni DOM)

   Se puntua la primera pagina: titulo exacto > artista exacto > difuso. Antes
   solo se armaba la tarjeta cuando el texto nombraba por entero al primer
   artista, asi que buscar el titulo de una cancion no daba tarjeta y los demas
   modos se quedaban sin estantes. Ahora gana el tipo que de verdad coincidio.

   Una sola palabra casi siempre es tambien el titulo de alguna cancion
   («Mozart», «Queen»), asi que el primer artista gana si lo escrito esta en su
   nombre y tiene obra a la vista, o es un compositor (sus obras salen a nombre
   de quien las interpreta), o la primera cancion no se llama asi («camaron»).
   ------------------------------------------------------------------------- */

const same = (a, b) => Boolean(a && b && fold(a) === fold(b));

const words = (v) => fold(v || "").match(/[\p{L}\p{N}]+/gu) || [];

/* El titulo sin la coletilla: «Creep (Remastered)», «Hello - Single». */
const bare = (v) => String(v || "").replace(/\s*([([]| - ).*$/, "");

const CLASSICAL = /^(classical|cl[aá]sica)/i;

const asArray = (x) => (Array.isArray(x) ? x.filter(Boolean) : []);

const songOf = (t) => ({
  kind: "song",
  item: t,
  title: t.title || "sin título",
  sub: [t.artist, t.album].filter(Boolean).join(" · "),
  artwork_url: t.artwork_url || null,
});

const artistOf = (a) => ({
  kind: "artist",
  item: a,
  title: a.name || "sin artista",
  sub: a.genre || "",
  artwork_url: a.artwork_url || null,
});

const albumOf = (a) => ({
  kind: "album",
  item: a,
  title: a.title || "sin álbum",
  sub: a.artist || "",
  artwork_url: a.artwork_url || null,
});

export function pickBest({ artists = [], albums = [], results = [], query = "" } = {}) {
  const q = String(query ?? "").trim();
  if (!q) return null;
  const songs = asArray(results);
  const ars = asArray(artists);
  const abs = asArray(albums);

  const asked = words(q);
  const named = (name) => {
    const has = words(name);
    return asked.length > 0 && asked.every((w) => has.includes(w));
  };
  const top = ars[0];
  if (top && named(top.name)) {
    const works = [...songs, ...abs].filter((x) => same(x.artist, top.name)).length;
    if (works > 1 || CLASSICAL.test(top.genre || "") || !same(q, bare(songs[0]?.title))) return artistOf(top);
  }

  const exactSong = songs.find((t) => same(q, t.title));
  if (exactSong) return songOf(exactSong);

  /* «rosalia despecha»: el titulo entero y, con lo que sobra, su artista. */
  const both = songs.find((t) => {
    const title = words(t.title);
    const rest = asked.filter((w) => !title.includes(w));
    return title.length > 0 && rest.length > 0 && rest.length < asked.length
      && title.every((w) => asked.includes(w)) && rest.every((w) => words(t.artist).includes(w));
  });
  if (both) return songOf(both);

  const exactArtist = ars.find((a) => same(q, a.name));
  if (exactArtist) return artistOf(exactArtist);

  const exactAlbum = abs.find((a) => same(q, a.title));
  if (exactAlbum) return albumOf(exactAlbum);

  /* Difuso acotado: empieza por lo escrito. El orden de las listas ya es el
     ranking de iTunes, asi que no se reordena. */
  const key = fold(q);
  const starts = (v) => fold(v).startsWith(key);
  const fuzzySong = songs.find((t) => starts(t.title) || starts(t.artist));
  if (fuzzySong) return songOf(fuzzySong);

  const fuzzyArtist = ars.find((a) => starts(a.name));
  if (fuzzyArtist) return artistOf(fuzzyArtist);

  const fuzzyAlbum = abs.find((a) => starts(a.title));
  return fuzzyAlbum ? albumOf(fuzzyAlbum) : null;
}
