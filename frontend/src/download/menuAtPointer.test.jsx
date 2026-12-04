import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeDom } from "../shared/fakeDom.testkit.js";

/* R59: en PC, el clic derecho sobre una canción del álbum o de Populares abre
   su menú ⋯ en el puntero. ResultRow ya manda el punto con `onMenu(t, el,
   point)`; aquí se mira que la hoja y Populares lo guarden en la pila y que el
   menú lo reciba. Sin navegador: filas y menú falsos que guardan sus props. */
const fake = vi.hoisted(() => ({ rows: [], menu: null, nav: null }));

vi.mock("../app/useNav.js", () => ({ useNav: () => fake.nav }));
vi.mock("../shared/Sheet.jsx", () => ({ default: ({ children }) => <div>{children}</div> }));
vi.mock("./ResultMenu.jsx", () => ({ MenuSurface: (props) => { fake.menu = props; return null; } }));
vi.mock("./ResultRow.jsx", () => ({
  ResultRow: (props) => { fake.rows.push(props); return null; },
  Skeleton: () => null,
}));
vi.mock("../listen/ListenProvider.jsx", () => ({
  useListen: () => ({ model: { entries: [] }, ctx: { locationToken: "t" } }),
}));
vi.mock("../listen/DetailActions.jsx", () => ({
  ArtistAvatar: () => null, DetailBar: () => null, MetaLine: () => null,
  PlayActions: () => null, useHeaderTint: () => null,
}));
vi.mock("../listen/cards.jsx", () => ({ Cover: () => null }));
vi.mock("../listen/Notice.jsx", () => ({ useShow: () => () => {} }));
vi.mock("../listen/saved.js", () => ({ saved: {}, useSaved: (sel) => sel({ byId: new Map() }) }));
vi.mock("../player/engine.js", () => ({ engine: {} }));
vi.mock("../player/useEngine.js", () => ({ useEngine: (sel) => sel({ source: null, playing: false }) }));
vi.mock("../settings/downloadPrefs.js", () => ({ useDownloadFormat: () => ["m4a"] }));
vi.mock("./icons.jsx", () => ({ Icon: () => null }));
vi.mock("./QueueRow.jsx", () => ({ default: () => null }));
vi.mock("./queueStore.js", () => ({
  BUSY_STATES: new Set(),
  groupSummary: () => null,
  queueStore: { enqueue() {}, itemFor: () => null },
  useQueueState: () => ({ groups: [] }),
}));

const SONG = {
  source: "itunes", source_id: "1", title: "Saoko", artist: "ROSALÍA",
  preview_url: "https://x/p.m4a", extra: { has_full: false, track_number: 1 },
};
vi.mock("./albumApi.js", async (original) => ({
  ...(await original()),
  fetchAlbumDetail: () => Promise.resolve({ album: { id: 1, title: "MOTOMAMI", artist: "ROSALÍA" }, tracks: [SONG] }),
  streamAlbumMatch: () => new Promise(() => {}),
}));
vi.mock("./artistTop.js", () => ({
  fetchArtistTop: () => Promise.resolve([SONG]),
  artistPopulares: (songs) => songs,
}));

import { AlbumSheet } from "./AlbumSheets.jsx";
import ArtistPopulares from "./ArtistPopulares.jsx";

const POINT = { x: 412, y: 233 };
const views = {
  "la hoja de un álbum": () => <AlbumSheet album={{ id: 1, title: "MOTOMAMI", artist: "ROSALÍA" }} />,
  "Populares del artista": () => <ArtistPopulares name="ROSALÍA" artistId={7} />,
};

let root;
const flush = async () => {
  for (let i = 0; i < 4; i++) await act(() => new Promise((r) => setTimeout(r, 0)));
};
const mount = async (view) => {
  await act(() => render(view(), root));
  await flush();
};

beforeEach(() => {
  fake.rows = [];
  fake.menu = null;
  fake.nav = { stack: [], open: vi.fn(), back() {} };
  const dom = fakeDom();
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  root = dom.root;
});
afterEach(async () => {
  await act(() => render(null, root));
  vi.unstubAllGlobals();
});

describe.each(Object.keys(views))("clic derecho en una canción de %s", (name) => {
  it("guarda el punto del clic al abrir el menú", async () => {
    await mount(views[name]);
    const row = fake.rows.at(-1);
    expect(row?.t.title).toBe("Saoko");
    const el = {};
    row.onMenu(row.t, el, POINT);
    expect(fake.nav.open).toHaveBeenCalledWith(
      expect.objectContaining({ type: "downmenu", kind: "song", anchor: el, point: POINT })
    );
  });

  it("el menú abierto recibe ese punto; desde el botón ⋯, ninguno", async () => {
    fake.nav.stack = [{ type: "downmenu", kind: "song", t: SONG, anchor: {}, point: POINT }];
    await mount(views[name]);
    expect(fake.menu?.point).toEqual(POINT);
    fake.nav.stack = [{ type: "downmenu", kind: "song", t: SONG, anchor: {} }];
    await mount(views[name]);
    expect(fake.menu.point).toBeUndefined();
  });
});
