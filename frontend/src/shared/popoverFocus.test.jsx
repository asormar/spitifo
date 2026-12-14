import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Popover } from "./Sheet.jsx";
import { fakeDom } from "./fakeDom.testkit.js";

/* M7: al cerrar el menu (Escape lo saca de la pila) el foco vuelve a su boton.
   El menu aun esta en el documento cuando se limpia el efecto, con el foco dentro. */
let dom;
let anchor;

beforeEach(() => {
  dom = fakeDom();
  const proto = Object.getPrototypeOf(dom.root);
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("window", { innerWidth: 1280, innerHeight: 720, addEventListener() {}, removeEventListener() {} });
  proto.focus = function () { dom.document.activeElement = this; };
  proto.contains = function (node) { return this.find((n) => n === node).length > 0; };
  proto.getBoundingClientRect = () => ({ top: 0, bottom: 40, left: 0, right: 40 });
  proto.querySelector = function () { return this.find((n) => "data-autofocus" in n.attrs)[0] ?? null; };
  anchor = dom.document.createElement("button");
  anchor.isConnected = true;
});
afterEach(() => vi.unstubAllGlobals());

const open = () => act(() => render(
  <Popover anchor={anchor} onClose={() => {}}><button type="button" data-autofocus="">Uno</button></Popover>, dom.root
));

it("el foco vuelve al botón que abrió el menú", async () => {
  await open();
  expect(dom.document.activeElement.textContent).toBe("Uno");
  await act(() => render(null, dom.root));
  expect(dom.document.activeElement).toBe(anchor);
});

it("si el toque de fuera lo llevó a otro control, se queda allí", async () => {
  await open();
  const other = dom.document.createElement("input");
  other.focus();
  await act(() => render(null, dom.root));
  expect(dom.document.activeElement).toBe(other);
});
