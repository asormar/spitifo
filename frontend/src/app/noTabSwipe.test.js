import { expect, it } from "vitest";
import fs from "node:fs";

/* Tabs change only by tapping. The old swipe between them also dragged the
   whole screen while an album carousel was being scrolled (removed 2026-12-14). */
const read = (f) => fs.readFileSync(new URL(f, import.meta.url), "utf8");

it("leaves horizontal drags on the screens to the browser", () => {
  expect(read("./shell.css")).not.toMatch(/^\.screens \{[^}]*touch-action/m);
});

it("never moves the screens with the finger", () => {
  const app = read("./App.jsx");
  expect(app).not.toMatch(/canStartSwipe|swipeTarget|translate3d/);
  expect(app).not.toMatch(/screensRef\.current\.style/);
});
