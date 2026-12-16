import { API } from "../shared/api.js";
import { normalize } from "./map.js";

/* ---------------------------------------------------------------------------
   MUESTRAS DE UN GENERO

   El mapa no trae canciones: la muestra sale de /api/genre-samples, que usa
   la lista de exitos del genero de iTunes (o artistas de esa etiqueta para los
   generos de nicho) y devuelve previews de 30 s. El reparto por artista se
   mantiene, y como red de seguridad se descartan las canciones que solo
   repiten el nombre del genero cuando su genero de iTunes no coincide.
   ------------------------------------------------------------------------- */

export const SAMPLE_COUNT = 10;
const SEARCH_LIMIT = 25;

/* El genero de iTunes viaja en `extra.genre` (backend/app/sources.py). Se
   ordenan primero los del genero pedido y se completa con el resto, sin perder
   el reparto por artista de siempre. */
const ROCK_KIN = /\b(?:rock|alternative|metal|punk|grunge|indie|emo|ska|hardcore)\b/i;

/* Alias de genero de iTunes: los mismos grupos que GENRE_IDS del backend
   (Reggaeton y Urbano latino son el mismo id). */
const ALIAS_OF = new Map(
  "hip hop;hip hop rap;rap|electronic;electronica;edm|r and b;r and b soul;rnb;rhythm and blues;soul|alternative;alternative rock;indie|reggaeton;urbano latino;latin urban|rock y alternativo;rock en espanol|metal;heavy metal|k pop;kpop|j pop;jpop"
    .split("|")
    .flatMap((group) => group.split(";").map((key) => [key, group]))
);

/* Texto de comparacion: plegado y con la puntuacion como separador, para que
   "Hip-Hop" y "hip hop" sean lo mismo y "Popcorn" no cuente como "Pop". */
function plain(text) {
  return normalize(text)
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function isGenre(t, genre) {
  const want = plain(genre);
  const got = plain(t?.extra?.genre || t?.genre);
  if (!want || !got) return false;
  if (got === want || got.includes(want) || want.includes(got)) return true;
  const alias = ALIAS_OF.get(want);
  if (alias && alias === ALIAS_OF.get(got)) return true;
  return want === "rock" && ROCK_KIN.test(got);
}

/* True si el titulo es el genero o lo contiene como palabra suelta. */
function repeatsGenre(title, genre) {
  const t = plain(title);
  const g = plain(genre);
  if (!t || !g) return false;
  return t === g || t.startsWith(`${g} `) || t.endsWith(` ${g}`)
    || t.includes(` ${g} `);
}

/* Una cancion que solo dice el nombre del genero y que iTunes cataloga en
   OTRO genero no es una muestra del genero: es el falso positivo de la
   busqueda por texto. */
function isGenreTitleFalsePositive(t, genre) {
  return repeatsGenre(t?.title, genre) && !isGenre(t, genre);
}

/* Resultados de /api/genre-samples (o /api/search) -> pistas del motor, una
   por artista primero y el resto despues, sin repetir preview. `metaOf(track)`
   cambia la segunda linea (por defecto "artista · avance de <genero>"). Solo
   las muestras de genero descartan el falso positivo del titulo: en las de un
   artista, que el titulo lo nombre no dice nada del genero. */
export function pickSamples(results, genre, n = SAMPLE_COUNT, metaOf,
                            { dropGenreTitles = true } = {}) {
  const seen = new Set();
  const artists = new Set();
  const first = [];
  const rest = [];
  for (const t of Array.isArray(results) ? results : []) {
    const url = t?.preview_url;
    if (typeof url !== "string" || !url || seen.has(url)) continue;
    if (dropGenreTitles && isGenreTitleFalsePositive(t, genre)) continue;
    seen.add(url);
    const artist = (t.artist || "").trim().toLowerCase();
    (artist && artists.has(artist) ? rest : first).push(t);
    if (artist) artists.add(artist);
  }
  const wanted = (list) => list.filter((t) => isGenre(t, genre));
  const others = (list) => list.filter((t) => !isGenre(t, genre));
  const ordered = [
    ...wanted(first), ...wanted(rest), ...others(first), ...others(rest),
  ];
  return ordered.slice(0, Math.max(0, n)).map((t) => ({
    key: `preview:${t.preview_url}`,
    src: t.preview_url,
    title: t.title || "sin título",
    label: `el avance de ${t.title || "este resultado"}`,
    meta: metaOf ? metaOf(t) : `${t.artist || "artista desconocido"} · avance de ${genre}`,
    duration: 30,
    artwork: t.artwork_url,
    kind: "preview",
    result: t,
  }));
}

/* Muestra de UN artista: la busqueda es por texto y trae tambien canciones de
   otros que se llaman parecido o lo nombran. Se queda con las del artista cuyo
   nombre, sin acentos ni mayusculas, es el mismo; si ninguna lo es, con todo
   lo que llego (mejor una muestra aproximada que ninguna). */
export function pickArtistSamples(results, artist, n = SAMPLE_COUNT) {
  const list = Array.isArray(results) ? results : [];
  const want = normalize(artist);
  const same = list.filter((t) => normalize(t?.artist) === want);
  return pickSamples(same.length ? same : list, artist, n,
    (t) => `${t.artist || artist} · avance`, { dropGenreTitles: false });
}

/* Una peticion por genero/artista y sesion: volver a pedir la muestra no
   repite la red. */
const cache = new Map();

function search(key, url, name, pick, fetchFn) {
  if (!cache.has(key)) {
    const request = fetchFn(url)
      .then(async (r) => {
        if (!r.ok) throw new Error(`search: HTTP ${r.status}`);
        const d = await r.json();
        return pick(d.results, name, d.source);
      })
      .catch((e) => {
        /* Un fallo no se guarda: el siguiente intento vuelve a la red. */
        cache.delete(key);
        throw e;
      });
    cache.set(key, request);
  }
  return cache.get(key);
}

export function fetchSamples(genre, { fetchFn = (...a) => fetch(...a) } = {}) {
  const name = String(genre || "").trim();
  if (!name) return Promise.resolve([]);
  const params = new URLSearchParams({ genre: name, limit: String(SEARCH_LIMIT) });
  return search(`genre:${name}`, `${API}/genre-samples?${params}`, name,
    (results, genre, source) => pickSamples(results, genre, SAMPLE_COUNT, undefined, {
      /* Red de seguridad: la lista de éxitos y los artistas ya vienen filtrados. */
      dropGenreTitles: source !== "itunes-chart" && source !== "musicbrainz-artists",
    }), fetchFn);
}

export function fetchArtistSamples(artist, { fetchFn = (...a) => fetch(...a) } = {}) {
  const name = String(artist || "").trim();
  if (!name) return Promise.resolve([]);
  const params = new URLSearchParams({ q: name, source: "itunes", limit: String(SEARCH_LIMIT) });
  return search(`artist:${name}`, `${API}/search?${params}`, name,
    (results, artist) => pickArtistSamples(results, artist), fetchFn);
}
