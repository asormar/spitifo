import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEngine, engine as shared, enqueueAll, prefetchKey } from "./engine.js";
import { setCrossfade } from "./playbackSettings.js";

/* El motor se prueba con fundidos de 4-6 s, cuyas rampas se leen mejor; el
   tope de 2 s de Ajustes se prueba en playbackSettings.test.js. Aqui el valor
   pedido llega al motor sin recortar. */
const xfade = vi.hoisted(() => ({ seconds: 0, skip: true }));
vi.mock("./playbackSettings.js", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    setCrossfade: (seconds) => {
      xfade.seconds = Math.max(0, Number(seconds) || 0);
      return real.setCrossfade(seconds);
    },
    effectiveCrossfade: (value = xfade.seconds, reduce = real.prefersReducedMotion()) =>
      reduce ? 0 : value,
    getSkipSilence: () => xfade.skip,
  };
});

/* <audio> falso: solo lo que el motor usa (EventTarget + campos y metodos del
   HTMLMediaElement). `play()` dispara play y playing de forma sincrona, como
   hace el navegador cuando el archivo ya esta en cache. */
class FakeAudio extends EventTarget {
  constructor() {
    super();
    this.paused = true;
    this.currentTime = 0;
    this.duration = NaN;
    this.volume = 1;
    this.muted = false;
    this.srcSets = 0;
    this._src = "";
  }

  get src() {
    return this._src;
  }

  set src(value) {
    this._src = value;
    this.srcSets += 1;
  }

  play() {
    this.paused = false;
    this.dispatchEvent(new Event("play"));
    this.dispatchEvent(new Event("playing"));
    return Promise.resolve();
  }

  pause() {
    this.paused = true;
    this.dispatchEvent(new Event("pause"));
  }
}

const track = (key, kind = "library") => ({
  key,
  src: `/audio/${key}`,
  title: `Title ${key}`,
  meta: `Meta ${key}`,
  duration: 180,
  artwork: null,
  kind,
  label: `Title ${key}`,
});

const A = track("a");
const B = track("b");
const C = track("c");
const D = track("d");
const PREVIEW = track("preview", "preview");

function setup({ random, reply = () => Promise.resolve() } = {}) {
  const audios = [];
  const fetches = [];
  const silenceFetches = [];
  let started = 0;
  const engine = createEngine({
    createAudio: () => {
      const a = new FakeAudio();
      audios.push(a);
      return a;
    },
    fetchFn: (url, init) => {
      (String(url).includes("/silence?") ? silenceFetches : fetches).push({ url, init });
      return reply(url, init);
    },
    onPlayStart: () => {
      started += 1;
    },
    ...(random ? { random } : {}),
  });
  return { engine, audios, fetches, silenceFetches, audio: () => audios[0], started: () => started };
}

describe("ciclo de vida del elemento", () => {
  it("does not create an Audio at import time", async () => {
    /* El singleton usa `new Audio()` por defecto: si el modulo lo construyera
       al importar, este archivo ni siquiera cargaria en Node. El stub lo hace
       explicito: importar no puede instanciar nada. */
    let created = 0;
    vi.stubGlobal(
      "Audio",
      class {
        constructor() {
          created += 1;
        }
      }
    );
    vi.resetModules();
    const mod = await import("./engine.js");
    expect(created).toBe(0);
    expect(mod.engine.getState().track).toBeNull();
    vi.unstubAllGlobals();
  });

  it("creates the element lazily on the first play", () => {
    const { engine, audios } = setup();
    expect(audios).toHaveLength(0);
    engine.play(A);
    expect(audios).toHaveLength(1);
  });
});

describe("play", () => {
  it("sets track, queue, index and src", () => {
    const { engine, audio } = setup();
    engine.play(B, { queue: [A, B, C], index: 1 });
    const s = engine.getState();
    expect(s.track).toBe(B);
    expect(s.queue).toEqual([A, B, C]);
    expect(s.index).toBe(1);
    expect(s.time).toBe(0);
    expect(s.failed).toBe(false);
    expect(audio().src).toBe(B.src);
    expect(audio().volume).toBeCloseTo(0.8);
  });

  it("goes to playing through the events", () => {
    const { engine } = setup();
    engine.play(A);
    expect(engine.getState().playing).toBe(true);
    expect(engine.getState().buffering).toBe(false);
  });

  it("resumes the same track without reloading the src", () => {
    const { engine, audio } = setup();
    engine.play(A);
    const sets = audio().srcSets;
    engine.pause();
    expect(engine.getState().playing).toBe(false);
    engine.play(A);
    expect(audio().srcSets).toBe(sets);
    expect(engine.getState().playing).toBe(true);
  });

  it("restart reloads the same track from 0 with the new queue", () => {
    const { engine, audio } = setup();
    engine.play(A, { queue: [A, B] });
    engine.seek(30);
    const sets = audio().srcSets;
    engine.play(A, { queue: [A, C, D], index: 0, restart: true });
    const s = engine.getState();
    expect(audio().srcSets).toBe(sets + 1);
    expect(s.queue).toEqual([A, C, D]);
    expect(s.index).toBe(0);
    expect(s.time).toBe(0);
  });

  it("restart with shuffle on puts the requested track first", () => {
    const { engine } = setup({ random: () => 0 });
    engine.setShuffle(true);
    engine.play(C, { queue: [A, B, C] });
    engine.play(C, { queue: [A, B, C, D], index: 2, restart: true });
    const s = engine.getState();
    expect(s.queue[0]).toBe(C);
    expect(s.index).toBe(0);
    expect(s.queue).toHaveLength(4);
  });

  it("falls back to a single-track queue when the track is not in it", () => {
    const { engine } = setup();
    engine.play(C, { queue: [A, B] });
    expect(engine.getState().queue).toEqual([C]);
    expect(engine.getState().index).toBe(0);
  });

  it("resumes from `at` seconds after setting the src", () => {
    const { engine, audio } = setup();
    engine.play(B, { queue: [A, B, C], index: 1, at: 42 });
    expect(audio().src).toBe(B.src);
    expect(audio().currentTime).toBe(42);
    expect(engine.getState().time).toBe(42);
    expect(engine.getState().index).toBe(1);
  });

  it("ignores an `at` that is not inside the track", () => {
    const { engine, audio } = setup();
    engine.play(A, { at: 179.5 });
    expect(audio().currentTime).toBe(0);
    expect(engine.getState().time).toBe(0);
    engine.play(B, { at: -5 });
    expect(audio().currentTime).toBe(0);
    engine.play(C, { at: "nope" });
    expect(audio().currentTime).toBe(0);
  });

  it("starts from 0 when no `at` is given", () => {
    const { engine } = setup();
    engine.play(A, { at: 30 });
    expect(engine.getState().time).toBe(30);
    engine.play(B);
    expect(engine.getState().time).toBe(0);
  });
});

describe("ended", () => {
  /* El navegador avisa `pause` (con `ended` ya a true) antes de `ended`. Si el
     estado pasa por "en pausa", Android le quita a la app el primer plano y en
     segundo plano no puede cargar la siguiente. */
  it("never reports a pause between a track and a next one that is not preloaded", () => {
    const { engine, audio } = setup();
    engine.play(A, { queue: [A, PREVIEW], index: 0 });
    const idle = [];
    engine.subscribe(() => {
      const s = engine.getState();
      if (!s.playing && !s.buffering) idle.push(s.track.key);
    });

    audio().ended = true;
    audio().pause();
    audio().ended = false;
    audio().dispatchEvent(new Event("ended"));

    expect(engine.getState().track).toBe(PREVIEW);
    expect(engine.getState().playing).toBe(true);
    expect(idle).toEqual([]);
  });

  it("reports the pause when the last track ends", () => {
    const { engine, audio } = setup();
    engine.play(A, { queue: [A], index: 0 });

    audio().ended = true;
    audio().pause();
    audio().dispatchEvent(new Event("ended"));

    expect(engine.getState()).toMatchObject({ playing: false, buffering: false, time: 0 });
  });

  it("advances to the next track", () => {
    const { engine, audio } = setup();
    engine.play(A, { queue: [A, B, C] });
    audio().currentTime = 179;
    audio().dispatchEvent(new Event("ended"));
    const s = engine.getState();
    expect(s.track).toBe(B);
    expect(s.index).toBe(1);
    expect(s.time).toBe(0);
    expect(audio().src).toBe(B.src);
  });

  it("stops and rewinds on the last track", () => {
    const { engine, audio } = setup();
    engine.play(B, { queue: [A, B], index: 1 });
    audio().currentTime = 179;
    audio().dispatchEvent(new Event("ended"));
    const s = engine.getState();
    expect(s.track).toBe(B);
    expect(s.playing).toBe(false);
    expect(s.time).toBe(0);
    expect(audio().currentTime).toBe(0);
  });
});

describe("next / prev", () => {
  it("next advances and stops at the end", () => {
    const { engine } = setup();
    engine.play(A, { queue: [A, B, C] });
    expect(engine.next()).toBe(true);
    expect(engine.getState().track).toBe(B);
    expect(engine.next()).toBe(true);
    expect(engine.getState().track).toBe(C);
    expect(engine.next()).toBe(false);
    expect(engine.getState().track).toBe(C);
  });

  it("prev restarts the current track after three seconds", () => {
    const { engine, audio } = setup();
    engine.play(B, { queue: [A, B] });
    audio().currentTime = 5;
    audio().dispatchEvent(new Event("timeupdate"));
    engine.prev();
    expect(engine.getState().track).toBe(B);
    expect(engine.getState().time).toBe(0);
    expect(audio().currentTime).toBe(0);
  });

  it("prev goes back before three seconds", () => {
    const { engine, audio } = setup();
    engine.play(B, { queue: [A, B] });
    audio().currentTime = 2;
    audio().dispatchEvent(new Event("timeupdate"));
    engine.prev();
    expect(engine.getState().track).toBe(A);
    expect(engine.getState().index).toBe(0);
  });
});

describe("seek", () => {
  it("clamps to the duration and updates the time immediately", () => {
    const { engine, audio } = setup();
    engine.play(A);
    engine.seek(999);
    expect(audio().currentTime).toBe(180);
    expect(engine.getState().time).toBe(180);
    engine.seek(-4);
    expect(engine.getState().time).toBe(0);
  });
});

