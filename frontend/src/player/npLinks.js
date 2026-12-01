import { albumId, artistId, fold } from "../listen/library.js";

/* ---------------------------------------------------------------------------
   ARTISTA Y ALBUM EN "AHORA SUENA"

   A donde lleva tocar cada nombre. Un artista que esta en la biblioteca va a
   su ficha local (que enlaza al catalogo); el resto, a su pagina de iTunes (o
   se busca por nombre si no tiene id). El album de una cancion de la biblioteca
   va a Escuchar; el de un streaming o un avance, a la ficha del disco (la de
   Buscar). Un credito con varios artistas se parte y cada nombre lleva a su
   propia pagina. Puro, sin React, para probarlo en Node. Sin destino, el nombre
   se pinta como texto.
   ------------------------------------------------------------------------- */

const UNKNOWN = new Set(["", "varios", "artista desconocido", "desconocido"]);

/* Separadores de colaboracion, igual que split_artists de artistinfo.py: & y ,
   como simbolos, y feat/ft/featuring/con/vs/y/x como palabras con limite y sin
   distinguir mayusculas. El grupo captura el separador para reconstruir el
   credito original sin perder comas ni " feat. ". */
const COLLAB = /(\s*(?:&|,)\s*|\s+\b(?:feat|ft|featuring|con|vs|y|x)\b\.?\s+)/i;

/* Partes de un credito con el separador que las precede: [{ name, sep }], vacio
   en la primera. Solo se parte si TODAS las partes tienen 2 caracteres o mas
   (asi "Malcolm X" queda entero) y se descartan las repetidas. */
export function splitArtistCredit(name) {
  const text = String(name ?? "").trim();
  if (!text) return [];
  const bits = text.split(COLLAB);
  const parts = [];
  for (let i = 0; i < bits.length; i += 2) {
    const part = bits[i].trim();
    if (part) parts.push({ name: part, sep: i === 0 ? "" : bits[i - 1] });
  }
  if (parts.length < 2 || parts.some((p) => p.name.length < 2)) {
    return [{ name: text, sep: "" }];
  }
  const seen = new Set();
  return parts.filter((p) => {
    const key = fold(p.name);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/* Enlace de una parte. Primero la ficha local (`own`: [{ id }]). Si no la hay,
   el artista principal usa el id de iTunes cuando existe y los demas se
   resuelven siempre por nombre exacto. Los desconocidos no enlazan. */
const partLink = (name, id, own) => {
  if (UNKNOWN.has(name.trim().toLowerCase())) return null;
  const local = artistId({ artist: name });
  if (own.some((a) => a.id === local)) return { name, tab: "library", view: { type: "artist", id: local, name } };
  return id != null
    ? { name, tab: "search", view: { type: "itunesartist", id, name } }
    : { name, resolve: true };
};

/* `locals`: los artistas de la biblioteca (model.index.artists). El de `entry`
   esta en ella por definicion. */
export function npLinks(track, entry, locals = []) {
  let artist = null;
  let artists = [];
  let album = null;

  if (entry) {
    const parts = splitArtistCredit(entry.artist);
    const own = [{ id: artistId(entry) }, ...locals];
    artists = parts.map((p, i) => ({ ...p, link: partLink(p.name, i === 0 ? entry.artist_id : null, own) }));
    artist = artists[0]?.link || null;
    album = entry.album
      ? { name: entry.album, tab: "library", view: { type: "album", id: albumId(entry) } }
      : null;
  } else {
    const r = track?.result;
    if (r) {
      const x = r.extra || {};
      const parts = splitArtistCredit(r.artist);
      artists = parts.map((p, i) => ({ ...p, link: partLink(p.name, i === 0 ? x.artist_id : null, locals) }));
      artist = artists[0]?.link || null;
      album = r.album && x.collection_id != null
        ? {
          name: r.album,
          sheet: {
            type: "albumsheet",
            id: String(x.collection_id),
            from: "listen",
            album: {
              id: x.collection_id,
              title: r.album,
              artist: (r.artist || "").trim(),
              year: r.year,
              track_count: x.track_count,
              artwork_url: r.artwork_url,
            },
          },
        }
        : null;
    }
  }
  return { artist, artists, album };
}

/* Un resultado solo lleva a una ficha de album si npLinks pudo construirla:
   hace falta `extra.collection_id`. La usa «Ahora suena» y el menu ⋯ de Buscar
   para que «Ir al álbum» no aparezca cuando no abriria nada. */
export const canOpenAlbumSheet = (t) => Boolean(npLinks({ result: t }, null).album?.sheet);
