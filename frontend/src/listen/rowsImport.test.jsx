import renderToString from "preact-render-to-string";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SongRow } from "./rows.jsx";
import { savedEntry } from "../player/savedTrack.js";
import { IMPORT_LIST_NOTE, SEARCHING_SOURCE } from "./offline.js";

vi.mock("./ListenProvider.jsx", () => ({ useListen: () => ({ ctx: {}, model: {} }) }));
const fake = vi.hoisted(() => ({ state: { track: null, playing: false, buffering: false } }));
vi.mock("../player/useEngine.js", () => ({ useEngine: (select) => select(fake.state) }));

const song = (imp) => ({
  id: "imp:0123456789abcdef0123",
  title: "Luz de octubre",
  artist: "Los Faroles Azules",
  album: "Noches de Cobre",
  duration: 200,
  artwork_url: null,
  source: "import",
  source_id: "0123456789abcdef0123",
  file_key: null,
  imp: { batch: "b1", svc: "spotify", meta: "ok", src: "pending", ...imp },
});

const html = (s, props) => {
  const entry = savedEntry(s);
  return renderToString(<SongRow entry={entry} list={[entry]} onPlay={() => {}} onMenu={() => {}} {...props} />);
};

beforeEach(() => {
  fake.state = { track: null, playing: false, buffering: false };
});

describe("«Buscando dónde escucharla…» (maqueta)", () => {
  it("el texto es el de la maqueta", () => {
    expect(SEARCHING_SOURCE).toBe("Buscando dónde escucharla…");
    expect(IMPORT_LIST_NOTE).toBe(
      "Toca cualquier canción: si aún no sabemos dónde escucharla, la buscamos en ese momento."
    );
  });

  it("una importada sin fuente que se acaba de tocar lo dice en su segunda línea", () => {
    fake.state = { track: { key: "import:0123456789abcdef0123", sid: "imp:0123456789abcdef0123" }, playing: false, buffering: true };
    const out = html(song({}));
    expect(out).toContain("Buscando dónde escucharla…");
    expect(out).not.toContain("Noches de Cobre");
  });

  it("con enlaces a artista y álbum también", () => {
    fake.state = { track: { sid: "imp:0123456789abcdef0123" }, playing: false, buffering: true };
    expect(html(song({}), { onEntity: () => {} })).toContain("Buscando dónde escucharla…");
  });

  it("sin tocarla, o con fuente, o ya sonando, la fila es la de siempre", () => {
    expect(html(song({}))).not.toContain("Buscando");
    fake.state = { track: { sid: "imp:0123456789abcdef0123" }, playing: false, buffering: true };
    expect(html(song({ src: "ok", stream: "yt:dQw4w9WgXcQ" }))).not.toContain("Buscando");
    fake.state = { track: { sid: "imp:0123456789abcdef0123" }, playing: true, buffering: false };
    expect(html(song({}))).not.toContain("Buscando");
    expect(html(song({}))).toContain("Noches de Cobre");
  });
});