describe("prefetch", () => {
  it("posts the next two library keys once each", () => {
    const { engine, fetches } = setup();
    engine.play(A, { queue: [A, B, C] });
    expect(fetches).toHaveLength(2);
    expect(fetches.map((f) => f.url)).toEqual(["/api/prefetch", "/api/prefetch"]);
    expect(fetches.map((f) => f.init.method)).toEqual(["POST", "POST"]);
    expect(fetches.map((f) => JSON.parse(f.init.body))).toEqual([
      { key: B.key, keep: [] },
      { key: C.key, keep: [] },
    ]);
  });

  /* El backend descarta claves cuando tiene la cola llena: solo se recuerdan
     las dos siguientes de la actual, para poder pedirlas otra vez. */
  it("asks again for a key once it is among the next two again", () => {
    const { engine, fetches } = setup();
    engine.play(A, { queue: [A, B, C, D] });
    engine.playAt(3);
    fetches.length = 0;
    engine.playAt(0);
    expect(fetches.map((f) => JSON.parse(f.init.body).key)).toEqual([B.key, C.key]);
  });

  it("only asks for the new key while the window slides", () => {
    const { engine, fetches } = setup();
    engine.play(A, { queue: [A, B, C, D] });
    fetches.length = 0;
    engine.next();
    expect(fetches.map((f) => JSON.parse(f.init.body).key)).toEqual([D.key]);
    /* B paso a ser la actual: al volver atras es otra vez la siguiente. */
    fetches.length = 0;
    engine.playAt(0);
    expect(fetches.map((f) => JSON.parse(f.init.body).key)).toEqual([B.key]);
  });

  /* X39: el backend puede perder una clave despues del 202 (cola llena, fallo
     en segundo plano, cache llena). La que sigue entre las siguientes viaja en
     `keep` con la nueva, sin peticiones de mas. */
  it("sends the keys still ahead along with the new one", () => {
    const { engine, fetches } = setup();
    engine.play(A, { queue: [A, B, C, D] });
    fetches.length = 0;
    engine.next();
    expect(fetches.map((f) => JSON.parse(f.init.body))).toEqual([
      { key: D.key, keep: [C.key] },
    ]);
  });

  it("makes the same requests as before while the queue plays through", () => {
    const { engine, fetches } = setup();
    engine.play(A, { queue: [A, B, C, D] });
    for (let i = 0; i < 3; i += 1) {
      engine.pause();
      engine.resume();
      engine.next();
    }
    expect(fetches.map((f) => JSON.parse(f.init.body).key)).toEqual([B.key, C.key, D.key]);
  });

  /* X01: una clave que fallo se pide UNA vez mas, no queda como pedida. */
  const resumeAfterReply = async (engine, times) => {
    for (let i = 0; i < times; i += 1) {
      await new Promise((done) => setTimeout(done));
      engine.pause();
      engine.resume();
    }
  };

  describe.each([
    ["the request is rejected", () => Promise.reject(new Error("sin red"))],
    ["the server answers an error", () => Promise.resolve({ ok: false, status: 503 })],
    ["fetch throws", () => { throw new Error("sin fetch"); }],
  ])("when %s", (_, reply) => {
    it("asks once more on the next playing, and no more", async () => {
      const { engine, fetches } = setup({ reply });
      engine.play(A, { queue: [A, B] });
      expect(fetches).toHaveLength(1);
      await resumeAfterReply(engine, 4);
      expect(fetches).toHaveLength(2);
    });

    it("gets a new retry after leaving the window and coming back", async () => {
      const { engine, fetches } = setup({ reply });
      engine.play(A, { queue: [A, B] });
      await resumeAfterReply(engine, 3);
      engine.next();
      fetches.length = 0;
      engine.playAt(0);
      await resumeAfterReply(engine, 3);
      expect(fetches).toHaveLength(2);
    });
  });

  it("a retry that works is not asked a third time", async () => {
    let calls = 0;
    const { engine, fetches } = setup({
      reply: () => Promise.resolve({ ok: (calls += 1) > 1 }),
    });
    engine.play(A, { queue: [A, B] });
    await resumeAfterReply(engine, 4);
    expect(fetches).toHaveLength(2);
  });

  it("never prefetches previews", () => {
    const { engine, fetches } = setup();
    engine.play(A, { queue: [A, PREVIEW] });
    expect(fetches).toHaveLength(0);
  });

  it("never prefetches when there is no next track", () => {
    const { engine, fetches } = setup();
    engine.play(B, { queue: [A, B], index: 1 });
    expect(fetches).toHaveLength(0);
  });
});

describe("volume", () => {
  it("applies volume and silence to the element", () => {
    const { engine, audio } = setup();
    engine.setVolume(0.35);
    expect(engine.getState().volume).toBeCloseTo(0.35);
    expect(engine.getState().muted).toBe(false);
    expect(audio().volume).toBeCloseTo(0.35);

    engine.setVolume(0);
    expect(engine.getState().muted).toBe(true);
    expect(audio().muted).toBe(true);
  });

  it("unmuting from 0 restores 0.8", () => {
    const { engine } = setup();
    engine.setVolume(0);
    engine.toggleMute();
    expect(engine.getState().volume).toBeCloseTo(0.8);
    expect(engine.getState().muted).toBe(false);
    engine.toggleMute();
    expect(engine.getState().muted).toBe(true);
    expect(engine.getState().volume).toBeCloseTo(0.8);
  });
});

describe("onPlayStart", () => {
  it("runs on play and on resume", () => {
    const { engine, started } = setup();
    engine.play(A);
    expect(started()).toBe(1);
    engine.pause();
    engine.resume();
    expect(started()).toBe(2);
  });
});

describe("subscribe", () => {
  it("notifies only when something changed, and stops on unsubscribe", () => {
    const { engine } = setup();
    let n = 0;
    const off = engine.subscribe(() => {
      n += 1;
    });
    engine.setVolume(0.5);
    expect(n).toBe(1);
    /* Misma foto: no se emite. */
    engine.setVolume(0.5);
    expect(n).toBe(1);
    engine.setVolume(0.6);
    expect(n).toBe(2);
    off();
    engine.setVolume(0.7);
    expect(n).toBe(2);
  });
});

describe("queue edits", () => {
  it("playNext inserts after the current track and removes a later duplicate", () => {
    const { engine } = setup();
    engine.play(A, { queue: [A, B, C] });
    expect(engine.playNext(A)).toBe(false);
    expect(engine.playNext(C)).toBe(true);
    expect(engine.getState().queue.map((t) => t.key)).toEqual(["a", "c", "b"]);
    expect(engine.getState().index).toBe(0);
  });

  it("playNext and enqueue start playback when nothing is loaded", () => {
    const first = setup();
    expect(first.engine.playNext(A)).toBe(true);
    expect(first.engine.getState().track).toBe(A);
    expect(first.audio().src).toBe(A.src);

    const second = setup();
    expect(second.engine.enqueue(B)).toBe(true);
    expect(second.engine.getState().track).toBe(B);
    expect(second.audio().src).toBe(B.src);
  });

  it("enqueue appends and refuses the current or an upcoming track", () => {
    const { engine } = setup();
    engine.play(A, { queue: [A, B] });
    expect(engine.enqueue(B)).toBe(false);
    expect(engine.enqueue(A)).toBe(false);
    expect(engine.enqueue(C)).toBe(true);
    expect(engine.getState().queue.map((t) => t.key)).toEqual(["a", "b", "c"]);
    expect(engine.enqueue(C)).toBe(false);
  });

  it("enqueueAll anade todas al final, sin repetir, y el aviso dice lo que paso", () => {
    const play = vi.spyOn(shared, "getState");
    const enqueue = vi.spyOn(shared, "enqueue");
    play.mockReturnValue({ track: A });
    enqueue.mockReturnValueOnce(true).mockReturnValueOnce(false);
    expect(enqueueAll([B, C])).toBe("Añadidas a la cola");
    enqueue.mockReturnValue(false);
    expect(enqueueAll([B, C])).toBe("Ya están en la cola");
    play.mockReturnValue({ track: null });
    enqueue.mockReturnValue(true);
    expect(enqueueAll([B])).toBe("Reproduciendo");
    vi.restoreAllMocks();
  });

  it("move reorders only the upcoming part", () => {
    const { engine } = setup();
    engine.play(A, { queue: [A, B, C] });
    expect(engine.move(1, 2)).toBe(true);
    expect(engine.getState().queue.map((t) => t.key)).toEqual(["a", "c", "b"]);
    /* Ni la actual ni una posicion fuera de la cola se pueden mover. */
    expect(engine.move(0, 2)).toBe(false);
    expect(engine.move(1, 0)).toBe(false);
    expect(engine.move(1, 3)).toBe(false);
    expect(engine.getState().queue.map((t) => t.key)).toEqual(["a", "c", "b"]);
  });

  it("removeAt before the current track keeps it and fixes the index", () => {
    const { engine } = setup();
    engine.play(C, { queue: [A, B, C] });
    expect(engine.removeAt(1)).toBeTruthy();
    expect(engine.getState().track).toBe(C);
    expect(engine.getState().index).toBe(1);
    expect(engine.getState().queue.map((t) => t.key)).toEqual(["a", "c"]);
    expect(engine.removeAt(1)).toBe(false);
    expect(engine.removeAt(9)).toBe(false);
  });
});

describe("purge", () => {
  it("saca las claves borradas de la cola sin tocar la actual", () => {
    const { engine } = setup();
    engine.play(C, { queue: [A, B, C, D] });
    expect(engine.purge([B.key, D.key])).toBe(2);
    const s = engine.getState();
    expect(s.track).toBe(C);
    expect(s.index).toBe(1);
    expect(s.queue.map((t) => t.key)).toEqual(["a", "c"]);
  });

  it("salta a la siguiente que sobrevive si borran la que suena", () => {
    const { engine, audio } = setup();
    engine.play(A, { queue: [A, B, C, D] });
    engine.purge([A.key, B.key]);
    const s = engine.getState();
    expect(s.track).toBe(C);
    expect(s.index).toBe(0);
    expect(s.queue.map((t) => t.key)).toEqual(["c", "d"]);
    expect(audio().src).toBe(C.src);
    expect(s.playing).toBe(true);
  });

  it("se detiene si no queda ninguna despues de la que suena", () => {
    const { engine, audio } = setup();
    const events = [];
    engine.onTrackEvent((e) => events.push(e));
    engine.play(C, { queue: [A, B, C] });
    audio().currentTime = 50;
    expect(engine.purge([C.key])).toBe(1);
    const s = engine.getState();
    expect(s.track).toBeNull();
    expect(s.index).toBe(-1);
    expect(s.playing).toBe(false);
    expect(s.queue.map((t) => t.key)).toEqual(["a", "b"]);
    expect(audio().currentTime).toBe(0);
    expect(events.at(-1).type).toBe("end");
  });

  /* Borrada y vuelta a bajar con la misma clave: es otro archivo. */
  it("pide otra vez el adelanto de una clave borrada que vuelve", () => {
    const { engine, audio, fetches } = setup();
    engine.play(A, { queue: [A, B, C] });
    engine.purge([B.key]);
    engine.playNext(B);
    fetches.length = 0;
    audio().dispatchEvent(new Event("playing"));
    expect(fetches.map((f) => JSON.parse(f.init.body).key)).toEqual([B.key]);
  });

  it("no hace nada si ninguna clave esta en la cola", () => {
    const { engine } = setup();
    engine.play(A, { queue: [A, B] });
    const before = engine.getState();
    expect(engine.purge(["otra"])).toBe(0);
    expect(engine.getState()).toBe(before);
  });
});

