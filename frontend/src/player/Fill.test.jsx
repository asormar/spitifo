import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { glide } from "./Fill.jsx";
import { __setScreenOff } from "../shared/screenState.js";

/* Un relleno falso con el reloj del test: `animate` guarda los cuadros clave y
   `currentTime` avanza solo, como en el compositor. `seen()` es la escala que
   se veria en pantalla. */
let el;
let anims;
const scaleOf = (transform) => Number(/scaleX\((.*)\)/.exec(transform)?.[1] ?? 1);

const fakeFill = () => {
  anims = [];
  return {
    style: { transform: "scaleX(0)" },
    offsetParent: {},
    animate({ transform, translate, offset }, { duration, fill }) {
      const born = Date.now();
      const a = {
        transform, translate, offset, duration, fill, off: false,
        cancel() { this.off = true; },
        get currentTime() { return this.off ? null : Math.min(Date.now() - born, duration); },
      };
      anims.push(a);
      return a;
    },
  };
};

const seen = () => {
  const a = anims.at(-1);
  const t = a && !a.off ? a.currentTime / a.duration : 1;
  if (!a || a.off || (t >= 1 && a.fill === "none")) return scaleOf(el.style.transform);
  const [from, near, end] = a.transform.map(scaleOf);
  const k = a.offset[1];
  return t < k ? from + ((near - from) * t) / k : near + ((end - near) * (t - k)) / (1 - k || 1);
};

/* `rate`: segundos de cancion por segundo de reloj. Avisa cada 250 ms. */
const play = (from, seconds, { duration = 100, rate = 1 } = {}) => {
  let time = from;
  glide(el, time, duration, true);
  for (let i = 0; i < seconds * 4; i += 1) {
    vi.advanceTimersByTime(250);
    time += 0.25 * rate;
    glide(el, time, duration, true);
  }
  return time;
};

