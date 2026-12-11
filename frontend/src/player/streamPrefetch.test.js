import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { streamTrack } from "../download/streamTrack.js";
import { autoSaver, quality } from "../settings/playbackSettings.js";
import {
  PREPARE_DELAY_MS,
  WIDE_AHEAD,
  WIDE_DELAY_MS,
  bindStreamPrefetch,
  nextPrepares,
  shouldPrepareAhead,
} from "./streamPrefetch.js";

const url = (n) => `https://www.youtube.com/watch?v=track00000${n}`;
const stream = (n) => ({ key: `stream:${url(n)}`, kind: "stream", result: { extra: { webpage_url: url(n) } } });
const lib = { key: "lib/x", kind: "library" };
const urls = (bodies) => bodies.map((b) => JSON.parse(b).url);

describe("nextPrepares (P-time-to-audio-5)", () => {
  const at = (queue, extra = {}) => ({ track: queue[0], queue, index: 0, playing: true, ...extra });

  it("prepares up to two upcoming streams, not just the next one", () => {
    expect(urls(nextPrepares(at([1, 2, 3, 4].map(stream))))).toEqual([url(2), url(3)]);
  });

  it("skips non-stream tracks and repeated urls", () => {
    const queue = [stream(1), stream(2), stream(2), lib, stream(3)];
    expect(urls(nextPrepares(at(queue)))).toEqual([url(2), url(3)]);
  });

  it("reads the url from a stream key without a result", () => {
    const queue = [stream(1), { key: `stream:${url(2)}`, kind: "stream" }];
    expect(urls(nextPrepares(at(queue)))).toEqual([url(2)]);
  });

  it("warms a stream after a library track too, only while playing or buffering", () => {
    expect(urls(shouldPrepareAhead(at([lib, stream(2)])))).toEqual([url(2)]);
    expect(shouldPrepareAhead(at([lib, stream(2)], { playing: false }))).toEqual([]);
  });
});

