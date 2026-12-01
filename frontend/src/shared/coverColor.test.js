import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dominantColor, headerTones, loadCoverTones } from "./coverColor.js";

const css = readFileSync(new URL("./tokens.css", import.meta.url), "utf8");
const block = (selector) => {
  const start = css.indexOf(`${selector} {`);
  const body = css.slice(start, css.indexOf("\n}", start));
  return Object.fromEntries([...body.matchAll(/(--[a-z0-9-]+):\s*(#[0-9a-f]{6});/gi)].map((m) => [m[1], rgb(m[2])]));
};
/* "#rrggbb" de tokens.css y "rgb(r,g,b)" de headerTones. */
function rgb(css) {
  return css.startsWith("#")
    ? [1, 3, 5].map((i) => parseInt(css.slice(i, i + 2), 16))
    : css.match(/\d+/g).map(Number);
}
const lum = (c) => {
  const [r, g, b] = c.map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
const mix = (a, b, share) => a.map((v, i) => v * share + b[i] * (1 - share));

const light = block(":root");
const dark = { ...light, ...block(':root[data-theme="dark"]') };
/* El suelo mas dificil de cada tema: la pagina en claro y la hoja en oscuro. */
const BASES = { l: [light, ["--bg", "--s1"]], d: [dark, ["--bg", "--s1"]] };

const pixels = (...groups) =>
  Uint8ClampedArray.from(groups.flatMap(([n, c, a = 255]) => Array.from({ length: n }, () => [...c, a]).flat()));

describe("dominantColor", () => {
  it("takes the colour with the most pixels, not the average of the picture", () => {
    expect(dominantColor(pixels([40, [200, 20, 20]], [24, [20, 20, 200]]))).toEqual([200, 20, 20]);
  });

  it("groups near shades together and averages them", () => {
    const data = pixels([20, [200, 100, 40]], [20, [204, 104, 44]], [24, [10, 10, 10]]);
    expect(dominantColor(data)).toEqual([202, 102, 42]);
  });

  it("prefers the most common colourful group over black, white or grey borders", () => {
    const data = pixels([40, [8, 8, 8]], [12, [250, 250, 248]], [8, [210, 40, 120]], [4, [30, 160, 90]]);
    expect(dominantColor(data)).toEqual([210, 40, 120]);
  });

  it("keeps the grey when hardly any pixel has colour", () => {
    expect(dominantColor(pixels([60, [120, 120, 124]], [4, [200, 30, 30]]))).toEqual([120, 120, 124]);
  });

  it("ignores transparent pixels and gives nothing for an empty picture", () => {
    expect(dominantColor(pixels([60, [0, 0, 0], 0], [4, [9, 99, 199]]))).toEqual([9, 99, 199]);
    expect(dominantColor(pixels([64, [0, 0, 0], 0]))).toBeNull();
  });
});

describe("headerTones", () => {
  const colours = [
    [0, 0, 0], [255, 255, 255], [255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 235, 0],
    [128, 128, 128], [224, 90, 138], [230, 162, 60], [20, 24, 60],
  ];

  it.each(colours)("keeps title and data line at AA in both themes for rgb(%i, %i, %i)", (r, g, b) => {
    const tones = headerTones([r, g, b]);
    for (const [theme, [tokens, bases]] of Object.entries(BASES)) {
      for (const base of bases) {
        const peak = mix(rgb(tones[theme]), tokens[base], 0.55);
        expect(ratio(tokens["--mut"], peak)).toBeGreaterThanOrEqual(4.5);
        expect(ratio(tokens["--ink"], peak)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("leaves a colour that already passes as it is", () => {
    expect(headerTones([20, 24, 60]).d).toBe("rgb(20,24,60)");
    expect(headerTones([250, 240, 244]).l).toBe("rgb(250,240,244)");
  });

  it("changes only the brightness needed, keeping the hue", () => {
    const [r, g, b] = rgb(headerTones([224, 40, 40]).l);
    expect(r).toBeGreaterThan(g);
    expect(g).toBe(b);
  });
});

/* El respaldo en CSS: el color de genero de coverTone, rebajado al 40 % sobre
   el suelo y luego al 55 % de la cabecera. */
describe("coverTone fallback", () => {
  it.each(Object.entries(BASES))("keeps AA with the 16 genre colours (%s)", (_t, [tokens, bases]) => {
    for (let i = 0; i < 16; i++) {
      for (const base of bases) {
        const tone = mix(tokens[`--genre-${i}`], tokens[base], 0.4);
        expect(ratio(tokens["--mut"], mix(tone, tokens[base], 0.55))).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});

describe("loadCoverTones", () => {
  /* Image y canvas del navegador, lo justo para leer 8x8 pixeles. */
  const browser = ({ data = pixels([64, [200, 20, 20]]), fail = false, taint = false } = {}) => {
    const images = [];
    vi.stubGlobal("Image", class {
      constructor() {
        images.push(this);
      }
      set src(url) {
        this.url = url;
        queueMicrotask(() => (fail ? this.onerror() : this.onload()));
      }
    });
    vi.stubGlobal("document", {
      createElement: () => ({
        getContext: () => ({
          drawImage: vi.fn(),
          getImageData: () => {
            if (taint) throw new Error("SecurityError");
            return { data };
          },
        }),
      }),
    });
    return images;
  };
  afterEach(() => vi.unstubAllGlobals());

  it("asks for the picture with CORS and returns one tone per theme", async () => {
    const images = browser();
    const tones = await loadCoverTones("https://x/a.jpg");
    expect(images[0].crossOrigin).toBe("anonymous");
    expect(tones).toEqual(headerTones([200, 20, 20]));
  });

  it("reads each URL once", async () => {
    const images = browser();
    await loadCoverTones("https://x/b.jpg");
    await loadCoverTones("https://x/b.jpg");
    expect(images).toHaveLength(1);
  });

  it("gives nothing, so coverTone stays, when the picture fails or the canvas is tainted", async () => {
    browser({ fail: true });
    expect(await loadCoverTones("https://x/c.jpg")).toBeNull();
    browser({ taint: true });
    expect(await loadCoverTones("https://x/d.jpg")).toBeNull();
  });

  it("tries a failed URL again", async () => {
    browser({ fail: true });
    await loadCoverTones("https://x/e.jpg");
    browser();
    expect(await loadCoverTones("https://x/e.jpg")).not.toBeNull();
  });

  it("keeps at most 100 URLs", async () => {
    const images = browser();
    for (let i = 0; i <= 100; i++) await loadCoverTones(`https://x/many-${i}.jpg`);
    await loadCoverTones("https://x/many-0.jpg");
    expect(images).toHaveLength(102);
  });
});