beforeEach(() => {
  vi.useFakeTimers();
  el = fakeFill();
  vi.stubGlobal("getComputedStyle", () => ({ get transform() { return seen(); }, translate: el.style.translate ?? "none" }));
  vi.stubGlobal("DOMMatrix", class { constructor(a) { this.a = a; } });
});
afterEach(() => {
  __setScreenOff(false);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("sonando", () => {
  it("un minuto de avisos del reloj es una sola animacion y no toca el estilo", () => {
    glide(el, 0, 100, true);
    const writes = vi.fn();
    el.style = new Proxy(el.style, { set: (o, k, v) => (writes(k), (o[k] = v), true) });
    play(0, 60);
    expect(anims).toHaveLength(1);
    expect(writes).not.toHaveBeenCalled();
    expect(seen()).toBeCloseTo(0.6, 3);
  });

  it("llega al final con la cancion y se queda lleno", () => {
    play(98, 2);
    vi.advanceTimersByTime(400);
    expect(seen()).toBe(1);
  });

  it("un salto se alcanza sin tiron y queda en el punto nuevo", () => {
    play(10, 5);
    const before = seen();
    glide(el, 60, 100, true);
    expect(seen()).toBeCloseTo(before, 3);
    vi.advanceTimersByTime(240);
    expect(seen()).toBeCloseTo(0.6024, 3);
  });

  it("a otra velocidad nunca se separa del reloj mas de medio segundo", () => {
    for (const rate of [0.5, 1.5, 2]) {
      el = fakeFill();
      const time = play(10, 10, { rate });
      expect(Math.abs(seen() * 100 - time)).toBeLessThan(0.5);
    }
  });

  it("si cambia la duracion, el relleno cambia con ella", () => {
    play(10, 5);
    glide(el, 15, 200, true);
    vi.advanceTimersByTime(240);
    expect(seen()).toBeCloseTo(15.24 / 200, 3);
  });
});

describe("el tirador", () => {
  const knob = (time, running, held) => glide(el, time, 100, running, held, true);

  it("sonando es una sola animacion de `translate`, sin tocar la escala", () => {
    for (let i = 0; i < 40; i += 1) {
      knob(10 + i / 4, true);
      vi.advanceTimersByTime(250);
    }
    expect(anims).toHaveLength(1);
    expect(anims[0].translate[2]).toBe("calc(100cqw - 7px)");
    expect(el.style).toEqual({ transform: "scaleX(0)", translate: "calc(10cqw - 7px)" });
  });

  it("escondido (la barra del escritorio) no se anima ni lee el estilo en cada aviso", () => {
    const box = vi.fn(() => null);
    Object.defineProperty(el, "offsetParent", { get: box });
    for (let i = 0; i < 40; i += 1) {
      knob(10 + i / 4, true);
      vi.advanceTimersByTime(250);
    }
    expect(anims).toHaveLength(0);
    expect(box).toHaveBeenCalledOnce();
  });

  it("arrastrando persigue al dedo como siempre y no sigue solo", () => {
    knob(50, true, true);
    expect(el.style.translate).toBe("calc(50cqw - 7px)");
    expect(anims[0].duration).toBeCloseTo(180);
    expect(anims[0].fill).toBe("none");
  });
});

describe("recien montado", () => {
  it("sin `transform` en linea baja desde lleno; llevado, aparece en su sitio", () => {
    delete el.style.transform;
    glide(el, 20, 100, false);
    expect(seen()).toBe(1);
    vi.advanceTimersByTime(240);
    expect(seen()).toBe(0.2);
    el = fakeFill();
    glide(el, 20, 100, true, true);
    expect(seen()).toBe(0.2);
    glide(el, 20.25, 100, true);
    vi.advanceTimersByTime(240);
    expect(seen()).toBeCloseTo(0.2049, 3);
  });
});

describe("parar", () => {
  it("en pausa (o esperando datos) se detiene en el punto del reloj", () => {
    const time = play(10, 5);
    glide(el, time, 100, false);
    vi.advanceTimersByTime(60_000);
    expect(seen()).toBeCloseTo(time / 100, 5);
    expect(el.style.transform).toBe(`scaleX(${time / 100})`);
  });

  it("si el audio se cuelga sin avisar, el relleno no sigue solo", () => {
    const time = play(10, 5);
    vi.advanceTimersByTime(60_000);
    expect(seen()).toBeCloseTo(time / 100, 5);
    glide(el, time + 0.25, 100, true);
    vi.advanceTimersByTime(240);
    expect(seen()).toBeCloseTo((time + 0.49) / 100, 3);
  });

  it("el dedo lo lleva al sitio en el acto", () => {
    play(10, 5);
    glide(el, 80, 100, false, true);
    expect(seen()).toBe(0.8);
    expect(anims.at(-1).off).toBe(true);
  });
});

describe("sin animacion", () => {
  const still = () => {
    glide(el, 40, 100, true);
    glide(el, 40.25, 100, true);
    expect(anims.every((a) => a.off)).toBe(true);
    expect(el.style.transform).toBe("scaleX(0.4025)");
  };

  it("movimiento reducido", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    still();
  });

  it("tapada: va al dia sin animar, y al volver se desliza otra vez", () => {
    vi.stubGlobal("document", { visibilityState: "hidden", documentElement: { toggleAttribute() {} } });
    glide(el, 10, 100, true);
    vi.advanceTimersByTime(300_000);
    still();
    document.visibilityState = "visible";
    glide(el, 40.5, 100, true);
    vi.advanceTimersByTime(240);
    expect(seen()).toBeCloseTo(0.4074, 3);
  });

  it("un navegador sin `animate`", () => {
    delete el.animate;
    still();
  });

  it("duracion desconocida o infinita: vacia y quieta", () => {
    for (const duration of [0, undefined, NaN, Infinity]) {
      glide(el, 12, duration, true);
      expect(el.style.transform).toBe("scaleX(0)");
    }
    vi.advanceTimersByTime(5000);
    expect(seen()).toBe(0);
    expect(anims.every((a) => a.duration === 240)).toBe(true);
  });
});
