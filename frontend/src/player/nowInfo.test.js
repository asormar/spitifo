import { describe, expect, it } from "vitest";
import { fileFacts, queueNote, readReco, relatedTo, sourceCaption, splitMeta, streamAsk, streamFacts } from "./nowInfo.js";

const track = { kind: "library", meta: "Nick Cave · Skeleton Tree" };
const head = "Sonando desde";

describe("splitMeta", () => {
  it("splits artist and album", () => {
    expect(splitMeta("A · B")).toEqual({ artist: "A", album: "B" });
  });

  it("keeps a dot inside the album", () => {
    expect(splitMeta("A · B · C")).toEqual({ artist: "A", album: "B · C" });
  });

  it("handles no album and no meta", () => {
    expect(splitMeta("A")).toEqual({ artist: "A", album: "" });
    expect(splitMeta()).toEqual({ artist: "", album: "" });
  });
});

describe("sourceCaption", () => {
  it("names an album, an artist or a list", () => {
    expect(sourceCaption("album:Skeleton Tree", track)).toEqual({ head, name: "Skeleton Tree" });
    expect(sourceCaption("artist:Nick Cave", track)).toEqual({ head, name: "Nick Cave" });
    expect(sourceCaption("list:Para correr", track)).toEqual({ head, name: "Para correr" });
  });

  it("shows the album of an artist|album source as written (X45)", () => {
    expect(sourceCaption("album:Nick Cave|Skeleton Tree", track)).toEqual({ head, name: "Skeleton Tree" });
    expect(sourceCaption("artist:Nick Cave & Warren Ellis", track)).toEqual({ head, name: "Nick Cave & Warren Ellis" });
  });

  it("keeps colons inside the name", () => {
    expect(sourceCaption("album:Vol. 2: Live", track).name).toBe("Vol. 2: Live");
  });

  it("names a mix", () => {
    expect(sourceCaption("mix:all", track)).toEqual({ head, name: "Mezcla · Toda tu biblioteca" });
    expect(sourceCaption("mix:top", track).name).toBe("Mezcla · Lo que más escuchas");
  });

  it("says Tu biblioteca without a label and the label with one", () => {
    expect(sourceCaption("library:", track)).toEqual({ head, name: "Tu biblioteca" });
    expect(sourceCaption("library:Añadido hace poco", track).name).toBe("Añadido hace poco");
    expect(sourceCaption("library:Descargado hace poco", track).name).toBe("Descargado hace poco");
  });

  it("quotes a search", () => {
    expect(sourceCaption("search:nick", track).name).toBe("Resultados de «nick»");
  });

  it("names the library songs queued after a search result, even while streaming", () => {
    const s = { kind: "stream", meta: "Jamiroquai · Travelling Without Moving" };
    expect(sourceCaption("libartist:Jamiroquai", track)).toEqual({
      head,
      name: "Más de Jamiroquai en tu biblioteca",
    });
    expect(sourceCaption("libartist:Jamiroquai", s)).toEqual({
      head,
      name: "Más de Jamiroquai en tu biblioteca",
    });
    /* Sin artista no hay "más de": el stream conserva su cabecera. */
    expect(sourceCaption("libartist:", s).head).toBe("En streaming");
  });

  it("falls back to the album, else the artist, without a source", () => {
    expect(sourceCaption(null, track).name).toBe("Skeleton Tree");
    expect(sourceCaption(undefined, { kind: "library", meta: "Nick Cave" }).name).toBe("Nick Cave");
  });

  it("falls back when the name is empty or the kind unknown", () => {
    expect(sourceCaption("album:", track).name).toBe("Skeleton Tree");
    expect(sourceCaption("search:  ", track).name).toBe("Skeleton Tree");
    expect(sourceCaption("radio:fm", track).name).toBe("Skeleton Tree");
    expect(sourceCaption("sin-dos-puntos", track).name).toBe("Skeleton Tree");
  });

  it("has its own head for a 30 s preview", () => {
    const preview = { kind: "preview", meta: "Nick Cave" };
    expect(sourceCaption(null, preview)).toEqual({ head: "Avance de 30 s", name: "Nick Cave" });
    expect(sourceCaption("album:X", preview).head).toBe("Avance de 30 s");
  });

  it("has its own head for a stream", () => {
    const s = { kind: "stream", meta: "Nick Cave · Skeleton Tree" };
    expect(sourceCaption("album:X", s)).toEqual({ head: "En streaming", name: "Skeleton Tree" });
    expect(sourceCaption(null, { kind: "stream", meta: "Nick Cave" })).toEqual({ head: "En streaming", name: "Nick Cave" });
  });

  it("does not break without a track", () => {
    expect(sourceCaption("album:X", null)).toEqual({ head, name: "X" });
    expect(sourceCaption(null, null)).toEqual({ head, name: "" });
  });
});

