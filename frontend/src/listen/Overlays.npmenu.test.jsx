import { beforeEach, describe, expect, it, vi } from "vitest";
import render from "preact-render-to-string";

const menu = vi.hoisted(() => ({ pick: null, groups: null }));
vi.mock("../player/engine.js", () => ({ engine: { getState: () => ({ track: null }) } }));
vi.mock("../player/useDock.js", () => ({ closePlayer: () => {} }));
vi.mock("../shared/Sheet.jsx", () => ({ default: ({ children }) => children, Popover: ({ children }) => children }));
vi.mock("../shared/viewport.js", () => ({ usePc: () => false }));
vi.mock("../shared/share.js", () => ({ isAndroid: () => false, share: () => {} }));
vi.mock("./saved.js", () => ({ useSaved: (sel) => sel({ byId: new Map() }) }));
vi.mock("./deleteSong.js", () => ({ deferredDelete: () => {} }));
vi.mock("./PlaylistPicker.jsx", () => ({ default: () => null }));
vi.mock("./ArtSheet.jsx", () => ({ default: () => null }));
vi.mock("./FileSheet.jsx", () => ({ default: () => null }));
vi.mock("../download/queueStore.js", () => ({ queueStore: { enqueue: () => {}, itemFor: () => null } }));
vi.mock("../download/albumChunk.js", () => ({ loadAlbumChunk: () => Promise.resolve() }));
vi.mock("../download/artistChunk.js", () => ({ loadArtistChunk: () => Promise.resolve() }));
vi.mock("../download/ResultMenu.jsx", () => ({
  MenuSurface: (props) => { menu.pick = props.onPick; menu.groups = props.groups; return null; },
  MenuBody: () => null,
}));
vi.mock("../app/useNav.js", () => ({
  useNav: () => ({ tab: "home", open: () => {}, goTo: () => {} }),
}));

import Overlays from "./Overlays.jsx";
import { playlists } from "./playlists.js";

function renderMenu(entries, t) {
  const goTo = vi.fn();
  const goToCross = vi.fn();
  render(
    <Overlays
      top={{ type: "npmenu", t, anchor: null }}
      byKey={new Map()} entries={entries}
      back={() => {}} replace={() => {}} goTo={goTo} goToCross={goToCross}
      show={() => {}} locationToken={() => 1} storage="este dispositivo"
      hideKeys={() => {}} restoreFiles={() => {}} refresh={() => {}}
    />
  );
  return { goTo, goToCross };
}

describe("X35/X41: «Ir al artista» desde menú de resultado/streaming", () => {
  beforeEach(() => { menu.pick = null; });

  it("abre la ficha local si el artista está en la biblioteca (no el catálogo)", () => {
    const entries = [{ key: "B/R.mp3", kind: "audio", title: "Creep", artist: "Radiohead", album: "Pablo Honey" }];
    const t = { title: "Creep", artist: "Radiohead", extra: { artist_id: 99 } };
    const { goTo, goToCross } = renderMenu(entries, t);
    menu.pick("artist");
    expect(goTo).toHaveBeenCalledWith({ type: "artist", id: "artist:radiohead", name: "Radiohead" });
    expect(goToCross).not.toHaveBeenCalled();
  });

  it("si no está en la biblioteca, va al catálogo con salto/migaja de origen", () => {
    const entries = [];
    const t = { title: "Creep", artist: "Radiohead", extra: { artist_id: 99 } };
    const { goTo, goToCross } = renderMenu(entries, t);
    menu.pick("artist");
    expect(goTo).not.toHaveBeenCalled();
    expect(goToCross).toHaveBeenCalledWith(
      { type: "itunesartist", id: 99, name: "Radiohead" },
      { tab: "home", label: "Inicio" }
    );
  });
});

