/* ---------------------------------------------------------------------------
   TEXTOS DE «TRAER TU MÚSICA» POR SERVICIO (T115)

   Los de la maqueta aprobada (.ux-sim/import/maqueta.html), tal cual. Cada
   paso es [texto con <b>, enlace opcional [dominio, etiqueta]]. Los enlaces
   abren el navegador del sistema; spitifo nunca entra en esas webs.
   Módulo puro: se prueba en Node.
   ------------------------------------------------------------------------- */

export const ORDER = ["spotify", "youtube", "apple", "other"];

export const SERVICES = {
  spotify: {
    name: "Spotify",
    icon: "SpotifyLogo",
    sub: "Me gusta, listas, álbumes y artistas",
    time: "Suele tardar unos 5 días",
    accept: "un ZIP",
    drop: "el ZIP de Spotify",
    routes: [{
      steps: [
        ["Abre la página de privacidad de tu cuenta de Spotify en el navegador.", ["spotify.com/account/privacy", "Abrir la web de Spotify"]],
        ["En «Descargar tus datos», marca solo <b>Datos de la cuenta</b>. El historial extendido no hace falta y tarda mucho más."],
        ["Pulsa <b>Solicitar datos</b> y confirma desde el correo que te envía Spotify."],
        ["Cuando llegue el correo con el enlace, descarga el ZIP. Suele tardar unos 5 días, a veces hasta 30."],
      ],
    }],
    missing: "Solo trae el historial de escucha. Pide otra vez tus datos en Spotify y marca <b>Datos de la cuenta</b>: ese es el que trae tus me gusta y tus listas.",
    site: ["https://spotify.com/account/privacy", "Abrir la web de Spotify"],
  },
  youtube: {
    name: "YouTube Music",
    icon: "YoutubeLogo",
    sub: "Canciones de tu biblioteca y tus listas",
    time: "De unos minutos a unas horas",
    accept: "un ZIP",
    drop: "el ZIP de Google Takeout",
    routes: [{
      steps: [
        ["Abre Google Takeout con tu cuenta de Google.", ["takeout.google.com", "Abrir Google Takeout"]],
        ["Pulsa <b>Anular selección</b> y marca solo <b>YouTube y YouTube Music</b>."],
        ["En <b>Todos los datos de YouTube incluidos</b>, deja marcados solo <b>música</b> y <b>listas de reproducción</b>."],
        ["Elige el formato ZIP y pulsa <b>Crear exportación</b>. Google te avisa por correo cuando esté listo."],
      ],
    }],
    note: "Google solo exporta las listas que creaste tú, no las que guardaste de otras personas.",
    missing: "Solo trae el historial. Vuelve a Google Takeout y deja marcados <b>música</b> y <b>listas de reproducción</b> en YouTube y YouTube Music.",
    site: ["https://takeout.google.com", "Abrir Google Takeout"],
  },
  apple: {
    name: "Apple Music",
    icon: "AppleLogo",
    sub: "Tu biblioteca y tus listas",
    time: "Con Mac, al momento. Sin Mac, hasta 7 días",
    accept: "Library.xml o un ZIP",
    drop: "Library.xml o el ZIP de Apple",
    routes: [
      {
        title: "Con un Mac",
        tag: "La más completa",
        steps: [
          ["Abre la app Música en tu Mac."],
          ["Ve a <b>Archivo › Biblioteca › Exportar biblioteca…</b>"],
          ["Guarda el archivo <b>Library.xml</b> y pásalo a este dispositivo."],
        ],
      },
      {
        title: "Sin Mac",
        steps: [
          ["Entra en la web de privacidad de Apple con tu cuenta de Apple.", ["privacy.apple.com", "Abrir la web de Apple"]],
          ["Pulsa <b>Obtener una copia de tus datos</b> y marca solo <b>Información de Apple Media Services</b>."],
          ["Cuando llegue el correo, descarga todas las partes del ZIP. Suele tardar hasta 7 días."],
        ],
      },
    ],
    warn: "La copia de la web de Apple a veces trae solo las canciones que compraste. Si tienes un Mac, usa la app Música.",
    missing: "Solo trae el historial de escucha. Si tienes un Mac, exporta <b>Library.xml</b> desde la app Música; si no, pide de nuevo <b>Información de Apple Media Services</b>.",
    site: ["https://privacy.apple.com", "Abrir la web de Apple"],
  },
  other: {
    name: "Otra app",
    icon: "MusicNotes",
    sub: "Amazon Music, Tidal, Deezer, SoundCloud…",
    time: "Al momento",
    accept: "archivos CSV, M3U o M3U8",
    drop: "tus archivos CSV o M3U",
    multiple: true,
    routes: [{
      steps: [
        ["Exporta tu biblioteca o tus listas a un archivo <b>CSV</b> con una herramienta de transferencia, como Soundiiz o TuneMyMusic."],
        ["O, si tu reproductor lo permite, guarda tus listas como <b>M3U</b> o <b>M3U8</b>."],
        ["Elige aquí uno o varios archivos a la vez."],
      ],
    }],
    note: "Esas herramientas sí entran en tu cuenta de la otra app para crear el archivo. spitifo solo lee el archivo que te dan.",
    missing: "El archivo no trae canciones. Exporta otra vez tu biblioteca o tus listas a CSV o M3U.",
  },
};

