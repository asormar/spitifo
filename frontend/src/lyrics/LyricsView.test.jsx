import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import LyricsView, { LyricsCard } from "./LyricsView.jsx";
import { engine } from "../player/engine.js";
import { useEngine } from "../player/useEngine.js";
import { normalizeEntry, toTrack } from "../listen/library.js";

/* Sin jsdom: lo minimo que Preact toca para montar de verdad, con efectos y
   suscripciones (un render a texto no se entera de un `timeupdate`). */
const scrolled = vi.fn();

class Node {
  constructor(nodeType, localName = "", data = "") {
    Object.assign(this, { nodeType, localName, data, childNodes: [], parentNode: null, attrs: {}, style: {} });
  }
  get firstChild() { return this.childNodes[0] || null; }
  get nextSibling() {
    const list = this.parentNode?.childNodes;
    return list?.[list.indexOf(this) + 1] || null;
  }
  insertBefore(node, ref) {
    node.parentNode?.removeChild(node);
    const at = ref ? this.childNodes.indexOf(ref) : this.childNodes.length;
    this.childNodes.splice(at, 0, node);
    node.parentNode = this;
    return node;
  }
  appendChild(node) { return this.insertBefore(node, null); }
  removeChild(node) {
    this.childNodes.splice(this.childNodes.indexOf(node), 1);
    node.parentNode = null;
    return node;
  }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  removeAttribute(name) { delete this.attrs[name]; }
  addEventListener() {}
  removeEventListener() {}
  scrollIntoView() { scrolled(this.textContent); }
  get textContent() {
    return this.nodeType === 3 ? this.data : this.childNodes.map((n) => n.textContent).join("");
  }
  get cls() { return this.className || this.attrs.class || ""; }
  all(cls) {
    const own = this.cls.split(" ").includes(cls) ? [this] : [];
    return own.concat(...this.childNodes.map((n) => n.all(cls)));
  }
}

class FakeAudio extends EventTarget {
  constructor() {
    super();
    Object.assign(this, { src: "", paused: true, currentTime: 0, duration: NaN, volume: 1, muted: false });
    audio = this;
  }
  load() {}
  play() {
    this.paused = false;
    this.dispatchEvent(new Event("playing"));
    return Promise.resolve();
  }
  pause() { this.paused = true; }
  removeAttribute() {}
}

let audio = null;
let root = null;
let urls = [];
const LINES = { synced: [{ t: 0, line: "primera" }, { t: 10, line: "segunda" }, { t: 20, line: "tercera" }] };

const entry = normalizeEntry({
  key: "Rosalía/Despechá.mp3", filename: "Despechá.mp3", kind: "audio", title: "Despechá",
  artist: "ROSALÍA", album: "Motomami", duration_s: 148,
});
const track = toTrack(entry, (key) => `/api/audio?key=${key}`);

const mount = async (vnode) => {
  await act(() => render(vnode, root));
  /* La respuesta de la letra llega en microtareas. */
  await act(() => new Promise((r) => setTimeout(r, 0)));
};
const tick = (time) => act(() => {
  audio.currentTime = time;
  audio.dispatchEvent(new Event("timeupdate"));
});
const text = (cls) => root.all(cls).map((n) => n.textContent);
const query = () => new URL(urls[0], "http://local").searchParams;

beforeEach(() => {
  urls = [];
  scrolled.mockClear();
  vi.stubGlobal("document", {
    createElementNS: (_, name) => new Node(1, name),
    createElement: (name) => new Node(1, name),
    createTextNode: (data) => new Node(3, "", data),
  });
  vi.stubGlobal("Audio", FakeAudio);
  vi.stubGlobal("fetch", (url) => {
    if (String(url).startsWith("/api/lyrics")) {
      urls.push(url);
      return Promise.resolve({ ok: true, json: () => Promise.resolve(LINES) });
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
  });
  root = new Node(1, "div");
  engine.play(track);
  audio.currentTime = 0;
  audio.dispatchEvent(new Event("timeupdate"));
});

afterEach(async () => {
  await act(() => render(null, root));
  vi.unstubAllGlobals();
});

/* Como «Ahora suena»: el padre solo oye cambios de pista, nunca el reloj. */
let parentRenders = 0;
function Parent({ children }) {
  parentRenders += 1;
  const current = useEngine((s) => s.track);
  return children(current);
}

describe("letra sincronizada", () => {
  it("la vista cambia de línea activa con un timeupdate, sin repintar al padre", async () => {
    parentRenders = 0;
    await mount(<Parent>{(t) => <LyricsView track={t} duration={148} onClose={() => {}} onSeek={() => {}} />}</Parent>);
    expect(text("is-now")).toEqual(["primera"]);
    const before = parentRenders;

    await tick(12);
    expect(text("is-now")).toEqual(["segunda"]);
    expect(text("is-past")).toEqual(["primera"]);
    expect(text("lyr__now")).toEqual(["segunda"]);
    expect(text("lyr__time")).toEqual(["0:12", "2:28"]);
    expect(scrolled).toHaveBeenLastCalledWith("segunda");

    /* Misma línea: el reloj avanza y no se vuelve a desplazar. */
    const scrolls = scrolled.mock.calls.length;
    await tick(15);
    expect(text("lyr__time")[0]).toBe("0:15");
    expect(scrolled.mock.calls.length).toBe(scrolls);
    expect(parentRenders).toBe(before);
  });

  it("la tarjeta enseña la línea que suena", async () => {
    await mount(<Parent>{(t) => <LyricsCard track={t} onOpen={() => {}} />}</Parent>);
    expect(text("lyr__card-line")).toEqual(["primera"]);
    await tick(21);
    expect(text("lyr__card-line")).toEqual(["tercera"]);
  });
});

describe("a quién se le pide la letra", () => {
  it("una pista de la biblioteca manda su artista y su álbum", async () => {
    await mount(<LyricsCard track={track} onOpen={() => {}} />);
    expect(query().get("artist")).toBe("ROSALÍA");
    expect(query().get("album")).toBe("Motomami");
  });

  it.each([
    ["un preview o una muestra (artista en el resultado)", {
      kind: "preview", meta: "ROSALÍA · preview de 30 s", result: { artist: "ROSALÍA", album: "Motomami" },
    }],
    ["una sesión guardada antes (artista solo en la meta)", { kind: "library", meta: "ROSALÍA · Motomami" }],
  ])("%s", async (_, extra) => {
    await mount(
      <LyricsView track={{ key: "x", title: "Despechá", ...extra }} onClose={() => {}} onSeek={() => {}} />
    );
    expect(query().get("artist")).toBe("ROSALÍA");
    expect(query().get("album")).toBe("Motomami");
    expect(root.all("lyr__who")[0].textContent).toBe("DespecháROSALÍA");
  });
});
