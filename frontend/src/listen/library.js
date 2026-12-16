import { artSrc } from "./artLogic.js";

/* ---------------------------------------------------------------------------
   BIBLIOTECA DE ESCUCHAR

   El backend entrega cada archivo como <Artista>/<Artista> - <Titulo>.<ext>,
   pero las etiquetas del propio archivo son opcionales. Aqui se normaliza esa
   mezcla una sola vez, al llegar de /api/library, para que las vistas no
   repitan los mismos fallbacks ni recorran miles de filas buscando texto.

   Todo son funciones puras y sin acceso a window/document: este modulo tiene
   que poder importarse en Node para las pruebas.
   ------------------------------------------------------------------------- */

const UNKNOWN_ARTIST = "Artista desconocido";

/* Sensibilidad base ignora mayusculas y tildes al ordenar; numeric mantiene
   "Pista 2" antes que "Pista 10". */
export const collator = new Intl.Collator("es", { sensitivity: "base", numeric: true });

export function fold(value) {
  return (value == null ? "" : String(value))
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim();
}

/* El nombre que guarda el backend ya viene sin carpeta, pero puede tener varios
   puntos ("Tema (live).mp3"): solo se quita la ultima extension. */
const stem = (filename) => {
  const name = filename == null ? "" : String(filename);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
};

export function normalizeEntry(file) {
  const f = file || {};
  const artist = f.artist || f.folder || UNKNOWN_ARTIST;
  let title = f.title || stem(f.filename);
  /* El prefijo del nombre de archivo se repite en el titulo; si el artista ya
     esta en el campo `artist`, dejarlo duplicaria "Artista - Artista - Tema". */
  const prefix = `${artist} - `;
  if (title.startsWith(prefix)) title = title.slice(prefix.length);
  const album = f.album || "";
  return {
    key: f.key,
    kind: f.kind,
    title,
    artist,
    album,
    duration: f.duration_s ?? null,
    /* Recorte de bordes medido en el backend; sin dato, null (suena entero). */
    leadS: f.lead_s ?? null,
    tailS: f.tail_s ?? null,
    filename: f.filename,
    folder: f.folder,
    sizeMb: f.size_mb ?? null,
    thumbKey: f.thumb_key ?? null,
    /* Hay ademas una portada chica (~100 px) para las filas de 48 px. */
    thumbS: f.thumb_s === true,
    /* Veredicto y procedencia guardados al descargar. Un archivo sin registro
       (anterior a guardarlos) llega sin ninguno de estos campos: queda en null. */
    verdict: f.verdict ?? null,
    metaSrc: f.meta_src ?? null,
    fileSrc: f.file_src ?? null,
    real: f.real ?? null,
    /* Numero de disco y de pista y id del album de iTunes. Los archivos de
       antes de guardarlos no los tienen: quedan en null, como el resto. */
    track_no: Number.isInteger(f.track_no) ? f.track_no : null,
    disc_no: Number.isInteger(f.disc_no) ? f.disc_no : null,
    album_id: f.album_id == null || f.album_id === "" ? null : String(f.album_id),
    /* El id de iTunes del artista, cuando la etiqueta llega. Con el se abre
       directamente su pagina en Buscar sin tener que buscar el nombre. */
    artist_id: f.artist_id == null || f.artist_id === "" ? null : String(f.artist_id),
    /* Cuando llego a la biblioteca (mtime en segundos); 0 = no se sabe. */
    added: Number(f.modified) || 0,
    hasAudio: Boolean(f.has_audio),
    /* Primer escaneo (T85): sus etiquetas aun no se leyeron. */
    unread: !!f.unread,
    /* Un archivo de /api/library esta descargado por definicion. Las canciones
       guardadas sin archivo lo marcan a false al entrar en la mezcla. */
    downloaded: true,
    /* Precalcular el texto evita normalizar cada fila en cada tecla. */
    search: fold(`${title} ${artist} ${album}`),
    /* Solo el titulo, para relevance() en busqueda: sin esto cada tecla
       volvia a aplicar fold() (minusculas + NFD) al titulo de CADA cancion
       (P-large-library-scale-2). */
    titleKey: fold(title),
  };
}

export function normalizeLibrary(files) {
  return (files || []).map(normalizeEntry);
}

export function filterEntries(entries, query) {
  const terms = fold(query).split(/\s+/).filter(Boolean);
  if (!terms.length) return entries;
  return entries.filter((entry) => terms.every((term) => entry.search.includes(term)));
}

/* El filtro de descargas de las listas de canciones. "Todo" no filtra nada. */
export const DOWNLOAD_FILTERS = [
  ["all", "Todo"],
  ["downloaded", "Descargadas"],
  ["stream", "Solo streaming"],
];

/* Acepta filas envueltas ({entry, plays} en "Lo que mas escuchas"). */
const isDownloaded = (row) => (row.entry ?? row).downloaded;

export function filterByDownload(entries, filter) {
  if (filter === "downloaded") return entries.filter(isDownloaded);
  if (filter === "stream") return entries.filter((e) => !isDownloaded(e));
  return entries;
}

/* La biblioteca vacia: el mismo texto en Tu biblioteca y en el aviso de
   «Mezclar Me gusta» cuando no hay nada que mezclar. */
export const EMPTY_LIBRARY = "Aquí verás la música que guardes o descargues.";

