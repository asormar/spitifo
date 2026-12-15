import { renderToStringAsync } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = { track: null, playing: false, source: null };

vi.mock("../player/engine.js", () => ({
  engine: { subscribeState: () => () => {}, getState: () => state },
}));

import { AlbumCard, AllSongs, ArtistCard, Card, ListCard } from "./cards.jsx";

const entries = [{ key: "k1", artist: "ROSALÍA", album: "EL MAL QUERER" }];
const album = { id: "album:rosalia|el mal querer", name: "EL MAL QUERER", artist: "ROSALÍA", entries };
const other = { id: "album:rosalia|motomami", name: "MOTOMAMI", artist: "ROSALÍA", entries };
const artist = { id: "artist:rosalia", name: "ROSALÍA", entries };
const otherArtist = { id: "artist:bad gyal", name: "Bad Gyal", entries };
const list = { id: "l1", name: "Verano", keys: ["k1"] };
const otherList = { id: "l2", name: "Invierno", keys: ["k1"] };
const ctx = { open: () => {} };
const byKey = new Map([["k1", entries[0]]]);

/* Una tarjeta pintada: sus clases, si lleva las barras y si se mueven. */
async function paint(node) {
  const out = await renderToStringAsync(node);
  return {
    classes: out.match(/<button[^>]*class="([^"]*)"/)[1].split(" "),
    badge: out.includes("cv__now"),
    moving: /<span[^>]*data-on[^>]*>/.test(out),
  };
}

const CARDS = {
  album: [<AlbumCard g={album} ctx={ctx} />, album.id],
  artist: [<ArtistCard g={artist} ctx={ctx} />, artist.id],
  list: [<ListCard list={list} byKey={byKey} ctx={ctx} />, "list:Verano"],
};
const OTHERS = [
  <AlbumCard g={other} ctx={ctx} />,
  <ArtistCard g={otherArtist} ctx={ctx} />,
  <ListCard list={otherList} byKey={byKey} ctx={ctx} />,
];

beforeEach(() => Object.assign(state, { source: null, playing: false }));

describe.each(Object.entries(CARDS))("tarjeta de %s", (kind, [card, source]) => {
  it("sonando: marcada, con las barras en marcha, y las demás no", async () => {
    Object.assign(state, { source, playing: true });
    const on = await paint(card);
    expect(on.classes).toContain("is-current");
    expect(on.classes).toContain("is-playing");
    expect(on.badge).toBe(true);
    expect(on.moving).toBe(true);

    const rest = [...OTHERS, ...Object.values(CARDS).map(([c]) => c).filter((c) => c !== card)];
    for (const node of rest) {
      const off = await paint(node);
      expect(off.classes).not.toContain("is-current");
      expect(off.classes).not.toContain("is-playing");
      expect(off.badge).toBe(false);
    }
  });

  it("en pausa: sigue marcada, con las barras quietas", async () => {
    Object.assign(state, { source, playing: false });
    const paused = await paint(card);
    expect(paused.classes).toContain("is-current");
    expect(paused.classes).not.toContain("is-playing");
    expect(paused.badge).toBe(true);
    expect(paused.moving).toBe(false);
  });
});

describe("X45/X46 origen de álbum/artista", () => {
  it("no marca dos álbumes con el mismo nombre de artistas distintos", async () => {
    const a = { id: "album:artista a|grandes exitos", name: "Grandes Éxitos", artist: "Artista A", entries };
    const b = { id: "album:artista b|grandes exitos", name: "Grandes Éxitos", artist: "Artista B", entries };
    Object.assign(state, { source: a.id, playing: true });
    expect((await paint(<AlbumCard g={a} ctx={ctx} />)).classes).toContain("is-current");
    expect((await paint(<AlbumCard g={b} ctx={ctx} />)).classes).not.toContain("is-current");
  });

  it("marca el artista aunque el nombre lleve otras mayúsculas o tildes", async () => {
    const g = { id: "artist:rosalia", name: "ROSALÍA", entries };
    Object.assign(state, { source: "artist:rosalia", playing: true });
    expect((await paint(<ArtistCard g={g} ctx={ctx} />)).classes).toContain("is-current");
  });

  it("marca el álbum aunque el origen llegue con mayúsculas/tildes distintas", async () => {
    const g = { id: "album:rosalia|el mal querer", name: "EL MAL QUERER", artist: "ROSALÍA", entries };
    Object.assign(state, { source: "album:rosalia|el mal querer", playing: true });
    expect((await paint(<AlbumCard g={g} ctx={ctx} />)).classes).toContain("is-current");
  });
});