describe("shuffle", () => {
  it("keeps the current track first and every other track once", () => {
    const { engine } = setup({ random: () => 0 });
    engine.play(B, { queue: [A, B, C, D] });
    expect(engine.setShuffle(true)).toBe(true);
    const s = engine.getState();
    expect(s.shuffle).toBe(true);
    expect(s.index).toBe(0);
    expect(s.queue[0]).toBe(B);
    expect(s.queue).toHaveLength(4);
    expect(new Set(s.queue.map((t) => t.key))).toEqual(
      new Set(["a", "b", "c", "d"])
    );
    expect(engine.setShuffle(true)).toBe(false);
  });

  it("restores the user order, including tracks enqueued while shuffled", () => {
    const { engine } = setup({ random: () => 0.5 });
    engine.play(A, { queue: [A, B, C] });
    engine.setShuffle(true);
    engine.enqueue(D);
    expect(engine.getState().queue).toHaveLength(4);
    expect(engine.setShuffle(false)).toBe(true);
    const s = engine.getState();
    expect(s.shuffle).toBe(false);
    expect(s.queue.map((t) => t.key)).toEqual(["a", "b", "c", "d"]);
    expect(s.index).toBe(0);
  });

  it("restores the index of the current track when unshuffling", () => {
    const { engine } = setup({ random: () => 0 });
    engine.play(B, { queue: [A, B, C] });
    engine.setShuffle(true);
    expect(engine.getState().index).toBe(0);
    engine.setShuffle(false);
    expect(engine.getState().queue.map((t) => t.key)).toEqual(["a", "b", "c"]);
    expect(engine.getState().index).toBe(1);
  });

  it("playAt jumps inside the shuffled queue without reshuffling it", () => {
    const { engine, audio } = setup({ random: () => 0 });
    engine.play(A, { queue: [A, B, C, D] });
    engine.setShuffle(true);
    const before = engine.getState().queue;
    expect(engine.playAt(2)).toBe(true);
    const s = engine.getState();
    expect(s.queue).toBe(before);
    expect(s.index).toBe(2);
    expect(s.track).toBe(before[2]);
    expect(audio().src).toBe(before[2].src);
    expect(engine.playAt(9)).toBe(false);
    engine.setShuffle(false);
    expect(engine.getState().queue.map((t) => t.key)).toEqual(["a", "b", "c", "d"]);
  });

  it("plays a new queue shuffled with the requested track first", () => {
    const { engine } = setup({ random: () => 0 });
    engine.setShuffle(true);
    engine.play(C, { queue: [A, B, C, D] });
    const s = engine.getState();
    expect(s.queue[0]).toBe(C);
    expect(s.index).toBe(0);
    expect(new Set(s.queue.map((t) => t.key))).toEqual(
      new Set(["a", "b", "c", "d"])
    );
  });
});

describe("repeat", () => {
  it("replays the current track on ended without reloading the src", () => {
    const { engine, audio } = setup();
    engine.play(A, { queue: [A, B] });
    expect(engine.setRepeat("one")).toBe(true);
    const sets = audio().srcSets;
    audio().currentTime = 179;
    audio().dispatchEvent(new Event("ended"));
    const s = engine.getState();
    expect(s.track).toBe(A);
    expect(s.playing).toBe(true);
    expect(audio().currentTime).toBe(0);
    expect(audio().srcSets).toBe(sets);
  });

  it("wraps to the first track on ended with repeat all", () => {
    const { engine, audio } = setup();
    engine.play(C, { queue: [A, B, C], index: 2 });
    engine.setRepeat("all");
    audio().dispatchEvent(new Event("ended"));
    expect(engine.getState().track).toBe(A);
    expect(engine.getState().index).toBe(0);
    expect(audio().src).toBe(A.src);
  });

  it("wraps a one-track queue on ended with repeat all", () => {
    const { engine, audio } = setup();
    engine.play(A);
    engine.setRepeat("all");
    const sets = audio().srcSets;
    audio().dispatchEvent(new Event("ended"));
    expect(engine.getState().track).toBe(A);
    expect(audio().srcSets).toBe(sets + 1);
  });

  it("wraps on a manual next with repeat all", () => {
    const { engine } = setup();
    engine.play(B, { queue: [A, B], index: 1 });
    engine.setRepeat("all");
    expect(engine.next()).toBe(true);
    expect(engine.getState().track).toBe(A);
    expect(engine.getState().index).toBe(0);
  });

  it("manual next still advances with repeat one", () => {
    const { engine } = setup();
    engine.play(A, { queue: [A, B] });
    engine.setRepeat("one");
    expect(engine.next()).toBe(true);
    expect(engine.getState().track).toBe(B);
  });

  it("stops at the end with repeat off", () => {
    const { engine, audio } = setup();
    engine.play(B, { queue: [A, B], index: 1 });
    engine.setRepeat("all");
    engine.setRepeat("off");
    audio().dispatchEvent(new Event("ended"));
    expect(engine.getState().track).toBe(B);
    expect(engine.getState().playing).toBe(false);
  });

  it("cycles off, all, one and rejects unknown modes", () => {
    const { engine } = setup();
    expect(engine.getState().repeat).toBe("off");
    expect(engine.cycleRepeat()).toBe(true);
    expect(engine.getState().repeat).toBe("all");
    expect(engine.cycleRepeat()).toBe(true);
    expect(engine.getState().repeat).toBe("one");
    expect(engine.cycleRepeat()).toBe(true);
    expect(engine.getState().repeat).toBe("off");
    expect(engine.setRepeat("sometimes")).toBe(false);
    expect(engine.getState().repeat).toBe("off");
  });
});

describe("endless and source", () => {
  const mix = { source: "mix:top", endless: true };

  it("wraps with repeat off and keeps the source", () => {
    const { engine, audio } = setup();
    engine.play(B, { queue: [A, B], index: 1, ...mix });
    audio().dispatchEvent(new Event("ended"));
    const s = engine.getState();
    expect(s.track).toBe(A);
    expect(s.index).toBe(0);
    expect(s.repeat).toBe("off");
    expect(s.source).toBe("mix:top");
    expect(s.endless).toBe(true);
  });

  it("reshuffles every lap and never opens with the track just heard", () => {
    const { engine } = setup({ random: () => 0 });
    engine.setShuffle(true);
    engine.play(A, { queue: [A, B, C, D], ...mix });
    for (let lap = 0; lap < 6; lap += 1) {
      const last = engine.getState().queue.at(-1);
      engine.playAt(3);
      expect(engine.getState().track).toBe(last);
      expect(engine.next()).toBe(true);
      const s = engine.getState();
      expect(s.index).toBe(0);
      expect(s.track).not.toBe(last);
      expect(s.queue.at(-1)).toBe(last);
      expect(new Set(s.queue.map((t) => t.key))).toEqual(
        new Set(["a", "b", "c", "d"])
      );
      expect(s.source).toBe("mix:top");
    }
  });

  it("changes the order of the next lap when the random source changes", () => {
    const values = [0.9, 0.9, 0.9, 0, 0, 0, 0.1, 0.1];
    let n = 0;
    const { engine } = setup({ random: () => values[n++ % values.length] });
    engine.setShuffle(true);
    engine.play(A, { queue: [A, B, C, D], ...mix });
    const first = engine.getState().queue.map((t) => t.key);
    engine.playAt(3);
    engine.next();
    expect(engine.getState().queue.map((t) => t.key)).not.toEqual(first);
  });

  it("restarts a one-track queue", () => {
    const { engine, audio } = setup();
    engine.setShuffle(true);
    engine.play(A, { queue: [A], ...mix });
    const sets = audio().srcSets;
    audio().dispatchEvent(new Event("ended"));
    expect(engine.getState().track).toBe(A);
    expect(audio().srcSets).toBe(sets + 1);
  });

  it("with shuffle off loops in order", () => {
    const { engine } = setup();
    engine.play(C, { queue: [A, B, C], index: 2, ...mix });
    engine.next();
    expect(engine.getState().queue.map((t) => t.key)).toEqual(["a", "b", "c"]);
    expect(engine.getState().track).toBe(A);
  });

  it("keeps the source across next, prev, playAt, playNext and enqueue", () => {
    const { engine } = setup();
    engine.play(A, { queue: [A, B, C], ...mix });
    engine.next();
    expect(engine.getState().source).toBe("mix:top");
    engine.seek(0);
    engine.prev();
    engine.playAt(2);
    engine.playNext(D);
    engine.enqueue(PREVIEW);
    const s = engine.getState();
    expect(s.source).toBe("mix:top");
    expect(s.endless).toBe(true);
  });

  it("a plain play clears source and endless, and resuming keeps them", () => {
    const { engine } = setup();
    engine.play(A, { queue: [A, B], ...mix });
    engine.play(A);
    expect(engine.getState().source).toBe("mix:top");
    engine.play(B);
    expect(engine.getState().source).toBeNull();
    expect(engine.getState().endless).toBe(false);
  });

  it("without endless the list ends as before", () => {
    const { engine, audio } = setup();
    engine.play(B, { queue: [A, B], index: 1, source: "mix:all" });
    audio().dispatchEvent(new Event("ended"));
    const s = engine.getState();
    expect(s.track).toBe(B);
    expect(s.playing).toBe(false);
    expect(s.source).toBe("mix:all");
  });

  it("repeat one still wins over endless", () => {
    const { engine, audio } = setup();
    engine.play(A, { queue: [A, B], ...mix });
    engine.setRepeat("one");
    const sets = audio().srcSets;
    audio().dispatchEvent(new Event("ended"));
    expect(engine.getState().track).toBe(A);
    expect(audio().srcSets).toBe(sets);
  });

  it("does not prefetch the wrap candidate while shuffled, and does in order", () => {
    const shuffled = setup({ random: () => 0 });
    shuffled.engine.setShuffle(true);
    shuffled.engine.play(A, { queue: [A, B], ...mix });
    shuffled.engine.playAt(1);
    const before = shuffled.fetches.length;
    shuffled.audio().dispatchEvent(new Event("playing"));
    expect(shuffled.fetches.length).toBe(before);

    const plain = setup();
    plain.engine.play(B, { queue: [A, B], index: 1, ...mix });
    expect(plain.fetches.map((f) => JSON.parse(f.init.body).key)).toEqual(["a"]);
  });
});