describe("T80: acciones nuevas del menú", () => {
  beforeEach(() => { menu.pick = null; });

  it("«Añadir a una lista…» de un stream suelto abre la hoja con ese resultado, en lugar del menú", () => {
    const replace = vi.fn();
    const t = { title: "Creep", artist: "Radiohead", extra: {} };
    render(
      <Overlays
        top={{ type: "npmenu", t, anchor: null }}
        byKey={new Map()} entries={[]}
        back={() => {}} replace={replace} goTo={() => {}} goToCross={() => {}}
        show={() => {}} locationToken={() => 1} storage="este dispositivo"
        hideKeys={() => {}} restoreFiles={() => {}} refresh={() => {}}
      />
    );
    menu.pick("list");
    expect(replace).toHaveBeenCalledWith({ type: "picker", results: [t], title: "Creep", anchor: null });
  });

  it("«Quitar de esta lista» de una canción abierta desde una lista usa el mismo quitar con deshacer que la X", () => {
    const drop = vi.spyOn(playlists, "dropKey").mockReturnValue(true);
    const back = vi.fn();
    const show = vi.fn();
    const entry = { key: "B/R.mp3", kind: "audio", title: "Creep", artist: "Radiohead", album: "Pablo Honey" };
    render(
      <Overlays
        top={{ type: "menu", key: entry.key, playlistId: "verano", anchor: null }}
        byKey={new Map([[entry.key, entry]])} entries={[entry]}
        back={back} replace={() => {}} goTo={() => {}} goToCross={() => {}}
        show={show} locationToken={() => 1} storage="este dispositivo"
        hideKeys={() => {}} restoreFiles={() => {}} refresh={() => {}}
      />
    );
    menu.pick("unlist");
    expect(drop).toHaveBeenCalledWith("verano", "B/R.mp3", show);
    expect(back).toHaveBeenCalledTimes(1);
    drop.mockRestore();
  });

  it("un menú abierto desde una lista lleva «Quitar de esta lista» antes de quitarla de la biblioteca", () => {
    const entry = { key: "B/R.mp3", kind: "audio", title: "Creep", artist: "Radiohead", album: "Pablo Honey" };
    render(
      <Overlays
        top={{ type: "menu", key: entry.key, playlistId: "verano", anchor: null }}
        byKey={new Map([[entry.key, entry]])} entries={[entry]}
        back={() => {}} replace={() => {}} goTo={() => {}} goToCross={() => {}}
        show={() => {}} locationToken={() => 1} storage="este dispositivo"
        hideKeys={() => {}} restoreFiles={() => {}} refresh={() => {}}
      />
    );
    expect(menu.groups.find((g) => g.label === "Quitar").items.map((i) => i.kind)).toEqual(["unlist", "remove"]);
  });
});

/* G1: «Quitar de tu biblioteca» del menú hace la misma pregunta que el corazón. */
describe("quitar una canción con archivo", () => {
  const entry = { key: "B/R.mp3", kind: "audio", title: "Creep", artist: "Radiohead", album: "Pablo Honey", downloaded: true };
  const view = (type, props) => render(
    <Overlays
      top={{ type, key: entry.key, anchor: null }}
      byKey={new Map([[entry.key, entry]])} entries={[entry]}
      back={() => {}} replace={() => {}} goTo={() => {}} goToCross={() => {}}
      show={() => {}} locationToken={() => 1} storage="Google Drive"
      hideKeys={() => {}} restoreFiles={() => {}} refresh={() => {}}
      {...props}
    />
  );

  it("el menú pasa a la pregunta", () => {
    const replace = vi.fn();
    view("menu", { replace });
    menu.pick("remove");
    expect(replace).toHaveBeenCalledWith({ type: "delsong", key: entry.key, anchor: null });
  });

  it("la pregunta lleva título, archivo y los dos botones", () => {
    const html = view("delsong");
    for (const text of ["¿Quitar «Creep» de tu biblioteca?", "Se borra su archivo de tu Drive", "Cancelar", "Quitar y borrar"]) {
      expect(html).toContain(text);
    }
  });
});
