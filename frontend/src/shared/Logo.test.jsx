import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import Logo from "./Logo.jsx";

/* Chromium repinta en el hilo principal un <svg> con animacion: el que gira
   tiene que ser la caja que lo envuelve. */
describe("el disco de la marca", () => {
  it("gira la caja, nunca el <svg>", () => {
    const html = renderToStaticMarkup(<Logo spinning />);
    expect(html).toMatch(/<span class="logo__o is-spin"[^>]*><svg viewBox/);
    expect(html).not.toMatch(/<svg[^>]*class/);
  });

  it("en pausa conserva la caja, y con ella el angulo", () => {
    expect(renderToStaticMarkup(<Logo />)).toMatch(/<span class="logo__o"[^>]*><svg/);
  });
});
