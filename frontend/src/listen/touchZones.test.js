import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

/* L1: los botones sueltos de la biblioteca miden 48 px (`--hit`). */
it.each([["./listen.css", ".lhead__new"], ["./pages.css", ".hback"]])("%s: %s mide --hit", (file, selector) => {
  const css = readFileSync(new URL(file, import.meta.url), "utf8");
  const body = css.match(new RegExp(`\\n\\${selector}\\s*\\{([^}]*)\\}`))[1];
  expect(body).toMatch(/[^-]width:\s*var\(--hit\);/);
  expect(body).toMatch(/[^-]height:\s*var\(--hit\);/);
});
