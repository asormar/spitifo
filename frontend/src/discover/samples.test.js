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
      label: "el avance de Uno",
      meta: "A · avance de bebop",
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

  it("puts iTunes rock genres before songs from other genres", () => {
    const fake = (title, artist, genre) => ({
      ...hit(title, artist), extra: { genre },
    });
    const results = [
      fake("Rap Anthem", "Stepz", "Hip-Hop/Rap"),
      fake("Jingle Bells", "Bobby Helms", "Holiday"),
      fake("Everlong", "Foo Fighters", "Alternative"),
      fake("Enter Sandman", "Metallica", "Hard Rock"),
      fake("Smells Like Teen Spirit", "Nirvana", "Rock"),
      fake("In the End", "Linkin Park", "Nu Metal"),
    ];
    expect(pickSamples(results, "Rock", 6).map((t) => t.title)).toEqual([
      "Everlong", "Enter Sandman", "Smells Like Teen Spirit", "In the End",
      "Rap Anthem", "Jingle Bells",
    ]);
  });

  it("drops a song titled like the genre when its iTunes genre does not match", () => {
    const fake = (title, artist, genre) => ({
      ...hit(title, artist), extra: { genre },
    });
    const out = pickSamples([
      fake("Pop", "Stepz", "Hip-Hop/Rap"),
      fake("Popcorn", "Hot Butter", "Electronic"),
      fake("Babydoll", "Jamie Miller", "Pop"),
      hit("Pop Star", "Un Artista"),
    ], "Pop");
    expect(out.map((t) => t.title)).toEqual(["Babydoll", "Popcorn"]);
  });

  it("keeps a song titled like the genre when iTunes agrees it is that genre", () => {
    const fake = (title, artist, genre) => ({
      ...hit(title, artist), extra: { genre },
    });
    const out = pickSamples([
      fake("Pop", "Artista Pop", "Pop"),
      fake("Babydoll", "Jamie Miller", "Pop"),
    ], "Pop");
    expect(out.map((t) => t.title)).toEqual(["Pop", "Babydoll"]);
  });

  it("treats iTunes genre aliases like the backend (Reggaeton = Urbano latino)", () => {
    const fake = (title, artist, genre) => ({
      ...hit(title, artist), extra: { genre },
    });
    const kept = pickSamples([
      fake("Reggaeton", "Artista", "Urbano latino"),
      fake("Babydoll", "Jamie Miller", "Pop"),
    ], "Reggaeton");
    expect(kept.map((t) => t.title)).toEqual(["Reggaeton", "Babydoll"]);
    const dropped = pickSamples([
      fake("Reggaeton", "Stepz", "Hip-Hop/Rap"),
      fake("Otro", "Artista", "Pop"),
    ], "Reggaeton");
    expect(dropped.map((t) => t.title)).toEqual(["Otro"]);
  });

  it("keeps one song per artist first inside the matching group", () => {
    const fake = (title, artist, genre) => ({
      ...hit(title, artist), extra: { genre },
    });
    const out = pickSamples([
      fake("Solo", "Nirvana", "Rock"),
      fake("Rap Anthem", "Stepz", "Hip-Hop/Rap"),
      fake("Lithium", "nirvana", "Alternative Rock"),
      fake("Jingle Bells", "Bobby Helms", "Holiday"),
    ], "Rock");
    expect(out.map((t) => t.title)).toEqual([
      "Solo", "Lithium", "Rap Anthem", "Jingle Bells",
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
  it("recibe extra.genre en el JSON de /api/genre-samples y lo usa para ordenar", async () => {
    const fetchFn = async () => ({
      ok: true,
      json: async () => ({
        results: [
          { ...hit("Rap Anthem", "Stepz"), extra: { genre: "Hip-Hop/Rap" } },
          { ...hit("Jingle Bells", "Bobby Helms"), extra: { genre: "Holiday" } },
          { ...hit("Everlong", "Foo Fighters"), extra: { genre: "Alternative" } },
        ],
      }),
    });
    const out = await fetchSamples("Rock", { fetchFn });
    expect(out.map((t) => t.title)).toEqual(["Everlong", "Rap Anthem", "Jingle Bells"]);
  });

  it("discards a song titled Pop from a Pop sample when it is another genre", async () => {
    const fetchFn = async () => ({
      ok: true,
      json: async () => ({
        results: [
          { ...hit("Pop", "Stepz"), extra: { genre: "Hip-Hop/Rap" } },
          { ...hit("Babydoll", "Jamie Miller"), extra: { genre: "Pop" } },
        ],
      }),
    });
    const out = await fetchSamples("Pop", { fetchFn });
    expect(out.map((t) => t.title)).toEqual(["Babydoll"]);
  });

  it("does not drop genre-like titles when iTunes chart or MusicBrainz already filtered", async () => {
    for (const [genre, source] of [["Reggaeton", "itunes-chart"], ["reggaeton", "musicbrainz-artists"]]) {
      const fetchFn = async () => ({
        ok: true,
        json: async () => ({
          source,
          results: [{ ...hit(source, "X"), extra: { genre: "Hip-Hop/Rap" } }],
        }),
      });
      const out = await fetchSamples(genre, { fetchFn });
      expect(out.map((t) => t.title)).toEqual([source]);
    }
  });

  it("keeps the title filter as a safety net for the text search, aliases included", async () => {
    const fetchFn = async () => ({
      ok: true,
      json: async () => ({
        source: "itunes-search",
        results: [
          { ...hit("Reggaeton", "Stepz"), extra: { genre: "Hip-Hop/Rap" } },
          { ...hit("Titulo", "Duki"), extra: { genre: "Urbano latino" } },
          { ...hit("Babydoll", "Jamie Miller"), extra: { genre: "Pop" } },
        ],
      }),
    });
    const out = await fetchSamples("REGGAETON", { fetchFn });
    expect(out.map((t) => t.title)).toEqual(["Titulo", "Babydoll"]);
  });
});

describe("fetchSamples", () => {
  const ok = (results) => async () => ({ ok: true, json: async () => ({ results }) });

  it("asks the genre samples endpoint, once per genre", async () => {
    const urls = [];
    const fetchFn = async (url) => {
      urls.push(url);
      return ok([hit("Uno", "A")])();
    };
    const a = await fetchSamples("genero unico", { fetchFn });
    const b = await fetchSamples("genero unico", { fetchFn });
    expect(a).toEqual(b);
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain("/genre-samples?");
    expect(urls[0]).toContain("genre=genero+unico");
    expect(urls[0]).toContain("limit=25");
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

  it("does not discard a song that names the artist", () => {
    const out = pickArtistSamples([hit("Zoé", "Zoé"), hit("Otra", "Zoé")], "Zoé");
    expect(out.map((t) => t.title)).toEqual(["Zoé", "Otra"]);
  });

  it("words the second line without a genre and keeps the order", () => {
    const [first, second] = pickArtistSamples([hit("Uno", "Duki"), hit("Dos", "Duki")], "Duki");
    expect(first.meta).toBe("Duki · avance");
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