describe("lista con portada propia", () => {
  it("pone las barras sobre la portada", async () => {
    Object.assign(state, { source: "list:Verano", playing: true });
    const on = await paint(<ListCard list={{ ...list, cover_key: "c.jpg" }} byKey={byKey} ctx={ctx} />);
    expect(on.badge).toBe(true);
  });
});

/* X37: una lista enseña una sola portada a tamaño completo hasta tener
   cuatro distintas; con cuatro o más, el mosaico de cuatro. Las portadas
   repetidas (varias canciones del mismo disco) cuentan una sola vez. */
describe("X37 portada única hasta tener cuatro", () => {
  const imgsOf = async (covers) => {
    const entries = covers.map((thumbKey, i) => ({
      key: `k${i + 1}`,
      artist: `Artista ${i + 1}`,
      album: `Disco ${i + 1}`,
      thumbKey,
    }));
    const byKeyX = new Map(entries.map((e) => [e.key, e]));
    const card = { id: "lx", name: "Mixta", keys: entries.map((e) => e.key) };
    const html = await renderToStringAsync(<ListCard list={card} byKey={byKeyX} ctx={ctx} />);
    return {
      html,
      imgs: [...html.matchAll(/<img[^>]*src="([^"]*)"/g)].map((m) => m[1]),
    };
  };

  it("con 1, 2 o 3 portadas distintas, solo la primera y sin mosaico", async () => {
    for (const covers of [["c1.jpg"], ["c1.jpg", "c2.jpg"], ["c1.jpg", "c2.jpg", "c3.jpg"]]) {
      const { html, imgs } = await imgsOf(covers);
      expect(imgs).toHaveLength(1);
      expect(imgs[0]).toContain("c1.jpg");
      expect(html).not.toContain('class="mos');
    }
  });

  it("con portadas repetidas que suman menos de cuatro distintas, solo la primera", async () => {
    const { imgs } = await imgsOf(["c1.jpg", "c1.jpg", "c2.jpg", "c2.jpg"]);
    expect(imgs).toHaveLength(1);
    expect(imgs[0]).toContain("c1.jpg");
  });

  it("con cuatro portadas distintas, el mosaico de cuatro", async () => {
    const { html, imgs } = await imgsOf(["c1.jpg", "c2.jpg", "c3.jpg", "c4.jpg"]);
    expect(html).toContain('class="mos"');
    expect(imgs).toHaveLength(4);
    expect(imgs.map((s) => /c\d\.jpg/.exec(s)?.[0])).toEqual(["c1.jpg", "c2.jpg", "c3.jpg", "c4.jpg"]);
  });

  it("sin ninguna portada, el mosaico de tonos de siempre", async () => {
    const { html, imgs } = await imgsOf([null, null]);
    expect(imgs).toHaveLength(0);
    expect(html).toContain('class="mos"');
  });
});

/* Las tarjetas de canción de Inicio solo pasan `current`: no cambian. */
describe("Card sin `playing`", () => {
  it("sigue a `current`", async () => {
    const on = await paint(<Card current title="x" />);
    expect(on.classes).toEqual(expect.arrayContaining(["is-current", "is-playing"]));
  });
});

/* F16: el rosa reproduce; aleatorio es el boton suave, antes que el rosa. */
describe("Todas tus canciones", () => {
  it("el rosa es Reproducir todo y el suave, aleatorio", async () => {
    const out = await renderToStringAsync(
      <AllSongs n={3} storage="este dispositivo" onPlay={() => {}} onShuffle={() => {}} />,
    );
    expect(out).toMatch(/aria-label="Reproducir todo"[^>]*class="pk"/);
    expect(out).toMatch(/aria-label="Reproducir en aleatorio"[^>]*class="cbtn cbtn--soft allsongs__alt"/);
    expect(out.indexOf("Reproducir en aleatorio")).toBeLessThan(out.indexOf("Reproducir todo"));
  });
});