describe("queueNote", () => {
  it("says there is nothing more", () => {
    expect(queueNote({ repeat: "off", endless: false })).toBe("No hay nada más en la cola.");
  });

  it("says it starts over with repeat all or an endless queue", () => {
    expect(queueNote({ repeat: "all", endless: false })).toBe("Al terminar vuelve a empezar.");
    expect(queueNote({ repeat: "off", endless: true })).toBe("Al terminar vuelve a empezar.");
  });
});

describe("fileFacts", () => {
  const entry = {
    filename: "Nick Cave - Red Right Hand.m4a",
    sizeMb: 5.9,
    duration: 370,
    added: Date.UTC(2026, 9, 2, 12) / 1000,
  };
  const now = new Date(Date.UTC(2026, 10, 7, 12));
  const get = (rows, k) => rows.find((r) => r.k === k)?.v;

  it("joins format, size and duration", () => {
    expect(get(fileFacts(entry, { now }), "Audio")).toBe("m4a · 5.9 MB · 6:10");
  });

  it("lowers the extension and keeps only the last dot", () => {
    expect(get(fileFacts({ filename: "Tema (live).MP3", duration: 65 }), "Audio")).toBe("mp3 · 1:05");
  });

  it("drops the parts it does not know", () => {
    expect(get(fileFacts({ filename: "a.flac", sizeMb: null, duration: null }), "Audio")).toBe("flac");
    expect(get(fileFacts({ filename: "sin-extension", sizeMb: 12, duration: 0 }), "Audio")).toBe("12 MB");
    expect(fileFacts({ filename: "x", sizeMb: null, duration: null })).toEqual([]);
  });

  it("capitalises where it is stored", () => {
    expect(get(fileFacts(entry, { storage: "este dispositivo" }), "Guardado en")).toBe("Este dispositivo");
    expect(get(fileFacts(entry, { storage: "Google Drive" }), "Guardado en")).toBe("Google Drive");
    expect(get(fileFacts(entry, {}), "Guardado en")).toBeUndefined();
  });

  it("counts plays and hides zero", () => {
    expect(get(fileFacts(entry, { plays: 23 }), "Escuchada")).toBe("23 reproducciones");
    expect(get(fileFacts(entry, { plays: 1 }), "Escuchada")).toBe("1 reproducción");
    expect(get(fileFacts(entry, { plays: 0 }), "Escuchada")).toBeUndefined();
  });

  it("adds name and date only on the full card", () => {
    const short = fileFacts(entry, { now });
    expect(get(short, "Nombre")).toBeUndefined();
    expect(get(short, "Descargado")).toBeUndefined();
    const full = fileFacts(entry, { now, full: true });
    expect(full.find((r) => r.k === "Nombre")).toEqual({
      k: "Nombre",
      v: "Nick Cave - Red Right Hand.m4a",
      mono: true,
    });
    expect(get(full, "Descargado")).toBe("el 2 de octubre");
  });

  it("shows the year when it is not the current one", () => {
    const later = new Date(Date.UTC(2027, 0, 5, 12));
    expect(get(fileFacts(entry, { now: later, full: true }), "Descargado")).toBe("el 2 de octubre de 2026");
  });

  describe("with a stored record", () => {
    const checked = { ...entry, metaSrc: "itunes", fileSrc: "youtube" };

    it("the card says Procedencia as one row, first", () => {
      const rows = fileFacts(checked, { now, storage: "este dispositivo" });
      expect(rows[0]).toEqual({ k: "Procedencia", v: "Datos: iTunes · Archivo: YouTube" });
      expect(rows.map((r) => r.k)).toEqual(["Procedencia", "Audio", "Guardado en"]);
    });

    it("names a single source when ficha and file agree", () => {
      expect(get(fileFacts({ ...entry, metaSrc: "archive" }, { now }), "Procedencia")).toBe("Internet Archive");
      expect(get(fileFacts({ ...entry, metaSrc: "jamendo", fileSrc: "jamendo" }, { now }), "Procedencia")).toBe("Jamendo");
    });

    it("the Ficha tab splits it into Ficha and Archivo, in that order", () => {
      const rows = fileFacts(checked, { now, full: true, storage: "Google Drive", plays: 2 });
      expect(rows.map((r) => r.k)).toEqual([
        "Datos",
        "Archivo",
        "Audio",
        "Guardado en",
        "Nombre",
        "Descargado",
        "Escuchada",
      ]);
      expect(get(rows, "Datos")).toBe("iTunes");
      expect(get(rows, "Archivo")).toBe("YouTube");
      expect(get(rows, "Procedencia")).toBeUndefined();
    });

    it("Archivo repeats the ficha source when there is no separate file source", () => {
      expect(get(fileFacts({ ...entry, metaSrc: "archive" }, { now, full: true }), "Archivo")).toBe("Internet Archive");
    });

    it("the sheet has Ficha, Archivo, Audio, Guardado en and Nombre, without date or plays", () => {
      const rows = fileFacts(checked, { now, sheet: true, storage: "Google Drive", plays: 9 });
      expect(rows.map((r) => r.k)).toEqual(["Datos", "Archivo", "Audio", "Guardado en", "Nombre"]);
      expect(rows.at(-1).mono).toBe(true);
    });

    it("a legacy file has no provenance rows anywhere, and an unknown source is left out", () => {
      for (const opts of [{}, { full: true }, { sheet: true }]) {
        const keys = fileFacts(entry, { now, ...opts }).map((r) => r.k);
        expect(keys.some((k) => ["Procedencia", "Datos", "Archivo"].includes(k))).toBe(false);
      }
      expect(get(fileFacts({ ...entry, metaSrc: "napster" }, { now }), "Procedencia")).toBeUndefined();
    });
  });

  it("hides the date when unknown", () => {
    expect(get(fileFacts({ ...entry, added: 0 }, { now, full: true }), "Descargado")).toBeUndefined();
  });

  it("is empty without an entry", () => {
    expect(fileFacts(null)).toEqual([]);
  });
});

