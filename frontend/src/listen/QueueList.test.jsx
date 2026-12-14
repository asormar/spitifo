import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fakeDom, tap } from "../shared/fakeDom.testkit.js";

const seen = vi.hoisted(() => ({ rows: [] }));
vi.mock("./VirtualList.jsx", () => ({ default: ({ count, renderRow }) => Array.from({ length: count }, (_, i) => renderRow(i)) }));
vi.mock("./rows.jsx", () => ({ QueueRow: (p) => { if (!p.now) seen.rows[p.pos] = p; return null; } }));
vi.mock("./useDragSort.js", () => ({
  useDragSort: () => ({ isDragged: () => false, transformFor: () => undefined, handleRef: () => null, handlePropsFor: () => ({}) }),
}));

import { engine } from "../player/engine.js";
import { NoticeProvider } from "./Notice.jsx";
import QueueList from "./QueueList.jsx";

/* M14: quitar y vaciar avisan con «Deshacer». */
const song = (key) => ({ key, src: key, title: key.toUpperCase(), label: key, kind: "preview" });
const keys = () => engine.getState().queue.map((t) => t.key).join("");
let root;
let show;

beforeEach(() => {
  const dom = fakeDom();
  root = dom.root;
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("Audio", class extends EventTarget { play() { return Promise.resolve(); } pause() {} });
  show = vi.fn();
  const queue = ["a", "b", "c"].map(song);
  engine.play(queue[0], { queue, index: 0, restart: true });
  act(() => render(<NoticeProvider value={show}><QueueList active /></NoticeProvider>, root));
});
afterEach(() => {
  act(() => render(null, root));
  vi.unstubAllGlobals();
});

it("quitar una canción avisa y Deshacer la devuelve", () => {
  act(() => seen.rows[1].onRemove(1));
  expect(keys()).toBe("ac");
  const [text, action] = show.mock.lastCall;
  expect(text).toBe("Se quitó «B» de la cola");
  expect(action.label).toBe("Deshacer");
  act(() => { action.run(); });
  expect(keys()).toBe("abc");
});

it("«Vaciar cola» deja la que suena, avisa y desaparece hasta que hay algo que vaciar", () => {
  const button = () => root.tags("button").find((b) => b.textContent === "Vaciar cola");
  act(() => tap(button()));
  expect(keys()).toBe("a");
  expect(show.mock.lastCall[0]).toBe("Se vació la cola");
  expect(button()).toBeUndefined();
  act(() => { show.mock.lastCall[1].run(); });
  expect(keys()).toBe("abc");
  expect(button()).toBeDefined();
});
