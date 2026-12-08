import { render } from "preact";
import { act } from "preact/test-utils";
import toString from "preact-render-to-string";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DetailPage from "./Detail.jsx";
import { AlbumSheet } from "../download/AlbumSheets.jsx";
import { ArtistPage } from "../download/ArtistChunk.jsx";
import { buildIndex } from "./home.js";
import { engine } from "../player/engine.js";
import { normalizeLibrary } from "./library.js";
import { fakeDom, tap } from "../shared/fakeDom.testkit.js";

/* R43: la misma fila de acciones en las cinco cabeceras. Arriba, en este orden:
   Volver, el hueco (Guardar o Descargar lista), Compartir y ⋯. Debajo de la
   linea de datos: Reproducir y Aleatorio. */
const fake = vi.hoisted(() => ({ engine: {}, model: null }));
const DETAIL = vi.hoisted(() => ({
  album: { id: 168, title: "MOTOMAMI", artist: "ROSALÍA", year: 2022, track_count: 2 },
  tracks: [{ title: "SAOKO", duration_s: 1260 }, { title: "CANDY", duration_s: 1260 }],
}));

vi.mock("../player/useEngine.js", () => ({
  useEngine: (selector) => selector(fake.engine),
  useEngineTime: (selector) => selector(fake.engine),
}));
vi.mock("../app/useNav.js", () => ({
  useNav: () => ({ stack: [], tab: "search", pageOf: () => null, open: () => {}, back: () => {} }),
}));
vi.mock("../app/crossMode.js", () => ({ backToLabel: () => "Volver", crossGo: () => {}, jumpFromSheet: () => {} }));
vi.mock("./ListenProvider.jsx", () => ({
  useListen: () => ({ model: fake.model, ctx: {}, show: () => {} }),
}));
vi.mock("./Notice.jsx", () => ({ useShow: () => () => {} }));
vi.mock("../shared/viewport.js", () => ({ usePc: () => false, isPc: () => false }));
vi.mock("./VirtualList.jsx", () => ({ default: () => null }));
vi.mock("./PlaylistSongs.jsx", () => ({ default: () => null }));
vi.mock("../shared/Sheet.jsx", () => ({ default: ({ children }) => <>{children}</> }));
/* Populares entrega sus canciones a la cabecera, como la lista de verdad. */
vi.mock("../download/ArtistPopulares.jsx", async () => {
  const { useEffect } = await import("react");
  const songs = [{ title: "SAOKO", artist: "ROSALÍA", extra: { webpage_url: "https://youtu.be/a" } }];
  return {
    default: ({ onSongs }) => {
      useEffect(() => onSongs?.(songs), [onSongs]);
      return null;
    },
  };
});
vi.mock("../download/ResultMenu.jsx", () => ({ MenuSurface: () => null }));
vi.mock("../download/artistApi.js", () => ({
  fetchArtist: async () => ({ name: "ROSALÍA", albums: [{ id: 1, title: "Motomami" }] }),
}));
/* La hoja del catalogo pide su detalle en un effect: con SSR no corre, asi que
   el estado inicial se inyecta aqui. */
vi.mock("../download/albumApi.js", async (original) => ({
  ...(await original()),
  fetchAlbumDetail: async () => DETAIL,
  streamAlbumMatch: () => new Promise(() => {}),
}));

const file = (track, title) => ({
  key: `ROSALÍA/${title}.mp3`, kind: "audio", title, artist: "ROSALÍA",
  album: "El mal querer", track, duration_s: 930,
});
const entries = normalizeLibrary([file(1, "Malamente"), file(2, "Pienso")]);
const index = buildIndex(entries);
const byKey = new Map(entries.map((e) => [e.key, e]));
const list = { id: "p1", name: "Verano", keys: entries.map((e) => e.key) };

const own = (view) =>
  toString(
    <DetailPage
      view={view} index={index} byKey={byKey} savedById={new Map()}
      lists={[list]} listsReady storage="este dispositivo" active ctx={{}}
    />
  );

/* Los botones en el orden del documento, por su nombre accesible. */
const fromHtml = (html) =>
  [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].map(([, attrs, inner]) => ({
    name: /aria-label="([^"]*)"/.exec(attrs)?.[1] ?? inner.replace(/<[^>]*>/g, "").trim(),
    pressed: /aria-pressed="([^"]*)"/.exec(attrs)?.[1],
  }));

let dom = null;
async function catalogArtist() {
  dom = fakeDom();
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  await act(() => render(<ArtistPage view={{ id: 7, name: "ROSALÍA" }} />, dom.root));
  for (let i = 0; i < 4; i++) await act(() => new Promise((r) => setTimeout(r, 0)));
  return dom.root.tags("button").map((b) => ({
    name: b.attrs["aria-label"] ?? b.textContent.trim(),
    pressed: b.attrs["aria-pressed"] ?? (b["aria-pressed"] != null ? String(b["aria-pressed"]) : undefined),
  }));
}