describe("relatedTo", () => {
  const reco = {
    artists: [
      { name: "PJ Harvey", because: ["Nick Cave & The Bad Seeds"] },
      { name: "Leonard Cohen", because: ["Nick Cave & The Bad Seeds", "Jorge Drexler"] },
      { name: "Nick Cave", because: ["Nick Cave & The Bad Seeds"] },
      { name: "[unknown]", because: ["Nick Cave & The Bad Seeds"] },
      { name: "C. Tangana", because: ["Rosalía"] },
      { name: "Tom Waits", because: ["Nick Cave"] },
      { name: "Iggy Pop", because: ["Nick Cave & The Bad Seeds"] },
    ],
  };

  it("finds the candidates whose reason names the artist", () => {
    expect(relatedTo("Nick Cave & The Bad Seeds", reco).map((r) => r.name)).toEqual([
      "PJ Harvey",
      "Leonard Cohen",
      "Tom Waits",
    ]);
  });

  it("finds a credit inside a longer one", () => {
    const names = relatedTo("Nick Cave", reco).map((r) => r.name);
    expect(names).toContain("PJ Harvey");
    expect(names).not.toContain("Nick Cave");
  });

  it("builds the reason from the first two names", () => {
    const [, second] = relatedTo("Nick Cave", reco);
    expect(second.reason).toBe("Porque escuchas Nick Cave & The Bad Seeds y Jorge Drexler");
    expect(relatedTo("Rosalía", reco)[0].reason).toBe("Porque escuchas Rosalía");
  });

  it("matches whole words only", () => {
    const r = { artists: [{ name: "X", because: ["Ecos"] }] };
    expect(relatedTo("Eco", r)).toEqual([]);
    expect(relatedTo("Ecos", r)).toHaveLength(1);
  });

  it("ignores case and accents", () => {
    expect(relatedTo("rosalia", reco)).toHaveLength(1);
  });

  it("drops the same artist under another spelling and [unknown]", () => {
    const names = relatedTo("Nick Cave & The Bad Seeds", reco).map((r) => r.name);
    expect(names).not.toContain("Nick Cave");
    expect(names).not.toContain("[unknown]");
  });

  it("stops at the limit", () => {
    expect(relatedTo("Nick Cave & The Bad Seeds", reco, 2)).toHaveLength(2);
    expect(relatedTo("Nick Cave & The Bad Seeds", reco)).toHaveLength(3);
  });

  it("is empty without data", () => {
    expect(relatedTo("Nick Cave", null)).toEqual([]);
    expect(relatedTo("Nick Cave", {})).toEqual([]);
    expect(relatedTo("Nick Cave", { artists: [{ name: "A" }, null, { because: "x" }] })).toEqual([]);
    expect(relatedTo("", reco)).toEqual([]);
  });
});

