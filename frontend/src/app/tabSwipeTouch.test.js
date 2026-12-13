import { expect, it } from "vitest";
import fs from "node:fs";

/* With touch-action: auto the WebView claims a horizontal drag for itself and
   sends pointercancel after ~15 px, so the tab swipe in App.jsx never ends on
   a real phone (seen on a Pixel, 2026-12-13). jsdom cannot reproduce it. */
it("leaves horizontal drags on the screens to the tab swipe", () => {
  const css = fs.readFileSync(new URL("./shell.css", import.meta.url), "utf8");
  const rule = css.match(/^\.screens \{([^}]*)\}/m)?.[1] ?? "";
  expect(rule).toMatch(/touch-action: pan-y pinch-zoom;/);
});
