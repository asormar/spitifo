import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StateBlock } from "./ForYouLists.jsx";
import { fakeDom, tap } from "../shared/fakeDom.testkit.js";

/* R46: «Para ti» sin conexion dice que vuelvas a intentarlo y ofrece hacerlo. */
let dom;
const mount = async (props) => {
  dom = fakeDom();
  vi.stubGlobal("document", dom.document);
  await act(() => render(<StateBlock kind="offline" status={{}} {...props} />, dom.root));
};
afterEach(async () => {
  await act(() => render(null, dom.root));
  vi.unstubAllGlobals();
});

describe("«Para ti» sin conexión (R46)", () => {
  it("dice que vuelvas a intentarlo cuando tengas red y «Reintentar» lo hace", async () => {
    const onRetry = vi.fn();
    await mount({ onRetry });
    expect(dom.root.textContent).toContain("Sin conexión: vuelve a intentarlo cuando tengas red.");
    expect(dom.root.textContent).not.toContain("se completará");
    const button = dom.root.tags("button").find((b) => b.textContent === "Reintentar");
    expect(button).toBeTruthy();
    await act(() => tap(button));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
