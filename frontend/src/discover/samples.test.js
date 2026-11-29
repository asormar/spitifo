import { describe, expect, it } from "vitest";
import { fetchArtistSamples, fetchSamples, pickArtistSamples, pickSamples } from "./samples.js";

const hit = (title, artist, preview = `https://p/${title}.m4a`) => ({
  title,
  artist,
  preview_url: preview,
  artwork_url: `https://a/${title}.jpg`,
});

describe("pickSamples", () => {
  it("turns results into preview tracks the engine can play", () => {
    const src = hit("Uno", "A");
    const [t] = pickSamples([src], "bebop");
    expect(t).toEqual({
      key: "preview:https://p/Uno.m4a",
      src: "https://p/Uno.m4a",
      title: "Uno",
      label: "el preview de Uno",
      meta: "A · muestra de bebop",
      duration: 30,
      artwork: "https://a/Uno.jpg",
      kind: "preview",
      /* El resultado viaja con el avance: "Ahora suena" enlaza su artista. */
      result: src,
    });
  });

  it("skips results without a preview and repeated previews", () => {
    const out = pickSamples(
      [hit("Uno", "A"), { title: "Sin", artist: "B" }, hit("Otra", "C", "https://p/Uno.m4a")],
      "g"
    );
    expect(out.map((t) => t.title)).toEqual(["Uno"]);
  });

  it("puts one song per artist first, then the rest in order", () => {
    const out = pickSamples(
      [hit("A1", "A"), hit("A2", "a "), hit("B1", "B"), hit("A3", "A"), hit("C1", "C")],
      "g"
    );
    expect(out.map((t) => t.title)).toEqual(["A1", "B1", "C1", "A2", "A3"]);
  });

  it("caps the list and tolerates odd input", () => {
    const many = Array.from({ length: 30 }, (_, i) => hit(`T${i}`, `X${i}`));
    expect(pickSamples(many, "g")).toHaveLength(10);
    expect(pickSamples(many, "g", 3)).toHaveLength(3);
    expect(pickSamples(null, "g")).toEqual([]);
    expect(pickSamples([null, 4, "x"], "g")).toEqual([]);
  });

  it("puts iTunes rock genres before songs that only say rock in the title", () => {
    const fake = (title, artist, genre) => ({
      ...hit(title, artist), extra: { genre },
    });
    const results = [
      fake("Rock", "Stepz", "Hip-Hop/Rap"),
      fake("Jingle Bell Rock", "Bobby Helms", "Holiday"),
      fake("Everlong", "Foo Fighters", "Alternative"),
      fake("Enter Sandman", "Metallica", "Hard Rock"),
      fake("Smells Like Teen Spirit", "Nirvana", "Rock"),
      fake("In the End", "Linkin Park", "Nu Metal"),
    ];
    expect(pickSamples(results, "Rock", 6).map((t) => t.title)).toEqual([
      "Everlong", "Enter Sandman", "Smells Like Teen Spirit", "In the End",
      "Rock", "Jingle Bell Rock",
    ]);
  });

  it("keeps one song per artist first inside the matching group", () => {
    const fake = (title, artist, genre) => ({
      ...hit(title, artist), extra: { genre },
    });
    const out = pickSamples([
      fake("Solo", "Nirvana", "Rock"),
      fake("Rock", "Stepz", "Hip-Hop/Rap"),
      fake("Lithium", "nirvana", "Alternative Rock"),
      fake("Jingle Bell Rock", "Bobby Helms", "Holiday"),
    ], "Rock");
    expect(out.map((t) => t.title)).toEqual([
      "Solo", "Lithium", "Rock", "Jingle Bell Rock",
    ]);
  });

  it("completes with the rest when fewer match than asked", () => {
    const fake = (title, genre) => ({ ...hit(title, title), extra: { genre } });
    const out = pickSamples([
      fake("A", "Rock"), fake("B", "Jazz"), fake("C", "Pop"),
    ], "Rock", 3);
    expect(out.map((t) => t.title)).toEqual(["A", "B", "C"]);
  });
});