describe("readReco", () => {
  const store = (value) => ({ getItem: () => value });

  it("reads a valid snapshot", () => {
    expect(readReco(store('{"artists":[{"name":"A"}]}'))).toEqual({ artists: [{ name: "A" }] });
  });

  it("is null when the key is missing or the JSON is bad", () => {
    expect(readReco(store(null))).toBeNull();
    expect(readReco(store("{no"))).toBeNull();
    expect(readReco(store("5"))).toBeNull();
  });

  it("is null when the storage throws or does not exist", () => {
    expect(
      readReco({
        getItem: () => {
          throw new Error("bloqueado");
        },
      })
    ).toBeNull();
    expect(readReco(null)).toBeNull();
  });
});

describe("streamFacts: los datos de una cancion en streaming", () => {
  const now = new Date(2026, 11, 22);
  const result = {
    source: "itunes", title: "Tema", artist: "Alguien", album: "Disco", year: "2019", duration_s: 215.4,
    extra: { genre: "Pop", track_number: 3, track_count: 12, collection_id: 77, channel: "Alguien - Topic",
      real_title: "Tema (Audio oficial)", webpage_url: "https://www.youtube.com/watch?v=abcdefghijk" },
  };
  const track = { key: "k", sid: "yt:abcdefghijk", kind: "stream", title: "Tema", src: "/api/stream?url=x&quality=high", result };
  const of = (rows) => Object.fromEntries(rows.map((r) => [r.k, r.v]));

  it("sin pedir nada ya dice lo que trae el resultado", () => {
    expect(of(streamFacts(track, { now }))).toEqual({
      Álbum: "Disco", Pista: "3 de 12", Género: "Pop", Duración: "3:35", Datos: "iTunes",
      Canal: "Alguien - Topic", Vídeo: "Tema (Audio oficial)", Año: "2019",
    });
  });

  it("el formato y las escuchas se suman cuando se saben", () => {
    const audio = { codec: "opus", ext: "webm", bitrate: 129.4, size: 3.4 * 1024 * 1024 };
    const rows = streamFacts(track, { now, audio, plays: 2 });
    expect(rows.at(-1)).toEqual({ k: "Audio", v: "Opus · 129 kb/s · 3.4 MB" });
    expect(of(rows).Escuchada).toBe("2 reproducciones");
    expect(of(streamFacts(track, { audio: { codec: "mp4a.40.2", ext: "m4a" } })).Audio).toBe("AAC");
  });

  it("una guardada usa su registro y el año del disco cuando llega", () => {
    const song = { title: "Tema", album: "Disco", duration: 200, added_at: new Date(2026, 10, 7).getTime() / 1000,
      itunes: { track_id: 5, collection_id: 77, track_no: 4 }, imp: { svc: "spotify" } };
    const saved = { ...track, result: { source: "ytdlp", title: "Tema", extra: {} } };
    expect(of(streamFacts(saved, { song, album: { year: "2020" }, now }))).toEqual({
      Álbum: "Disco", Pista: "4", Duración: "3:20", "Traída de": "Spotify", Datos: "iTunes",
      Guardada: "el 7 de noviembre", Año: "2020",
    });
  });

  it("lo que no se sabe no se pinta", () => {
    expect(streamFacts({ kind: "stream", title: "X" })).toEqual([]);
    expect(streamFacts(null)).toEqual([]);
  });

  it("pregunta por la misma calidad que suena, y por el disco solo si falta el año", () => {
    expect(streamAsk(track)).toEqual({
      audio: "/stream/info?url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3Dabcdefghijk&quality=high", album: null,
    });
    const song = { itunes: { collection_id: 77 }, imp: { stream: "yt:abcdefghijk" } };
    expect(streamAsk({ sid: "imp:x", src: "/api/import/stream/x" }, song)).toEqual({
      audio: "/stream/info?url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3Dabcdefghijk", album: "/album/77",
    });
    expect(streamAsk({ sid: "ia:x/y.mp3", result: { extra: {} } })).toEqual({ audio: null, album: null });
  });
});