const HEADERS = {
  "tu lista": {
    source: "list:Verano",
    buttons: async () => fromHtml(own({ type: "list", id: "p1" })),
    top: ["Volver", "Descargar lista", "Compartir Verano", "Más opciones de Verano"],
    line: "Tu lista · 2 canciones, 31 min",
    html: () => own({ type: "list", id: "p1" }),
  },
  "tu álbum": {
    source: "album:ROSALÍA|El mal querer",
    buttons: async () => fromHtml(own({ type: "album", id: index.albums[0].id })),
    top: ["Volver", "Compartir El mal querer", "Más opciones de El mal querer"],
    line: "ROSALÍA · 2 canciones, 31 min",
    html: () => own({ type: "album", id: index.albums[0].id }),
  },
  "tu artista": {
    source: "artist:ROSALÍA",
    buttons: async () => fromHtml(own({ type: "artist", id: index.artists[0].id })),
    top: ["Volver", "Compartir ROSALÍA", "Más opciones de ROSALÍA"],
    line: "Artista · 1 álbum · 2 canciones, 31 min",
    html: () => own({ type: "artist", id: index.artists[0].id }),
  },
  "álbum del catálogo": {
    source: "album:rosalia|motomami",
    buttons: async () => fromHtml(toString(<AlbumSheet album={DETAIL.album} onClose={() => {}} />)),
    top: ["Cerrar el álbum", "Guardar el álbum", "Compartir MOTOMAMI", "Más opciones de MOTOMAMI"],
    line: "ROSALÍA · 2022 · 2 canciones",
    html: () => toString(<AlbumSheet album={DETAIL.album} onClose={() => {}} />),
  },
  "artista del catálogo": {
    source: "artist:ROSALÍA",
    buttons: catalogArtist,
    top: ["Volver", "Compartir ROSALÍA", "Más opciones de ROSALÍA"],
  },
};

beforeEach(() => {
  fake.engine = { source: null, playing: false, shuffle: false, track: null };
  fake.model = { entries: [], index: { artists: [], albums: [] }, byKey: new Map() };
});

afterEach(async () => {
  if (dom) await act(() => render(null, dom.root));
  dom = null;
  vi.unstubAllGlobals();
});

/* El enlace al artista de la linea de datos no es una accion de la fila. */
const actions = (buttons) => buttons.filter((b) => !b.name.startsWith("Abrir artista"));

describe.each(Object.entries(HEADERS))("cabecera: %s", (_name, header) => {
  it("pinta arriba Volver, el hueco, Compartir y ⋯, y debajo Reproducir y Aleatorio", async () => {
    const names = actions(await header.buttons()).map((b) => b.name);
    const expected = [...header.top, "Reproducir", "Aleatorio"];
    expect(names.slice(0, expected.length)).toEqual(expected);
  });

  it("dice «Pausar» mientras suena y marca Aleatorio con el modo activo", async () => {
    fake.engine = { source: header.source, playing: true, shuffle: true, track: null };
    const buttons = actions(await header.buttons());
    const at = header.top.length;
    expect(buttons[at].name).toBe("Pausar");
    expect(buttons[at + 1]).toEqual({ name: "Aleatorio", pressed: "true" });
  });
});

describe("Aleatorio y Pausar", () => {
  const press = (label) =>
    act(() => tap(dom.root.tags("button").find((n) => n.textContent === label)));

  beforeEach(() => {
    vi.spyOn(engine, "setShuffle").mockImplementation(() => true);
    vi.spyOn(engine, "play").mockImplementation(() => {});
    vi.spyOn(engine, "toggle").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("apagado, Aleatorio hace el aleatorio de la ficha", async () => {
    await catalogArtist();
    await press("Aleatorio");
    expect(engine.setShuffle).toHaveBeenCalledWith(true);
    expect(engine.play.mock.calls[0][1]).toMatchObject({ source: "artist:ROSALÍA", restart: true });
  });

  it("encendido y sonando esta ficha, Aleatorio apaga el modo y no cambia la cola", async () => {
    fake.engine = { ...fake.engine, shuffle: true, source: "artist:ROSALÍA", playing: true };
    await catalogArtist();
    await press("Aleatorio");
    expect(engine.setShuffle).toHaveBeenCalledWith(false);
    expect(engine.play).not.toHaveBeenCalled();
  });

  it("encendido por otra cosa que suena, Aleatorio baraja esta ficha", async () => {
    fake.engine = { ...fake.engine, shuffle: true, source: "list:Verano", playing: true };
    await catalogArtist();
    await press("Aleatorio");
    expect(engine.setShuffle).toHaveBeenCalledWith(true);
    expect(engine.play.mock.calls[0][1]).toMatchObject({ source: "artist:ROSALÍA", restart: true });
  });

  it("«Pausar» pausa sin empezar de nuevo", async () => {
    fake.engine = { ...fake.engine, source: "artist:ROSALÍA", playing: true };
    await catalogArtist();
    await press("Pausar");
    expect(engine.toggle).toHaveBeenCalled();
    expect(engine.play).not.toHaveBeenCalled();
  });
});

const text = (html) => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");

describe("línea de datos", () => {
  it.each(Object.entries(HEADERS).filter(([, h]) => h.line))("%s", (_name, header) => {
    const line = /<p class="dline">([\s\S]*?)<\/p>/.exec(header.html())?.[1];
    expect(text(line ?? "").replace(/^ ?[A-ZÁ]? (?=ROSALÍA)/, "").trim()).toBe(header.line);
  });

  it("suma la duración del disco cuando llega su lista", async () => {
    dom = fakeDom();
    vi.stubGlobal("document", dom.document);
    await act(() => render(<AlbumSheet album={DETAIL.album} onClose={() => {}} />, dom.root));
    for (let i = 0; i < 4; i++) await act(() => new Promise((r) => setTimeout(r, 0)));
    const [line] = dom.root.find((n) => n.has("dline"));
    expect(line.textContent).toBe("ROSALÍA· 2022 · 2 canciones, 42 min");
  });

  it("no pinta lo que falta", () => {
    const html = toString(<AlbumSheet album={{ id: 9, title: "Suelto" }} onClose={() => {}} />);
    expect(html).toContain("Suelto");
    expect(html).not.toContain('class="dline"');
  });
});