describe("stream colgado: aviso y reintento automatico (R2-robustez)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("8 s sin datos avisa 'stalled' y reintenta con una peticion nueva, no resume()", () => {
    const { engine, audio } = setup();
    engine.play(A);
    const setsBefore = audio().srcSets;
    audio().dispatchEvent(new Event("waiting"));
    expect(engine.getState().buffering).toBe(true);
    expect(engine.getState().stalled).toBe(false);
    vi.advanceTimersByTime(7999);
    expect(engine.getState().stalled).toBe(false);
    /* El FakeAudio de este archivo responde a play() de forma sincrona: el
       reintento automatico "recupera" en el mismo instante, asi que lo que se
       observa despues del aviso no es `stalled` (ya volvio a false) sino que
       de verdad recargo el src en vez de limitarse a reanudar. Un espia
       confirma que el aviso si se emitio, aunque fuera transitorio. */
    const seen = [];
    engine.subscribe(() => seen.push(engine.getState().stalled));
    vi.advanceTimersByTime(1);
    expect(seen).toContain(true);
    expect(audio().srcSets).toBe(setsBefore + 1);
    expect(engine.getState().playing).toBe(true);
  });

  it("recuperar antes de los 8 s cancela el aviso, sin reintento", () => {
    const { engine, audio } = setup();
    engine.play(A);
    const setsBefore = audio().srcSets;
    audio().dispatchEvent(new Event("waiting"));
    vi.advanceTimersByTime(4000);
    audio().dispatchEvent(new Event("playing"));
    vi.advanceTimersByTime(10000);
    expect(engine.getState().stalled).toBe(false);
    expect(audio().srcSets).toBe(setsBefore);
  });

  it("un error real durante el buffering cancela el timer del stall", () => {
    const { engine, audio } = setup();
    engine.play(A);
    audio().dispatchEvent(new Event("waiting"));
    audio().dispatchEvent(new Event("error"));
    expect(engine.getState().failed).toBe(true);
    vi.advanceTimersByTime(10000);
    expect(engine.getState().stalled).toBe(false);
  });
});

