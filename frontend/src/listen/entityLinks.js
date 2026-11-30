import { albumId, artistId, fold } from "./library.js";
import { API } from "../shared/api.js";

/* ---------------------------------------------------------------------------
   UN DESTINO POR ENTIDAD (fase 14)

   Los ids son los mismos que usan groupArtists/groupAlbums al construir el
   indice: un nombre resuelve a una sola pagina, venga del menu ⋯, de los
   metadatos de una fila, de una ficha de album o de "Ahora suena".
   ------------------------------------------------------------------------- */

export function artistView(name, entries = []) {
  if (typeof name !== "string" || !name.trim()) return null;
  const local = entries.some((e) => fold(e.artist) === fold(name));
  if (!local) return null;
  return { type: "artist", id: artistId({ artist: name }), name };
}

export function albumView(artist, album) {
  if (!album) return null;
  return { type: "album", id: albumId({ artist, album }), name: album, artist };
}

/* Los generos de un artista de la biblioteca, de mas a menos peso:
   [{ name, share }]. La misma fuente que los de las recomendaciones, sin red
   en el servidor. Ante cualquier fallo, []. */
export async function fetchArtistGenres(name, fetcher = (url) => fetch(url)) {
  try {
    const r = await fetcher(`${API}/artist/genres?name=${encodeURIComponent(name)}`);
    const data = await r.json();
    return r.ok && Array.isArray(data.genres) ? data.genres : [];
  } catch {
    return [];
  }
}

/* Los artistas relacionados salen de las recomendaciones que ya hay y solo
   entran si comparten genero con el artista (`genres`, el de mas peso
   primero): el primero compartido es el motivo. Delante, los que se
   recomiendan por el (`because`); luego, mas generos comunes y mas peso. */
export function relatedArtists(name, genres = [], artists = [], limit = 6) {
  const own = fold(name);
  const out = [];
  for (const a of artists) {
    if (!a?.name || fold(a.name) === own) continue;
    const theirs = (a.genres || []).map(fold);
    const shared = genres.filter((g) => theirs.includes(fold(g.name)));
    if (!shared.length) continue;
    const genre = shared[0].name;
    const mine = a.because?.some((b) => fold(b) === own) ? 1000 : 0;
    out.push({
      name: a.name,
      genre: genre[0].toUpperCase() + genre.slice(1),
      rank: mine + shared.length * 10 + (a.score || 0),
    });
  }
  return out
    .sort((a, b) => b.rank - a.rank)
    .slice(0, limit)
    .map((a) => ({ name: a.name, genre: a.genre }));
}
