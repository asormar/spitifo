import { describe, expect, it } from "vitest";
import { countKind, countSource, entriesFor, filterEntries } from "./resultTypes.js";

const entries = () => entriesFor({
  results: [
    { source: "itunes", title: "Cancion" },
    { source: "ytdlp", title: "Video", extra: { is_live: true } },
  ],
  albums: [{ id: 1, title: "Disco" }, { id: 3, title: "Directo", extra: { is_live: true } }],
  artists: [{ id: 2, name: "Artista" }],
});

describe("resultTypes", () => {
  it("junta los tres tipos de entrada y les da una fuente", () => {
    expect(entries().map((e) => e.kind)).toEqual(["song", "song", "album", "album", "artist"]);
    expect(entries()[1].source).toBe("ytdlp");
    expect(entries()[2].source).toBe("itunes");
  });

  it("cuenta por tipo y por fuente", () => {
    expect(countKind(entries(), "all")).toBe(5);
    expect(countKind(entries(), "song")).toBe(2);
    expect(countKind(entries(), "album")).toBe(2);
    expect(countSource(entries(), "all")).toBe(5);
    expect(countSource(entries(), "itunes")).toBe(4);
    expect(countSource(entries(), "ytdlp")).toBe(1);
  });

  it("combina ambos filtros", () => {
    expect(filterEntries(entries(), { type: "song", source: "ytdlp" })).toHaveLength(1);
    expect(filterEntries(entries(), { type: "album", source: "ytdlp" })).toHaveLength(0);
    expect(filterEntries(entries(), { type: "all", source: "all" })).toHaveLength(5);
  });
});
