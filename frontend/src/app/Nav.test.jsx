import { readFileSync } from "node:fs";
import { renderToStringAsync } from "preact-render-to-string";
import { describe, expect, it } from "vitest";
import { TabBar } from "./Nav.jsx";

describe("TabBar con Ajustes abierto (F14)", () => {
  it("con nav.stack en settings y nav.tab en home, «Inicio» tiene aria-current=\"page\"", async () => {
    const nav = { tab: "home", stack: [{ type: "settings" }] };
    expect(nav.stack.at(-1).type).toBe("settings");
    const html = await renderToStringAsync(<TabBar tab={nav.tab} onTab={() => {}} />);
    const inicio = html.match(/<button[^>]*>[\s\S]*?<span>Inicio<\/span><\/button>/)?.[0] ?? "";
    expect(inicio).toContain('aria-current="page"');
    /* La integración: App pasa nav.tab (la pestaña de origen), no
       nav.activeId, que con Ajustes abierto vale "settings". */
    const app = readFileSync(new URL("./App.jsx", import.meta.url), "utf8");
    expect(app).toContain("<TabBar tab={nav.tab} onTab={nav.goTab} />");
    expect(app).not.toContain("<TabBar tab={nav.activeId}");
  });
});