describe("bindStreamPrefetch", () => {
  const result = (n) => ({ source: "ytdlp", title: `t${n}`, extra: { webpage_url: url(n) } });
  const queueOf = () => [1, 2, 3, 4, 5, 6, 7, 8].map((n) => streamTrack(result(n)));

  function setup(queue = queueOf(), fetchFn = vi.fn(() => Promise.resolve())) {
    let listener = null;
    let s = { track: queue[0], queue, index: 0, playing: true };
    const off = bindStreamPrefetch(
      { subscribe(fn) { listener = fn; return () => { listener = null; }; }, getState: () => s },
      { fetchFn }
    );
    const go = (index, extra = {}) => {
      const lista = extra.queue || s.queue;
      s = { ...s, track: lista[index], index, playing: true, ...extra };
      listener?.();
    };
    const sent = () => fetchFn.mock.calls.map(([, o]) => JSON.parse(o.body));
    return { fetchFn, off, go, sent, settle: () => vi.advanceTimersByTimeAsync(PREPARE_DELAY_MS) };
  }

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    quality.set("auto");
    autoSaver.set(true);
  });

  it("on track 5 prepares 6 and 7, and never repeats one", async () => {
    const p = setup();
    for (let i = 0; i < 5; i += 1) {
      p.go(i);
      await p.settle();
    }
    expect(p.sent().map((b) => b.url)).toEqual([2, 3, 4, 5, 6, 7].map(url));
    expect(p.fetchFn).toHaveBeenLastCalledWith("/api/stream/prepare", {
      method: "POST",
      body: JSON.stringify({ url: url(7) }),
    });
    p.go(4, { playing: false, buffering: true });
    await p.settle();
    expect(p.fetchFn).toHaveBeenCalledTimes(6);
  });

  it("staying on a track a while prepares the rest of the window, once", async () => {
    const p = setup();
    p.go(0);
    await p.settle();
    expect(p.sent().map((b) => b.url)).toEqual([2, 3].map(url));
    await vi.advanceTimersByTimeAsync(WIDE_DELAY_MS);
    expect(p.sent().map((b) => b.url)).toEqual(
      [2, 3, 4, 5, 6].map(url).slice(0, WIDE_AHEAD));
    /* La ventana avanza de a una: la siguiente pista solo agrega la 7. */
    p.go(1);
    await vi.advanceTimersByTimeAsync(WIDE_DELAY_MS);
    expect(p.sent().map((b) => b.url)).toEqual([2, 3, 4, 5, 6, 7].map(url));
  });

  it("changing track before the wide delay does not prepare the old window", async () => {
    const p = setup();
    p.go(0);
    await p.settle();
    p.go(4, { playing: false, buffering: false });
    await vi.advanceTimersByTimeAsync(WIDE_DELAY_MS);
    expect(p.sent().map((b) => b.url)).toEqual([2, 3].map(url));
  });

  it("skipping fast only prepares what follows the track you land on", async () => {
    const p = setup();
    for (let i = 0; i < 5; i += 1) {
      p.go(i);
      await vi.advanceTimersByTimeAsync(PREPARE_DELAY_MS / 5);
    }
    expect(p.fetchFn).not.toHaveBeenCalled();
    await p.settle();
    expect(p.sent().map((b) => b.url)).toEqual([url(6), url(7)]);
  });

  it("sends the quality the stream request will use", async () => {
    autoSaver.set(false);
    quality.set("saver");
    const queue = queueOf();
    const p = setup(queue);
    /* La pista de la cola conserva su calidad aunque el ajuste cambie despues. */
    quality.set("high");
    p.go(0);
    await p.settle();
    expect(p.sent()).toEqual([{ url: url(2), quality: "saver" }, { url: url(3), quality: "saver" }]);
    expect(queue[1].src).toContain("&quality=saver");
  });

  it("a new quality prepares the same track again", async () => {
    autoSaver.set(false);
    const p = setup(queueOf().slice(0, 2));
    p.go(0);
    await p.settle();
    quality.set("high");
    p.go(0, { queue: queueOf().slice(0, 2) });
    await p.settle();
    expect(p.sent()).toEqual([{ url: url(2) }, { url: url(2), quality: "high" }]);
  });

  it("pausing or unbinding before the delay sends nothing", async () => {
    const p = setup();
    p.go(0);
    p.go(0, { playing: false });
    await p.settle();
    p.go(0);
    p.off();
    await p.settle();
    expect(p.fetchFn).not.toHaveBeenCalled();
  });

  /* X02: lo preparado caduca; la URL del backend no dura para siempre. */
  const cycle = async (p, times) => {
    for (let i = 0; i < times; i += 1) {
      p.go(0, { playing: false });
      p.go(0);
      await p.settle();
    }
  };
  const pair = () => queueOf().slice(0, 2);

  it("prepares again after an hour, not before", async () => {
    const p = setup(pair());
    p.go(0);
    await p.settle();
    await vi.advanceTimersByTimeAsync(59 * 60_000);
    await cycle(p, 2);
    expect(p.fetchFn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    await cycle(p, 3);
    expect(p.fetchFn).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["a rejected request", () => Promise.reject(new Error("sin red"))],
    ["an error response", () => Promise.resolve({ ok: false, status: 502 })],
  ])("retries %s once per track and per hour", async (_, reply) => {
    const p = setup(pair(), vi.fn(reply));
    p.go(0);
    await p.settle();
    await cycle(p, 4);
    expect(p.fetchFn).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    await cycle(p, 4);
    expect(p.fetchFn).toHaveBeenCalledTimes(4);
  });

  it("survives a failing fetch and retries it on the next change", async () => {
    const fetchFn = vi.fn(() => Promise.reject(new Error("sin red")));
    const p = setup(queueOf(), fetchFn);
    p.go(0);
    await p.settle();
    p.go(0, { playing: false, buffering: true });
    await p.settle();
    expect(fetchFn).toHaveBeenCalledTimes(2);
    p.go(1);
    await p.settle();
    expect(p.sent().map((b) => b.url)).toEqual([2, 3, 3, 4].map(url));
  });
});