/* «Spotify» en las frases; «otra app» con su artículo. */
export const serviceName = (id) => SERVICES[id]?.name || "otra app";

/* Cifras con el espacio fino de miles que usa la maqueta («1 240»). */
import { nf } from "./importPrefs.js";

export { nf };

const plural = (n, one, many) => `${nf(n)} ${n === 1 ? one : many}`;

/* «1 240 me gusta, 18 listas, 96 álbumes, 41 artistas»: lo que trajo un lote. */
export function countsText(c = {}, { and = false } = {}) {
  const parts = [];
  if (c.likes) parts.push(`${nf(c.likes)} me gusta`);
  if (c.lists) parts.push(plural(c.lists, "lista", "listas"));
  if (c.albums) parts.push(plural(c.albums, "álbum", "álbumes"));
  if (c.artists) parts.push(plural(c.artists, "artista", "artistas"));
  if (!parts.length && c.songs) parts.push(plural(c.songs, "canción", "canciones"));
  if (!parts.length) return "Nada";
  if (!and || parts.length === 1) return parts.join(", ");
  return `${parts.slice(0, -1).join(", ")} y ${parts[parts.length - 1]}`;
}

/* «hoy» o «2 nov 2026». `at` en segundos, como lo guarda el backend. */
export function dateText(at, now = Date.now()) {
  const d = new Date((Number(at) || 0) * 1000);
  const today = new Date(now);
  if (d.toDateString() === today.toDateString()) return "hoy";
  return d.toLocaleDateString("es", { day: "numeric", month: "short", year: "numeric" }).replace(".", "");
}

/* «de hoy» / «del 2 nov 2026», para el título del borrado. */
export const ofDate = (at, now) => {
  const t = dateText(at, now);
  return t === "hoy" ? "de hoy" : `del ${t}`;
};

/* Lo que acepta el selector de archivos. */
export const ACCEPT = ".zip,.json,.csv,.tsv,.txt,.xml,.plist,.m3u,.m3u8";

/* Los textos de cada error, por código del backend. `detected` es el servicio
   que reconoció el contenido. */
export function errorText(code, service, detected) {
  const s = SERVICES[service] || SERVICES.other;
  switch (code) {
    case "otro": {
      const other = serviceName(detected);
      return {
        icon: "Info",
        tone: "info",
        title: detected === "other" ? "Este archivo es de otra app" : `Este archivo es de ${other}`,
        text: `Lo has elegido en ${s.name}, pero viene de ${detected === "youtube" ? "Google Takeout" : other}. Podemos importarlo como ${detected === "other" ? "otra app" : other}.`,
        retryAs: detected,
      };
    }
    case "incompleto":
      return {
        icon: "Warning",
        tone: "wa",
        title: service === "other" ? "En este archivo no hay canciones" : "En este ZIP no está tu biblioteca",
        text: s.missing,
        site: s.site,
      };
    case "nada":
      return {
        icon: "CheckCircle",
        tone: "info",
        title: "Ya tienes todo esto",
        text: "Todo lo que trae este archivo ya está en tu biblioteca. No hay nada nuevo que traer.",
        library: true,
      };
    case "grande":
      return {
        icon: "FileX",
        tone: "",
        title: "Este archivo es demasiado grande",
        text: "spitifo lee archivos de hasta 1 GB. Si tu descarga viene en varias partes, elige la que trae tu biblioteca.",
      };
    case "red":
      return {
        icon: "WifiSlash",
        tone: "wa",
        title: "No se pudo leer el archivo",
        text: "Se cortó la comunicación con spitifo. Vuelve a elegirlo.",
      };
    case "desconocido":
      return {
        icon: "FileX",
        tone: "",
        title: "No reconocemos este archivo",
        text: `No es una descarga de ${s.name}. Elige ${s.drop}, sin cambiarle nada.`,
      };
    default:
      return {
        icon: "FileX",
        tone: "",
        title: "No podemos abrir este archivo",
        text: "Puede que la descarga se cortara a medias. Descárgalo otra vez desde el enlace del correo y vuelve a intentarlo.",
      };
  }
}