describe("fetchSamples con el género del backend", () => {
  it("recibe extra.genre en el JSON de /api/search y lo usa para ordenar", async () => {
    const fetchFn = async () => ({
      ok: true,
      json: async () => ({
        results: [
          { ...hit("Rock", "Stepz"), extra: { genre: "Hip-Hop/Rap" } },
          { ...hit("Jingle Bell Rock", "Bobby Helms"), extra: { genre: "Holiday" } },
          { ...hit("Everlong", "Foo Fighters"), extra: { genre: "Alternative" } },
        ],
      }),
    });
    const out = await fetchSamples("Rock", { fetchFn });
    expect(out.map((t) => t.title)).toEqual(["Everlong", "Rock", "Jingle Bell Rock"]);
  });
});

describe("fetchSamples", () => {
  const ok = (results) => async () => ({ ok: true, json: async () => ({ results }) });

  it("asks iTunes only, once per genre", async () => {
    const urls = [];
    const fetchFn = async (url) => {
      urls.push(url);
      return ok([hit("Uno", "A")])();
    };
    const a = await fetchSamples("genero unico", { fetchFn });
    const b = await fetchSamples("genero unico", { fetchFn });
    expect(a).toEqual(b);
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain("source=itunes");
    expect(urls[0]).toContain("q=genero+unico");
  });

  it("forgets a failure so the next try goes to the network", async () => {
    let calls = 0;
    const fetchFn = async () => {
      calls += 1;
      if (calls === 1) return { ok: false, status: 502, json: async () => ({}) };
      return ok([hit("Uno", "A")])();
    };
    await expect(fetchSamples("genero que falla", { fetchFn })).rejects.toThrow("502");
    await expect(fetchSamples("genero que falla", { fetchFn })).resolves.toHaveLength(1);
    expect(calls).toBe(2);
  });

  it("returns nothing for an empty name", async () => {
    await expect(fetchSamples("  ")).resolves.toEqual([]);
  });
});

describe("pickArtistSamples", () => {
  it("keeps only the songs of that artist, ignoring case and accents", () => {
    const out = pickArtistSamples(
      [hit("Uno", "Rosalía"), hit("Dos", "Otra"), hit("Tres", "rosalia"), hit("Cuatro", " ROSALÍA ")],
      "Rosalia"
    );
    expect(out.map((t) => t.title)).toEqual(["Uno", "Tres", "Cuatro"]);
  });

  it("falls back to every result when none is by that artist", () => {
    const out = pickArtistSamples([hit("Uno", "A"), hit("Dos", "B")], "Nadie");
    expect(out.map((t) => t.title)).toEqual(["Uno", "Dos"]);
  });

  it("words the second line without a genre and keeps the order", () => {
    const [first, second] = pickArtistSamples([hit("Uno", "Duki"), hit("Dos", "Duki")], "Duki");
    expect(first.meta).toBe("Duki · muestra");
    expect(second.title).toBe("Dos");
    expect(first.kind).toBe("preview");
  });

  it("tolerates odd input", () => {
    expect(pickArtistSamples(null, "Duki")).toEqual([]);
    expect(pickArtistSamples([null, 3], "Duki")).toEqual([]);
  });
});

describe("fetchArtistSamples", () => {
  it("searches the artist name once and keeps a separate cache from genres", async () => {
    const urls = [];
    const fetchFn = async (url) => {
      urls.push(url);
      return { ok: true, json: async () => ({ results: [hit("Uno", "Zoé"), hit("Dos", "Otro")] }) };
    };
    const a = await fetchArtistSamples("Zoé", { fetchFn });
    await fetchArtistSamples("Zoé", { fetchFn });
    expect(a.map((t) => t.title)).toEqual(["Uno"]);
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain("source=itunes");
    await fetchSamples("Zoé", { fetchFn });
    expect(urls).toHaveLength(2);
  });

  it("returns nothing for an empty name", async () => {
    await expect(fetchArtistSamples("")).resolves.toEqual([]);
  });
});