describe("adelanto de la pista actual (P-time-to-audio-4)", () => {
  /* El backend puede descartar la clave: no se guarda memoria de las pedidas,
     solo se salta la que ya es la actual. */
  it("asks every time for a key that is not the current one, and ignores empty keys", () => {
    const fetchFn = vi.fn(() => Promise.resolve());
    vi.stubGlobal("fetch", fetchFn);
    try {
      expect(prefetchKey("uedades/Tema.mp3")).toBe(true);
      expect(prefetchKey("uedades/Tema.mp3")).toBe(true);
      expect(prefetchKey("")).toBe(false);
      expect(fetchFn).toHaveBeenCalledTimes(2);
      expect(JSON.parse(fetchFn.mock.calls[0][1].body)).toEqual({ key: "uedades/Tema.mp3" });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("adelanto de la que ya es la actual", () => {
  it("does not post it again", () => {
    const fetchFn = vi.fn(() => Promise.resolve());
    vi.stubGlobal("fetch", fetchFn);
    vi.stubGlobal("Audio", class extends EventTarget {
      load() {}
      pause() {}
    });
    try {
      shared.restore(A, [A], 0);
      expect(prefetchKey(A.key)).toBe(false);
      expect(fetchFn).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("canales de suscripcion (P-render-main-thread-3)", () => {
  it("el timeupdate solo despierta a quien escucha el reloj", () => {
    const { engine, audio } = setup();
    let stateHits = 0;
    let timeHits = 0;
    let allHits = 0;
    engine.subscribeState(() => { stateHits += 1; });
    engine.subscribeTime(() => { timeHits += 1; });
    engine.subscribe(() => { allHits += 1; });
    engine.play(A);
    stateHits = 0;
    timeHits = 0;
    allHits = 0;

    audio().currentTime = 5;
    audio().dispatchEvent(new Event("timeupdate"));

    expect(stateHits).toBe(0);
    expect(timeHits).toBe(1);
    expect(allHits).toBe(1);
    expect(engine.getState().time).toBe(5);
  });

  /* X06: `time` cambia a la vez que otro campo y el reloj tiene que enterarse. */
  const at = (time) => {
    const ctx = setup();
    ctx.engine.play(A, { queue: [A] });
    ctx.audio().currentTime = time;
    ctx.audio().dispatchEvent(new Event("timeupdate"));
    const hits = { state: 0, time: [] };
    ctx.engine.subscribeState(() => { hits.state += 1; });
    ctx.engine.subscribeTime(() => { hits.time.push(ctx.engine.getState().time); });
    return { ...ctx, hits };
  };

  it.each([
    ["the last track ends", ({ audio }) => audio().dispatchEvent(new Event("ended")), 0],
    ["another track loads", ({ engine }) => engine.play(B), 0],
    ["a session is restored", ({ engine }) => engine.restore(B, [B], 0, 33), 33],
    ["the playing track is purged", ({ engine }) => engine.purge([A.key]), 0],
    ["a retry reloads elsewhere", ({ engine }) => engine.reloadAt(60), 60],
  ])("wakes the clock once when %s", (_, change, expected) => {
    const ctx = at(120);
    change(ctx);
    expect(ctx.hits.time).toEqual([expected]);
    expect(ctx.hits.state).toBeGreaterThan(0);
  });

  it("does not wake the clock when time stays put", () => {
    const { engine, hits } = at(0);
    engine.play(B);
    expect(hits.time).toEqual([]);
    expect(hits.state).toBeGreaterThan(0);
  });
});

describe("cambio sin silencio y crossfade (P-time-to-audio-8 / R1)", () => {
  /* Como en el navegador: `src` se lee absoluta, y al acabar la pista el
     elemento queda en pausa y avisa `pause` ANTES de `ended`. */
  const absolute = (path) => new URL(path, "http://localhost/").href;

  class ReadyAudio extends FakeAudio {
    constructor() {
      super();
      this.loads = 0;
      this.playError = null;
      /* Con `slow`, play() no llega a `playing`: la pista aun esta arrancando. */
      this.slow = false;
    }

    get src() {
      return this._src && absolute(this._src);
    }

    set src(value) {
      super.src = value;
      this.currentTime = 0;
      this.duration = NaN;
    }

    removeAttribute(name) {
      if (name === "src") this._src = "";
    }

    play() {
      if (this.slow) {
        this.paused = false;
        this.dispatchEvent(new Event("play"));
        return Promise.resolve();
      }
      if (!this.playError) return super.play();
      return Promise.reject(Object.assign(new Error(), { name: this.playError }));
    }

    tick(time) {
      this.currentTime = time;
      this.dispatchEvent(new Event("timeupdate"));
    }

    finish() {
      this.pause();
      this.dispatchEvent(new Event("ended"));
    }

    load() {
      this.loads += 1;
    }

    ready() {
      this.dispatchEvent(new Event("canplay"));
    }
  }

  const setupReady = ({ slow = false, reply = () => Promise.resolve() } = {}) => {
    const audios = [];
    const fetches = [];
    const silenceFetches = [];
    const engine = createEngine({
      createAudio: () => {
        const a = new ReadyAudio();
        a.slow = slow;
        audios.push(a);
        return a;
      },
      fetchFn: (url, init) => {
        (String(url).includes("/silence?") ? silenceFetches : fetches).push({ url, init });
        return reply(url, init);
      },
    });
    return { engine, audios, fetches, silenceFetches };
  };

  const storage = (value) => ({
    getItem: () => value,
    setItem: () => {},
    removeItem: () => {},
  });

  it("preloads the next track and switches without reassigning src", () => {
    const { engine, audios } = setupReady();
    engine.play(A, { queue: [A, B] });
    expect(audios).toHaveLength(2);
    const [first, second] = audios;
    expect(second.src).toBe(absolute(B.src));
    expect(second.loads).toBe(1);
    expect(second.paused).toBe(true);

    second.ready();
    first.dispatchEvent(new Event("ended"));

    expect(engine.getState().track).toBe(B);
    expect(engine.getState().index).toBe(1);
    expect(second.paused).toBe(false);
    /* El src se puso UNA vez (al precargar): no hay segunda peticion ni
       re-decodificacion en el cambio de pista. */
    expect(second.srcSets).toBe(1);
    expect(first.paused).toBe(true);
    /* La pista activa es la nueva: un seek la mueve a ella. */
    engine.seek(12);
    expect(second.currentTime).toBe(12);
  });

  it("falls back to a plain load when the preload is not ready", () => {
    const { engine, audios } = setupReady();
    engine.play(A, { queue: [A, B] });
    const [first] = audios;
    first.dispatchEvent(new Event("ended"));
    expect(engine.getState().track).toBe(B);
    /* Sin `canplay` no se cambia de elemento: se carga en el actual. */
    expect(audios).toHaveLength(2);
    expect(first.src).toBe(absolute(B.src));
    expect(first.srcSets).toBe(2);
  });

  it("ramps volumes when crossfade is on", () => {
    vi.useFakeTimers();
    vi.stubGlobal("localStorage", storage("2"));
    setCrossfade(2);
    vi.stubGlobal("window", {
      matchMedia: () => ({ matches: false }),
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    try {
      const { engine, audios } = setupReady();
      engine.play(A, { queue: [A, B] });
      const [first, second] = audios;
      second.ready();
      first.dispatchEvent(new Event("ended"));

      vi.advanceTimersByTime(1000);
      expect(first.volume).toBeCloseTo(0.4);
      expect(second.volume).toBeCloseTo(0.4);
      vi.advanceTimersByTime(1000);
      expect(first.paused).toBe(true);
      expect(second.volume).toBeCloseTo(0.8);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  /* A -> B ya cambiado al segundo elemento. */
  const swapped = (queue = [A, B, C]) => {
    const t = setupReady();
    t.engine.play(queue[0], { queue });
    const [first, second] = t.audios;
    second.ready();
    first.finish();
    return { ...t, first, second };
  };

  /* A -> B con A ya oida (dio canplay): A queda en `back` y C se precarga. */
  const setupReadyPlayed = (queue) => {
    setCrossfade(0); // cambio en seco: el que sale se pausa en el acto
    const t = setupReady();
    t.engine.play(queue[0], { queue });
    const [first, second] = t.audios;
    first.ready();
    second.ready();
    first.finish();
    return { ...t, first, second };
  };

  const withCrossfade = (seconds, fn) => () => {
    vi.useFakeTimers();
    vi.stubGlobal("localStorage", storage(String(seconds)));
    setCrossfade(seconds);
    try {
      fn();
    } finally {
      setCrossfade(0);
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  };

  it("after the swap the clock and the duration follow the new element", () => {
    const { engine, second } = swapped();
    expect(engine.getState().playing).toBe(true);
    second.duration = 200;
    second.dispatchEvent(new Event("durationchange"));
    second.tick(7);
    expect(engine.getState().time).toBe(7);
    expect(engine.getState().duration).toBe(200);
    second.pause();
    expect(engine.getState().playing).toBe(false);
  });

  it("takes the duration the preloaded element already knows", () => {
    const { engine, audios } = setupReady();
    engine.play(A, { queue: [A, B] });
    audios[1].duration = 201;
    audios[1].ready();
    audios[0].finish();
    expect(engine.getState().duration).toBe(201);
  });

  it("keeps advancing, swapping between the elements and keeping the one before", () => {
    const { engine, audios, first, second } = swapped([A, B, C, D]);
    first.ready();
    second.finish();
    expect(engine.getState().track).toBe(C);
    expect(first.paused).toBe(false);
    /* B acaba de sonar y ya tenia datos: pasa a `back` y D va a un tercero. */
    const third = audios[2];
    expect(third.src).toBe(absolute(D.src));
    expect(second.src).toBe(absolute(B.src));
    third.ready();
    first.finish();
    expect(engine.getState().track).toBe(D);
    expect(third.paused).toBe(false);
    /* Nunca mas de tres: el que guardaba B queda libre para la siguiente. */
    expect(audios).toHaveLength(3);
  });

  it("goes back to the one that just played without loading it again", () => {
    const { engine, audios, first, second } = setupReadyPlayed([A, B, C]);
    const third = audios[2];
    expect(third.src).toBe(absolute(C.src));
    engine.prev();
    expect(engine.getState().track).toBe(A);
    expect(engine.getState().buffering).toBe(false);
    expect(first.paused).toBe(false);
    expect(first.srcSets).toBe(1);
    expect(second.paused).toBe(true);
    /* C ya no esta al lado: su precarga se suelta. */
    expect(third.loads).toBeGreaterThan(1);
    /* Y B, que sonaba, queda como la siguiente: "siguiente" tampoco recarga. */
    engine.next();
    expect(engine.getState().track).toBe(B);
    expect(second.paused).toBe(false);
    expect(second.srcSets).toBe(1);
    expect(audios).toHaveLength(3);
  });

  it("forgets the one before when it leaves the queue", () => {
    const { engine, audios, first } = setupReadyPlayed([A, B, C]);
    expect(engine.removeAt(0)).toBeTruthy();
    expect(first.loads).toBeGreaterThan(0);
    engine.prev();
    expect(engine.getState().track).toBe(B);
    expect(audios).toHaveLength(3);
  });

  it("ignores the events of the element that is not playing", () => {
    const { engine, first } = swapped();
    first.tick(99);
    first.dispatchEvent(new Event("error"));
    first.dispatchEvent(new Event("ended"));
    const s = engine.getState();
    expect(s.track).toBe(B);
    expect(s.time).toBe(0);
    expect(s.failed).toBe(false);
    expect(s.playing).toBe(true);
  });

  it("stops at the end of the queue after a swap", () => {
    const { engine, second } = swapped([A, B]);
    second.currentTime = 180;
    second.finish();
    expect(engine.getState().playing).toBe(false);
    expect(engine.getState().time).toBe(0);
    expect(second.currentTime).toBe(0);
  });

  it("a failed preload falls back to a plain load on the active element", () => {
    const { engine, audios } = setupReady();
    engine.play(A, { queue: [A, B] });
    const [first, second] = audios;
    second.ready();
    second.dispatchEvent(new Event("error"));
    expect(engine.getState().failed).toBe(false);
    first.tick(10);
    expect(second.srcSets).toBe(1);
    first.finish();
    expect(first.src).toBe(absolute(B.src));
    expect(engine.getState().playing).toBe(true);
  });

  it("asks again, once, for a preload that failed, when playback resumes", () => {
    const { engine, audios } = setupReady();
    engine.play(A, { queue: [A, B] });
    const [first, second] = audios;
    second.dispatchEvent(new Event("error"));
    for (let i = 0; i < 4; i += 1) {
      first.dispatchEvent(new Event("playing"));
      second.dispatchEvent(new Event("error"));
    }
    expect([second.srcSets, second.loads]).toEqual([2, 2]);
  });

  it("the retried preload is used for the gapless change", () => {
    const { engine, audios } = setupReady();
    engine.play(A, { queue: [A, B] });
    const [first, second] = audios;
    second.dispatchEvent(new Event("error"));
    first.dispatchEvent(new Event("playing"));
    second.ready();
    first.finish();
    expect([second.paused, second.srcSets, first.srcSets]).toEqual([false, 2, 1]);
  });

  it("a track that is next again gets its own retry", () => {
    const { engine, audios } = setupReady();
    engine.play(A, { queue: [A, B] });
    const [first, second] = audios;
    const fail = () => second.dispatchEvent(new Event("error"));
    const playing = () => first.dispatchEvent(new Event("playing"));
    for (const step of [fail, playing, fail, playing]) step();
    expect(second.srcSets).toBe(2);
    engine.playNext(C);
    first.tick(1);
    engine.removeAt(1);
    first.tick(2);
    expect(second.src).toBe(absolute(B.src));
    const before = second.srcSets;
    for (const step of [fail, playing, fail, playing]) step();
    expect(second.srcSets).toBe(before + 1);
  });

  it.each(["NotAllowedError", "NotSupportedError"])(
    "if the preloaded element rejects play() (%s), loads on the previous one",
    async (name) => {
      const { engine, audios } = setupReady();
      engine.play(A, { queue: [A, B] });
      const [first, second] = audios;
      second.playError = name;
      second.ready();
      first.finish();
      await Promise.resolve();
      await Promise.resolve();
      expect(first.src).toBe(absolute(B.src));
      expect(first.paused).toBe(false);
      expect(engine.getState().failed).toBe(false);
      expect(engine.getState().playing).toBe(true);
      first.tick(3);
      expect(engine.getState().time).toBe(3);
      /* X03: el que fallo suelta la pista; si no, la bajarian los dos. */
      expect(second.src).toBeFalsy();
    }
  );

  it("a retry always asks again instead of using a preloaded copy", () => {
    const { engine, audios } = setupReady();
    engine.play(A, { queue: [A, B] });
    const [first, second] = audios;
    first.finish();
    second.ready();
    engine.reloadAt(5);
    expect(first.srcSets).toBe(3);
    expect(second.paused).toBe(true);
  });

  it("preloads what is next after the queue changes, and after restore", () => {
    const { engine, audios } = setupReady();
    engine.restore(A, [A, B], 0, 0);
    expect(audios).toHaveLength(1);
    engine.resume();
    expect(audios[1].src).toBe(absolute(B.src));
    engine.playNext(C);
    audios[0].tick(1);
    expect(audios[1].src).toBe(absolute(C.src));
  });

  it("preloads the first track before wrapping with repeat all", () => {
    const { engine, audios } = setupReady();
    engine.play(B, { queue: [A, B], index: 1 });
    engine.setRepeat("all");
    audios[0].tick(1);
    expect(audios[1].src).toBe(absolute(A.src));
    audios[1].ready();
    audios[0].finish();
    expect(engine.getState().track).toBe(A);
    expect(audios[1].paused).toBe(false);
  });

  it("repeat one replays the active element after a swap", () => {
    const { engine, second } = swapped();
    engine.setRepeat("one");
    second.currentTime = 180;
    second.finish();
    expect(engine.getState().track).toBe(B);
    expect(second.currentTime).toBe(0);
    expect(second.paused).toBe(false);
  });

  /* A suena con 180 s y la siguiente esta lista. */
  const nearEnd = (queue = [A, B, C]) => {
    const t = setupReady();
    t.engine.play(queue[0], { queue });
    const [first, second] = t.audios;
    first.duration = 180;
    second.ready();
    return { ...t, first, second };
  };

  it("crossfades before the track ends and closes it as ended", withCrossfade(4, () => {
    const { engine, first, second } = nearEnd();
    const events = [];
    engine.onTrackEvent((e) => events.push(e));
    first.tick(175);
    expect(engine.getState().track).toBe(A);
    first.tick(176.5);
    expect(engine.getState().track).toBe(B);
    expect(events.map((e) => e.reason)).toEqual(["end"]);
    expect([first.paused, second.paused]).toEqual([false, false]);
    /* Nunca 0: Chromium pausa un elemento mudo con la app en segundo plano. */
    expect(second.volume).toBe(0.01);
    /* La rampa dura lo que le queda a la que sale (3,5 s). */
    vi.advanceTimersByTime(1750);
    expect(first.volume).toBeCloseTo(0.4);
    expect(second.volume).toBeCloseTo(0.4);
    /* La que sale no se pisa con la siguiente precarga mientras suena. */
    second.tick(1.7);
    expect(first.src).toBe(absolute(A.src));
    vi.advanceTimersByTime(1750);
    expect(first.paused).toBe(true);
    expect(second.volume).toBeCloseTo(0.8);
    expect(first.src).toBe(absolute(C.src));
    expect(engine.getState().playing).toBe(true);
  }));

  it("no early switch with repeat one, paused, or without a ready preload", withCrossfade(4, () => {
    const one = nearEnd();
    one.engine.setRepeat("one");
    one.first.tick(178);
    expect(one.engine.getState().track).toBe(A);

    const paused = nearEnd();
    paused.engine.pause();
    paused.first.tick(178);
    expect(paused.engine.getState().track).toBe(A);

    const cold = setupReady();
    cold.engine.play(A, { queue: [A, B] });
    cold.audios[0].duration = 180;
    cold.audios[0].tick(178);
    expect(cold.engine.getState().track).toBe(A);
  }));

  it("a manual skip in the middle of a crossfade silences the outgoing track", withCrossfade(4, () => {
    const { engine, first, second } = nearEnd();
    first.tick(176);
    vi.advanceTimersByTime(1000);
    engine.next();
    expect(engine.getState().track).toBe(C);
    expect(first.paused).toBe(true);
    expect(second.paused).toBe(false);
    expect(second.src).toBe(absolute(C.src));
    vi.advanceTimersByTime(5000);
    expect(second.volume).toBeCloseTo(0.8);
  }));

  for (const [how, stop] of [
    ["engine.pause()", (t) => t.engine.pause()],
    ["a system pause", (t) => t.second.pause()],
  ]) {
    it(`${how} during a crossfade stops both, and resume plays only the new one`, withCrossfade(4, () => {
      const t = nearEnd();
      t.first.tick(176);
      vi.advanceTimersByTime(1000);
      stop(t);
      expect([t.first.paused, t.second.paused]).toEqual([true, true]);
      expect(t.second.volume).toBeCloseTo(0.8);
      t.engine.resume();
      vi.advanceTimersByTime(5000);
      expect([t.first.paused, t.second.paused]).toEqual([true, false]);
      expect(t.engine.getState().playing).toBe(true);
    }));
  }

  it("an error or a purge during a crossfade silences the outgoing track", withCrossfade(4, () => {
    const broken = nearEnd();
    broken.first.tick(176);
    broken.second.dispatchEvent(new Event("error"));
    expect(broken.first.paused).toBe(true);

    const purged = nearEnd([A, B]);
    purged.first.tick(176);
    purged.engine.purge([B.key]);
    expect([purged.first.paused, purged.second.paused]).toEqual([true, true]);
  }));

  it("the ramp follows the clock even if the timer is throttled", withCrossfade(4, () => {
    const { first, second } = nearEnd();
    first.tick(176);
    vi.setSystemTime(Date.now() + 10_000);
    vi.advanceTimersToNextTimer();
    expect(first.paused).toBe(true);
    expect(second.volume).toBeCloseTo(0.8);
  }));

  it("moving the volume during a crossfade keeps both tracks and rescales the ramp", withCrossfade(4, () => {
    const { engine, first, second } = nearEnd();
    first.tick(176);
    vi.advanceTimersByTime(1000);
    engine.setVolume(0.4);
    expect([first.paused, second.paused]).toEqual([false, false]);
    expect(first.volume).toBeCloseTo(0.3);
    expect(second.volume).toBeCloseTo(0.1);
    vi.advanceTimersByTime(1000);
    expect(first.volume).toBeCloseTo(0.2);
    expect(second.volume).toBeCloseTo(0.2);
    vi.advanceTimersByTime(2000);
    expect(first.paused).toBe(true);
    expect(second.volume).toBeCloseTo(0.4);
  }));

  it("muting during a crossfade silences both without cutting the ramp", withCrossfade(4, () => {
    const { engine, first, second } = nearEnd();
    first.tick(176);
    engine.toggleMute();
    expect([first.muted, second.muted]).toEqual([true, true]);
    expect([first.paused, second.paused]).toEqual([false, false]);
    engine.toggleMute();
    expect([first.muted, second.muted]).toEqual([false, false]);
  }));

  it("a two-track queue preloads after the crossfade without asking for it again", withCrossfade(4, () => {
    const { engine, audios, first, second } = nearEnd([A, B]);
    first.ready();
    engine.setRepeat("all");
    first.tick(176);
    vi.advanceTimersByTime(4000);
    expect(first.paused).toBe(true);
    expect([first.src, first.srcSets]).toEqual([absolute(A.src), 1]);
    expect(first.currentTime).toBe(0);
    second.duration = 180;
    second.tick(176);
    expect(engine.getState().track).toBe(A);
    expect([first.paused, second.paused]).toEqual([false, false]);
    vi.advanceTimersByTime(4000);
    expect(audios.map((a) => a.srcSets)).toEqual([1, 1]);
  }));

  it("a two-track queue on repeat all keeps swapping without new requests", () => {
    const { engine, audios } = setupReady();
    engine.play(A, { queue: [A, B] });
    engine.setRepeat("all");
    const [first, second] = audios;
    first.ready();
    second.ready();
    first.finish();
    second.finish();
    expect(engine.getState().track).toBe(A);
    first.finish();
    expect(engine.getState().track).toBe(B);
    expect(second.paused).toBe(false);
    expect(audios.map((a) => a.srcSets)).toEqual([1, 1]);
  });

  it("asks again for the previous track if it never got ready", () => {
    const { engine, audios } = setupReady();
    engine.play(A, { queue: [A, B] });
    engine.setRepeat("all");
    const [first, second] = audios;
    second.ready();
    first.finish();
    expect([first.src, first.srcSets]).toEqual([absolute(A.src), 2]);
  });

  it.each([
    ["removeAt", (engine) => engine.removeAt(1)],
    ["purge", (engine) => engine.purge([B.key])],
    ["a new queue without it", (engine) => engine.play(C)],
  ])("cancels the preload of a track taken out of the queue (%s)", (_, remove) => {
    const { engine, audios } = setupReady();
    engine.play(A, { queue: [A, B] });
    const second = audios[1];
    const loads = second.loads;
    remove(engine);
    expect(second.paused).toBe(true);
    expect(second.src).toBe("");
    expect(second.loads).toBe(loads + 1);
  });

  it("after removing the preloaded track, preloads the one that is next now", () => {
    const { engine, audios } = setupReady();
    engine.play(A, { queue: [A, B, C] });
    engine.pause();
    engine.removeAt(1);
    expect(audios[1].src).toBe("");
    engine.resume();
    expect(audios[1].src).toBe(absolute(C.src));
  });

  it("lets go of the playing track's element when that track is purged", () => {
    const { engine, audios } = setupReady();
    engine.play(A, { queue: [A, B] });
    const [first, second] = audios;
    first.ready();
    second.ready();
    engine.purge([A.key]);
    expect(engine.getState().track).toBe(B);
    expect(second.paused).toBe(false);
    expect(first.src).toBe("");
  });

  it("removing the outgoing track does not cut it until the crossfade ends", withCrossfade(4, () => {
    const { engine, first } = nearEnd([A, B]);
    first.ready();
    first.tick(176);
    engine.removeAt(0);
    expect(first.paused).toBe(false);
    expect(first.src).toBe(absolute(A.src));
    vi.advanceTimersByTime(4000);
    expect(first.src).toBe("");
  }));

  it("does not preload until the tapped track is actually playing", () => {
    const { engine, audios } = setupReady({ slow: true });
    engine.play(A, { queue: [A, B] });
    audios[0].tick(0);
    expect(audios).toHaveLength(1);
    audios[0].dispatchEvent(new Event("playing"));
    expect(audios[1].src).toBe(absolute(B.src));
  });

  it("does not start a preload while the current track is rebuffering", () => {
    const { engine, audios } = setupReady();
    engine.play(A, { queue: [A, B] });
    audios[0].dispatchEvent(new Event("waiting"));
    engine.playNext(C);
    audios[0].tick(1);
    expect(audios[1].src).toBe(absolute(B.src));
    audios[0].dispatchEvent(new Event("playing"));
    expect(audios[1].src).toBe(absolute(C.src));
  });

  it.each([
    ["another track", (engine) => engine.playAt(2)],
    ["the one still preloading", (engine) => engine.next()],
  ])("a tap on %s aborts the preload in flight", (_, tap) => {
    const { engine, audios } = setupReady();
    engine.play(A, { queue: [A, B, C, D] });
    const [first, second] = audios;
    first.slow = true;
    tap(engine);
    expect(second.src).toBe("");
  });

  it("a retry keeps the next track if it is already preloaded", () => {
    const { engine, audios } = setupReady();
    engine.play(A, { queue: [A, B] });
    const [first, second] = audios;
    second.ready();
    first.slow = true;
    engine.reloadAt(5);
    expect([second.src, second.srcSets]).toEqual([absolute(B.src), 1]);
  });

  it("asks matchMedia once and still follows the setting live", withCrossfade(4, () => {
    const query = { matches: true };
    const matchMedia = vi.fn(() => query);
    vi.stubGlobal("window", { matchMedia, addEventListener: () => {} });
    const { engine, first } = nearEnd();
    for (const time of [176, 176.5, 177]) first.tick(time);
    expect(engine.getState().track).toBe(A);
    query.matches = false;
    first.tick(177.5);
    expect(engine.getState().track).toBe(B);
    expect(matchMedia).toHaveBeenCalledTimes(1);
  }));

  it("reduced motion turns crossfade off, keeping the gapless swap", () => {
    vi.stubGlobal("localStorage", storage("6"));
    setCrossfade(6);
    vi.stubGlobal("window", {
      matchMedia: () => ({ matches: true }),
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    try {
      const { engine, audios } = setupReady();
      engine.play(A, { queue: [A, B] });
      const [first, second] = audios;
      second.ready();
      first.dispatchEvent(new Event("ended"));
      expect(second.volume).toBeCloseTo(0.8);
      expect(first.paused).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  describe("saltar silencios (T67-B2)", () => {
    const T = (key, leadS, tailS, duration = 180) => ({ ...track(key), leadS, tailS, duration });
    const tick = (el, time) => {
      el.currentTime = time;
      el.dispatchEvent(new Event("timeupdate"));
    };
    const flush = () => new Promise((done) => setTimeout(done, 0));
    beforeEach(() => {
      xfade.skip = true;
    });
    afterEach(() => {
      xfade.skip = true;
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    it("cold play starts at the lead, in raw coordinates", () => {
      const { engine, audio } = setup();
      engine.play(T("a", 2, 3));
      expect(audio().currentTime).toBe(2);
      expect(engine.getState().time).toBe(2);
      expect(engine.getState().duration).toBe(180);
    });

    it("restore starts at the lead without a saved position, and resume wins", () => {
      const first = setup();
      first.engine.restore(T("a", 2, 3), [T("a", 2, 3)], 0, 0);
      expect(first.engine.getState().time).toBe(2);
      expect(first.audio().currentTime).toBe(2);
      expect(first.engine.getState().playing).toBe(false);

      const second = setup();
      second.engine.restore(T("a", 2, 3), [T("a", 2, 3)], 0, 42);
      expect(second.engine.getState().time).toBe(42);
      expect(second.audio().currentTime).toBe(42);
    });

    it("a preloaded swap also starts at the lead (preload stays whole)", () => {
      const { engine, audios, silenceFetches } = setupReady();
      const b = T("b", 2, 3);
      engine.play(A, { queue: [A, b] });
      const [first, second] = audios;
      second.ready();
      first.finish();
      expect(engine.getState().track).toBe(b);
      expect(second.currentTime).toBe(2);
      expect(engine.getState().time).toBe(2);
      expect(second.srcSets).toBe(1);
      /* Solo la que no traia dato (A); de `b` la biblioteca ya lo sabe. */
      expect(silenceFetches.map((f) => f.url)).toEqual(["/api/silence?key=a"]);
    });

    it("the crossfade starts at the trimmed end minus the fade", withCrossfade(4, () => {
      /* Fin util a los 170 s (180 - 10 de cola), no a los 180 del archivo. */
      const a = T("a", 1, 10);
      const { engine, audios } = setupReady();
      engine.play(a, { queue: [a, B, C] });
      const [first, second] = audios;
      first.duration = 180;
      second.ready();
      first.tick(165);
      expect(engine.getState().track).toBe(a);
      first.tick(166);
      expect(engine.getState().track).toBe(B);
      expect([first.paused, second.paused]).toEqual([false, false]);
      /* Nunca 0: Chromium pausa un elemento mudo con la app en segundo plano. */
      expect(second.volume).toBe(0.01);
      /* La rampa dura lo que queda hasta el fin util: 4 s. */
      vi.advanceTimersByTime(2000);
      expect(first.volume).toBeCloseTo(0.4);
      expect(second.volume).toBeCloseTo(0.4);
      vi.advanceTimersByTime(2000);
      expect(first.paused).toBe(true);
      expect(second.volume).toBeCloseTo(0.8);
    }));

    it("without a next track the useful end stops the track, no waiting for ended", () => {
      const { engine, audio } = setup();
      const a = T("a", 1, 10);
      engine.play(a);
      tick(audio(), 169);
      expect(engine.getState().playing).toBe(true);
      tick(audio(), 171);
      const s = engine.getState();
      expect(s.track).toBe(a);
      expect(s.playing).toBe(false);
      expect(s.time).toBe(0);
      expect(audio().paused).toBe(true);
      expect(audio().currentTime).toBe(0);
    });

    it("arms a 50 ms interval under a second from the end so the cut is precise", () => {
      vi.useFakeTimers();
      try {
        const { engine, audio } = setup();
        const a = T("a", 1, 10);
        engine.play(a, { queue: [a, B] });
        tick(audio(), 169.5);
        expect(engine.getState().track).toBe(a);
        /* Llega al fin util sin timeupdate: solo el intervalo puede cortar. */
        audio().currentTime = 170.2;
        vi.advanceTimersByTime(50);
        expect(engine.getState().track).toBe(B);
      } finally {
        vi.useRealTimers();
      }
    });

    it("repeat one restarts at the lead through the shared finish", () => {
      const { engine, audio } = setup();
      const a = T("a", 2, 5);
      engine.play(a, { queue: [a, B] });
      engine.setRepeat("one");
      const sets = audio().srcSets;
      tick(audio(), 176);
      const s = engine.getState();
      expect(s.track).toBe(a);
      expect(s.playing).toBe(true);
      expect(s.time).toBe(2);
      expect(audio().currentTime).toBe(2);
      expect(audio().srcSets).toBe(sets);
    });

    it("prev after 3 s restarts at the lead, but public seek stays raw", () => {
      const { engine, audio } = setup();
      const b = T("b", 2, 3);
      engine.play(b, { queue: [A, b], index: 1 });
      tick(audio(), 5);
      engine.prev();
      expect(engine.getState().track).toBe(b);
      expect(engine.getState().time).toBe(2);
      expect(audio().currentTime).toBe(2);
      engine.seek(0);
      expect([engine.getState().time, audio().currentTime]).toEqual([0, 0]);
      engine.seek(179);
      expect([engine.getState().time, audio().currentTime]).toEqual([179, 179]);
    });

    it("exactly at the caps trims; past a cap only that edge is left whole", () => {
      const atCap = setup();
      atCap.engine.play(T("a", 5, 15));
      expect(atCap.audio().currentTime).toBe(5);

      const leadOver = setup();
      leadOver.engine.play(T("a", 6, 3));
      expect(leadOver.audio().currentTime).toBe(0);
      tick(leadOver.audio(), 177);
      expect(leadOver.engine.getState().playing).toBe(false);

      const tailOver = setup();
      tailOver.engine.play(T("a", 2, 16));
      expect(tailOver.audio().currentTime).toBe(2);
      tick(tailOver.audio(), 170);
      expect(tailOver.engine.getState().playing).toBe(true);
      tick(tailOver.audio(), 179);
      expect(tailOver.engine.getState().playing).toBe(true);

      const mixed = setup();
      mixed.engine.play(T("a", 2, 20));
      expect(mixed.audio().currentTime).toBe(2);
      tick(mixed.audio(), 170);
      expect(mixed.engine.getState().playing).toBe(true);
    });

    it("ignores the whole trim when lead+tail covers almost all the track", () => {
      const { engine, audio } = setup();
      engine.play(T("a", 5, 10, 12));
      expect(audio().currentTime).toBe(0);
      tick(audio(), 11.5);
      expect(engine.getState().track.key).toBe("a");
      expect(engine.getState().playing).toBe(true);
    });

    it("with the switch off, or without data, playback is exactly as before", () => {
      xfade.skip = false;
      const off = setup();
      const a = T("a", 2, 10);
      off.engine.play(a, { queue: [a, B] });
      expect(off.audio().currentTime).toBe(0);
      expect(off.silenceFetches).toEqual([]);
      tick(off.audio(), 175);
      expect(off.engine.getState().track).toBe(a);
      off.audio().dispatchEvent(new Event("ended"));
      expect(off.engine.getState().track).toBe(B);
      expect(off.engine.getState().time).toBe(0);

      const noData = setup();
      noData.engine.play(A, { queue: [A, B] });
      expect(noData.audio().currentTime).toBe(0);
      tick(noData.audio(), 179.5);
      expect(noData.engine.getState().track).toBe(A);
      expect(noData.engine.getState().playing).toBe(true);
    });

    it("a tapped track with no data skips its silence when the answer arrives in time", async () => {
      const reply = (url) =>
        String(url).includes("/silence?")
          ? Promise.resolve({ ok: true, status: 200, json: async () => ({ lead_s: 2, tail_s: 0 }) })
          : Promise.resolve({ ok: true });
      const early = setup({ reply });
      early.engine.play(A);
      early.audio().currentTime = 0.3;
      await flush();
      expect(early.audio().currentTime).toBe(2);

      /* Si ya paso el silencio, no se toca: seria cortar musica que suena. */
      const late = setup({ reply });
      late.engine.play(A);
      late.audio().currentTime = 2.5;
      await flush();
      expect(late.audio().currentTime).toBe(2.5);
    });

    it("an answer for a track that is no longer current moves nothing", async () => {
      const reply = (url) =>
        String(url).includes("key=a")
          ? Promise.resolve({ ok: true, status: 200, json: async () => ({ lead_s: 2, tail_s: 0 }) })
          : Promise.resolve({ ok: true, status: 204 });
      const { engine, audio } = setup({ reply });
      engine.play(A, { queue: [A, B] });
      engine.next();
      await flush();
      expect(engine.getState().track).toBe(B);
      expect(audio().currentTime).toBe(0);
    });

    it("asks /api/silence for the next track once per key and swaps at its cached lead", async () => {
      const reply = (url) =>
        String(url).includes("/silence?")
          ? Promise.resolve({ ok: true, status: 200, json: async () => ({ lead_s: 2, tail_s: 4 }) })
          : Promise.resolve({ ok: true });
      const { engine, audios, silenceFetches } = setupReady({ reply });
      engine.play(A, { queue: [A, B] });
      expect(silenceFetches.map((f) => f.url).sort()).toEqual(["/api/silence?key=a", "/api/silence?key=b"]);
      audios[0].tick(1);
      audios[0].tick(2);
      expect(silenceFetches).toHaveLength(2);
      await flush();
      audios[1].ready();
      audios[0].finish();
      expect(engine.getState().track).toBe(B);
      expect(audios[1].currentTime).toBe(2);
      expect(engine.getState().time).toBe(2);
      expect(silenceFetches).toHaveLength(2);
      /* La cola cacheada (4 s) manda al llegar el fin util, sin `ended`. */
      audios[1].tick(177);
      expect(engine.getState().playing).toBe(false);
    });

    it("re-asks right before the swap when still unknown, and never waits (204 = untrimmed)", async () => {
      const reply = (url) =>
        String(url).includes("/silence?")
          ? Promise.resolve({ ok: true, status: 204, json: async () => ({}) })
          : Promise.resolve({ ok: true });
      const { engine, audios, silenceFetches } = setupReady({ reply });
      engine.play(A, { queue: [A, B] });
      await flush();
      expect(silenceFetches).toHaveLength(2);
      audios[1].ready();
      audios[0].finish();
      expect(silenceFetches).toHaveLength(3);
      expect(engine.getState().track).toBe(B);
      expect(audios[1].currentTime).toBe(0);
    });

    it("asks for the current track as it loads, once per key, and trims its tail", async () => {
      const reply = (url) =>
        String(url).includes("/silence?")
          ? Promise.resolve({ ok: true, status: 200, json: async () => ({ lead_s: 1, tail_s: 10 }) })
          : Promise.resolve({ ok: true });
      const { engine, audio, silenceFetches } = setup({ reply });
      engine.play(A);
      tick(audio(), 100);
      expect(silenceFetches.map((f) => f.url)).toEqual(["/api/silence?key=a"]);
      await flush();
      tick(audio(), 165);
      expect(silenceFetches).toHaveLength(1);
      tick(audio(), 171);
      expect(engine.getState().playing).toBe(false);
      expect(audio().paused).toBe(true);
    });

    it("a restored track is never loaded, so it is asked ~20 s before its end", () => {
      const { engine, audio, silenceFetches } = setup();
      engine.restore(A, [A], 0, 30);
      expect(silenceFetches).toEqual([]);
      engine.resume();
      tick(audio(), 100);
      expect(silenceFetches).toEqual([]);
      tick(audio(), 161);
      expect(silenceFetches.map((f) => f.url)).toEqual(["/api/silence?key=a"]);
    });

    it("a 204 for the current track leaves it untrimmed and is not repeated", async () => {
      const reply = (url) =>
        String(url).includes("/silence?")
          ? Promise.resolve({ ok: true, status: 204, json: async () => ({}) })
          : Promise.resolve({ ok: true });
      const { engine, audio, silenceFetches } = setup({ reply });
      engine.play(A);
      tick(audio(), 161);
      await flush();
      tick(audio(), 179);
      expect(silenceFetches).toHaveLength(1);
      expect(engine.getState().track).toBe(A);
      expect(engine.getState().playing).toBe(true);
      audio().dispatchEvent(new Event("ended"));
      expect(engine.getState().playing).toBe(false);
    });

    it("never asks /api/silence for previews or streams", () => {
      const { engine, audio, silenceFetches } = setup();
      engine.play(PREVIEW);
      engine.play(track("s", "stream"));
      tick(audio(), 161);
      expect(silenceFetches).toEqual([]);
    });
  });
});

describe("retomar la sesion (R2-robustez-f): carga pausada, sin autoplay", () => {
  it("restore carga la pista, la cola y la posicion sin arrancar el audio", () => {
    const { engine, audios, started } = setup();
    engine.restore(A, [A, B], 0, 42);
    expect(audios).toHaveLength(1);
    const s = engine.getState();
    expect(s.track).toBe(A);
    expect(s.queue).toEqual([A, B]);
    expect(s.index).toBe(0);
    expect(s.time).toBe(42);
    expect(s.playing).toBe(false);
    expect(s.buffering).toBe(false);
    expect(audios[0].src).toBe(A.src);
    expect(audios[0].currentTime).toBe(42);
    expect(started()).toBe(0);
  });

  it("desde ahi, un toque normal (resume) arranca donde quedo", () => {
    const { engine, audio } = setup();
    engine.restore(A, [A], 0, 10);
    engine.resume();
    expect(engine.getState().playing).toBe(true);
    expect(audio().currentTime).toBe(10);
  });
});


describe("setArtwork", () => {
  it("restores the original artwork of the current track", () => {
    const { engine } = setup();
    engine.play({ ...A, artwork: "orig-a" });
    engine.setArtwork("custom-a");
    expect(engine.getState().track.artwork).toBe("custom-a");
    engine.setArtwork(null);
    expect(engine.getState().track.artwork).toBe("orig-a");
  });

  it("baseArt is bounded: playing many tracks never breaks the current one's artwork", () => {
    const { engine } = setup();
    /* Mas de 50 pistas distintas (el tope interno): el cache de portadas
       originales se acota, pero la pista que esta sonando siempre es la
       ultima en entrar y nunca es la que se desaloja. */
    for (let i = 0; i < 60; i += 1) {
      engine.play({ ...track(`t${i}`), artwork: `art-${i}` });
    }
    expect(engine.getState().track.key).toBe("t59");
    engine.setArtwork("custom");
    expect(engine.getState().track.artwork).toBe("custom");
    engine.setArtwork(null);
    expect(engine.getState().track.artwork).toBe("art-59");
  });
});

/* X05: al volver la red solo se reanuda lo que estaba sonando. */
describe("network back", () => {
  const withOnline = () => {
    const handlers = {};
    vi.stubGlobal("window", {
      matchMedia: () => ({ matches: false }),
      addEventListener: (type, fn) => { handlers[type] = fn; },
      removeEventListener: () => {},
    });
    const t = setup();
    return { ...t, online: () => handlers.online?.() };
  };
  afterEach(() => vi.unstubAllGlobals());

  it("reloads a track that failed while playing", () => {
    const { engine, audio, online } = withOnline();
    engine.play(A);
    audio().dispatchEvent(new Event("error"));
    expect(engine.getState().failed).toBe(true);
    const before = audio().srcSets;
    online();
    expect(audio().srcSets).toBe(before + 1);
    expect(engine.getState().failed).toBe(false);
  });

  it("does not start a track that failed while paused", () => {
    const { engine, audio, online } = withOnline();
    engine.play(A);
    engine.pause();
    audio().dispatchEvent(new Event("error"));
    const before = audio().srcSets;
    online();
    expect(audio().srcSets).toBe(before);
    expect(audio().paused).toBe(true);
    expect(engine.getState().playing).toBe(false);
  });
});

/* G3: el elemento que fallo no vuelve a pedir nada con play(). */
describe("reproducir tras un fallo de carga", () => {
  it.each([
    ["resume", (engine) => engine.resume()],
    ["toggle", (engine) => engine.toggle()],
    ["play de la misma pista", (engine) => engine.play(A)],
    ["playAt de la actual", (engine) => engine.playAt(0)],
  ])("%s vuelve a pedir la canción, desde donde iba", (_, again) => {
    const { engine, audio } = setup();
    engine.play(A, { queue: [A, B], index: 0 });
    audio().currentTime = 42;
    audio().dispatchEvent(new Event("timeupdate"));
    audio().dispatchEvent(new Event("error"));
    audio().currentTime = 0;
    const before = audio().srcSets;
    again(engine);
    expect(audio().srcSets).toBe(before + 1);
    expect(audio().currentTime).toBe(42);
    expect(engine.getState()).toMatchObject({ failed: false, playing: true, time: 42 });
  });
});

/* D3: saltar no es reproducir. */
describe("siguiente y anterior en pausa", () => {
  const paused = () => {
    const t = setup();
    t.engine.play(B, { queue: [A, B, C], index: 1 });
    t.engine.pause();
    return t;
  };

  it.each([
    ["next", (engine) => engine.next(), C],
    ["prev", (engine) => engine.prev(), A],
  ])("%s cambia de canción y sigue en pausa", (_, skip, track) => {
    const { engine, audio, started } = paused();
    const plays = started();
    skip(engine);
    expect(engine.getState()).toMatchObject({ track, playing: false, buffering: false });
    expect(audio().src).toBe(track.src);
    expect(audio().paused).toBe(true);
    expect(started()).toBe(plays);
    engine.resume();
    expect(engine.getState()).toMatchObject({ track, playing: true });
  });

  it("elegir una canción concreta sí la reproduce", () => {
    const { engine } = paused();
    engine.playAt(2);
    expect(engine.getState()).toMatchObject({ track: C, playing: true });
  });

  it("sonando, cargando o tras un fallo que llegó sonando, la siguiente suena", () => {
    const { engine, audio } = setup();
    engine.play(A, { queue: [A, B, C], index: 0 });
    engine.next();
    expect(engine.getState()).toMatchObject({ track: B, playing: true });
    audio().dispatchEvent(new Event("error"));
    engine.next();
    expect(engine.getState()).toMatchObject({ track: C, playing: true });
  });
});

describe("deshacer en la cola", () => {
  const keys = (engine) => engine.getState().queue.map((t) => t.key).join("");
  const order = (engine) => engine.getOriginal().map((t) => t.key).join("");
  const playing = (opts) => {
    const t = setup(opts);
    t.engine.play(A, { queue: [A, B, C, D], index: 0 });
    return t.engine;
  };

  it("devuelve la canción a su sitio, también con varias quitadas y en cualquier orden", () => {
    const engine = playing();
    const undoC = engine.removeAt(2);
    const undoB = engine.removeAt(1);
    expect(keys(engine)).toBe("ad");
    undoC();
    undoB();
    expect(keys(engine)).toBe("abcd");
    expect(order(engine)).toBe("abcd");
  });

  it("si la reproducción ya pasó de ahí, vuelve como la siguiente", () => {
    const engine = playing();
    const undo = engine.removeAt(1);
    engine.next();
    undo();
    expect(keys(engine)).toBe("acbd");
    expect(engine.getState().index).toBe(1);
  });

  it("no la repite si ya volvió a la cola, ni la mete en otra cola", () => {
    const engine = playing();
    const undo = engine.removeAt(1);
    engine.enqueue(B);
    undo();
    expect(keys(engine)).toBe("acdb");
    const late = engine.removeAt(1);
    engine.play(PREVIEW);
    late();
    expect(keys(engine)).toBe("preview");
  });

  it("quitar una que ya sonó y volvió a la cola no toca lo sonado", () => {
    const { engine } = setup();
    engine.play(C, { queue: [A, B, C], index: 2 });
    engine.enqueue(A);
    const undo = engine.removeAt(3);
    expect(keys(engine)).toBe("abc");
    expect(engine.getState().index).toBe(2);
    undo();
    expect(keys(engine)).toBe("abca");
  });

  it("en aleatorio recupera también el orden de usuario", () => {
    const engine = playing({ random: () => 0 });
    engine.setShuffle(true);
    const before = keys(engine);
    const undo = engine.removeAt(2);
    undo();
    expect(keys(engine)).toBe(before);
    engine.setShuffle(false);
    expect(keys(engine)).toBe("abcd");
  });

  it("vaciar deja sonando la actual y deshacer lo devuelve todo", () => {
    const { engine } = setup();
    engine.play(B, { queue: [A, B, C, D], index: 1, endless: true });
    const undo = engine.clearUpcoming();
    expect(keys(engine)).toBe("ab");
    expect(engine.getState()).toMatchObject({ track: B, index: 1, playing: true, endless: false });
    expect(engine.clearUpcoming()).toBe(false);
    undo();
    expect(keys(engine)).toBe("abcd");
    expect(engine.getState().endless).toBe(true);
  });
});

/* M6 */
describe("volumen recordado", () => {
  const withStore = (saved) => {
    const volumeStore = { get: () => saved, set: vi.fn() };
    const audio = new FakeAudio();
    return { engine: createEngine({ createAudio: () => audio, fetchFn: () => Promise.resolve(), volumeStore }), audio, volumeStore };
  };

  it("arranca con lo guardado y lo aplica al audio", () => {
    const { engine, audio } = withStore({ volume: 0.25, muted: true });
    expect(engine.getState()).toMatchObject({ volume: 0.25, muted: true });
    engine.play(A);
    expect(audio).toMatchObject({ volume: 0.25, muted: true });
  });

  it("sin nada guardado, 0.8; y cada cambio se guarda", () => {
    const { engine, volumeStore } = withStore(null);
    expect(engine.getState()).toMatchObject({ volume: 0.8, muted: false });
    engine.setVolume(0.3);
    expect(volumeStore.set).toHaveBeenLastCalledWith({ volume: 0.3, muted: false });
    engine.toggleMute();
    expect(volumeStore.set).toHaveBeenLastCalledWith({ volume: 0.3, muted: true });
  });
});