/* Una lista vacia por el filtro no es la biblioteca vacia: se dice por que. */
export const emptyFilterNote = (filter) =>
  filter === "downloaded" ? "Nada descargado todavía."
    : filter === "stream" ? "Todo lo que guardaste está descargado."
      : "";

/* Los ids de las paginas de artista y album: los de groupArtists y
   groupAlbums, para ir de una cancion a su album o su artista sin agrupar. */
export const artistId = (entry) => `artist:${fold(entry.artist)}`;
/* El origen de lo que suena (la cola y la marca de «sonando»): legible, porque
   «Sonando desde» lo enseña tal cual, y con el artista dentro del de un album,
   porque dos albumes pueden llamarse igual (X45). Se compara con `sameSource`,
   que pliega mayusculas y tildes (X46). */
export const albumSource = (artist, album) => `album:${artist ?? ""}|${album ?? ""}`;
export const artistSource = (artist) => `artist:${artist ?? ""}`;
export const sameSource = (a, b) => a != null && b != null && fold(a) === fold(b);

export const albumId = (entry) => (entry.album ? `album:${fold(entry.artist)}|${fold(entry.album)}` : null);

export function groupArtists(entries) {
  const groups = new Map();
  for (const entry of entries) {
    const id = artistId(entry);
    let group = groups.get(id);
    if (!group) {
      group = { id, name: entry.artist, entries: [], albums: new Set() };
      groups.set(id, group);
    }
    group.entries.push(entry);
    if (entry.album) group.albums.add(fold(entry.album));
  }
  return [...groups.values()]
    .map(({ albums, ...group }) => ({
      id: group.id,
      name: group.name,
      entries: group.entries,
      albumCount: albums.size,
    }))
    .sort((a, b) => collator.compare(a.name, b.name));
}

export function groupAlbums(entries) {
  const groups = new Map();
  for (const entry of entries) {
    if (!entry.album) continue;
    /* Mismo nombre con dos artistas son dos discos distintos. */
    const id = albumId(entry);
    let group = groups.get(id);
    if (!group) {
      group = { id, name: entry.album, artist: entry.artist, entries: [] };
      groups.set(id, group);
    }
    group.entries.push(entry);
  }
  return [...groups.values()].sort(
    (a, b) =>
      collator.compare(a.name, b.name) || collator.compare(a.artist, b.artist)
  );
}

/* La imagen de una fila, o null si el archivo no tiene portada. `small` pide la
   de ~100 px, solo si existe: la fila de 48 px; todo lo demas usa la de 200.
   Se vuelve a descargar bajo la misma clave, asi que la URL lleva la fecha del
   audio (`v`): una portada nueva se pide de nuevo y una igual sale de la cache. */
export function rowArt(entry, keyUrl, small = false, record = null) {
  /* La foto propia gana siempre: la resuelve quien la encontro (fila, portada o
     reproductor), sin recalcular la biblioteca cuando cambia. */
  const custom = artSrc(record, keyUrl, small);
  if (custom) return custom;
  /* Una cancion guardada sin archivo trae la portada de la fuente, no un
     sidecar de la biblioteca. */
  if (entry?.artworkUrl) return entry.artworkUrl;
  if (!entry?.thumbKey) return null;
  const key =
    small && entry.thumbS ? entry.thumbKey.replace(/\.jpg$/i, ".s.jpg") : entry.thumbKey;
  const url = keyUrl(key);
  return entry.added ? `${url}${url.includes("?") ? "&" : "?"}v=${Math.floor(entry.added)}` : url;
}

/* `keyUrl` se recibe para no fijar aqui el prefijo de la API: el motor solo
   necesita una URL de audio ya resuelta. La portada es el .jpg que el backend
   deja junto a la pista (`thumb_key`) y se pide por el mismo endpoint; sin
   miniatura no hay portada y la vista dibuja su propia ficha. */
export function toTrack(entry, keyUrl) {
  const meta = entry.album ? `${entry.artist} · ${entry.album}` : entry.artist;
  return {
    key: entry.key,
    src: keyUrl(entry.key),
    title: entry.title,
    /* La letra y los datos de escucha los piden sueltos, no desde `meta`. */
    artist: entry.artist,
    album: entry.album,
    meta,
    duration: entry.duration,
    leadS: entry.leadS ?? null,
    tailS: entry.tailS ?? null,
    artwork: rowArt(entry, keyUrl),
    kind: "library",
    label: `${entry.title}, ${entry.artist}`,
  };
}

export function toQueue(entries, keyUrl) {
  return entries
    .filter((entry) => entry.kind !== "video")
    .map((entry) => toTrack(entry, keyUrl));
}

/* Ventana de filas de una lista virtual. `scrollTop` llega relativo al inicio
   de la lista y puede ser negativo cuando la lista aun esta bajo el pliegue. */
export function visibleRange({
  scrollTop,
  viewport,
  rowHeight,
  count,
  overscan = 8,
}) {
  const total = Math.max(0, Math.floor(count) || 0);
  if (!total) return { start: 0, end: 0 };
  const first = Math.floor(scrollTop / rowHeight);
  const last = Math.ceil((scrollTop + viewport) / rowHeight);
  const start = Math.max(0, Math.min(total, first - overscan));
  const end = Math.max(start, Math.min(total, last + overscan));
  return { start, end };
}
