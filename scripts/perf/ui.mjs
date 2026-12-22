#!/usr/bin/env node
// Measures the running app's UI through the Chrome DevTools Protocol: start-up,
// tap feedback, switching between the three modes, scrolling the library page,
// and the Discover map (first draw, pan, zoom).
//
//   node scripts/perf/ui.mjs --launch <Spitifo.exe> [--runs 10] [--json]
//   node scripts/perf/ui.mjs --adb [<path to adb>] [--runs 10] [--json]
//   node scripts/perf/ui.mjs --endpoint http://127.0.0.1:9222 [--touch] [--reload]
//   node scripts/perf/ui.mjs --endpoint <url> --reload --profile mid-range [--cpu-throttle 6]
//
// Windows: --launch starts the installed Spitifo.exe with WebView2's remote
// debugging port open (WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS), so launch to
// usable is measured from the spawn. Android: --adb force-stops and starts
// dev.spitifo, reads the launch time from logcat, forwards the WebView's
// DevTools socket and uses touch input. It needs a build made with
// -Pspitifo.inspectable=true (docs/performance.md). --endpoint attaches to a
// page that is already running (any Chromium started with
// --remote-debugging-port); add --reload to load its root URL again first, with the
// HTTP cache off, so the start-up is observed instead of bounded. --touch sends touch events instead of the mouse.
//
// --profile selects the device profile ("default", the bare Chromium the
// --launch/--adb/--endpoint target already is, or "mid-range": CPU throttled
// 4-6x through CDP, Lighthouse's "Slow 4G" network conditions, a 412x915
// viewport at 2.625 device-scale-factor, and touch input), the same env var
// SPITIFO_PERF_PROFILE works instead of the flag. "mid-range" stands in for
// the brief's reference device (a Snapdragon 6-series phone on a mediocre 4G
// connection): there is no such device in CI or on this machine, and
// DevTools throttling does not reproduce a weaker microarchitecture's branch
// prediction or memory bandwidth, so treat its numbers as a closer proxy than
// the Pixel 9 Pro figures elsewhere in docs/performance.md, not as a
// replacement for measuring on real mid-range hardware. --cpu-throttle (or
// SPITIFO_PERF_CPU_THROTTLE) sets the rate, clamped to 4-6, default 4. The
// profile is applied once, right after attaching, so it has no effect on
// work the app already did before this script connected (true of --launch
// and --adb; with --endpoint --reload the whole load is throttled). The
// printed result always names the profile that ran ("profile").
//
// Every timing is taken inside the page:
// - "usable" is when /api/library has answered AND the first content of the
//   mode the app opened on (Inicio by default) is rendered. When the content
//   was already there at attach time the value is a lower bound: the latest of
//   the library response, the mode's JS chunk and the first contentful paint
//   ("usableBasis": "lower-bound", otherwise "observed"). It is measured from
//   the page's time origin and, with a launch time, from the launch;
// - a tap or a mode switch is measured from the input event's timestamp to the
//   end of the first frame produced after it (requestAnimationFrame, then a
//   task), which is when the change is on its way to the screen. A mode switch
//   also reports when the new screen is shown and when its own content is
//   painted (Inicio: the home sections; Descubrir: the
//   genre tiles). The map's first draw is noticed by watching the full-canvas
//   fillRect (or clearRect) on the canvases inside .gmap__view;
// - frame intervals come from requestAnimationFrame while the library page
//   scrolls and the map is dragged and zoomed.
// Nothing in the app is changed for it: the only thing injected into the page
// is a read-only wrapper around CanvasRenderingContext2D.clearRect that counts
// the map's redraws (one call per redraw).
// Node 22+ (built-in WebSocket), no dependencies.

import { execFileSync, spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

const args = parseArgs(process.argv.slice(2));
const adb = args.adb ? (args.adb === true ? "adb" : args.adb) : null;
const endpoint = args.endpoint ?? (adb ? "http://127.0.0.1:9333" : "http://127.0.0.1:9222");
const runs = Number(args.runs ?? 10);
const profileName = String(args.profile ?? process.env.SPITIFO_PERF_PROFILE ?? "default").toLowerCase();
const midRange = ["mid-range", "midrange", "mid_range"].includes(profileName);
const cpuThrottle = Math.min(6, Math.max(4, Number(args["cpu-throttle"] ?? process.env.SPITIFO_PERF_CPU_THROTTLE ?? 4)));
const touch = Boolean(args.touch) || Boolean(adb) || midRange;
const PACKAGE = "dev.spitifo";
// Over the longest wait inside the page (30 s, start-up) and every gesture.
const CDP_TIMEOUT_MS = 45_000;
let step = "start-up";
/** Names what is being measured, on stderr: where a run stopped is then plain. */
const measuring = (what) => {
  step = what;
  console.error(`ui.mjs: ${what}`);
};

/** Applies the mid-range phone profile through CDP: CPU throttle, a "Slow 4G"
 *  network (Lighthouse's preset: 150 ms RTT, 1.6 Mbps down, 750 Kbps up), and
 *  a 412x915 viewport at 2.625 DPR, mobile + touch. */
async function applyMidRangeProfile(cdp) {
  await cdp.send("Network.enable");
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpuThrottle });
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: 150,
    downloadThroughput: (1.6 * 1024 * 1024) / 8,
    uploadThroughput: (750 * 1024) / 8,
  });
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 412,
    height: 915,
    deviceScaleFactor: 2.625,
    mobile: true,
  });
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) out[key] = true;
    else out[key] = argv[++i];
  }
  return out;
}

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
    this.ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      const p = msg.id && this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
      else p.resolve(msg.result);
    };
    this.ready = new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = () => reject(new Error(`cannot connect to ${url}`));
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      // No answer (a probe whose event never came) must stop the run, not hang it.
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timed out after ${CDP_TIMEOUT_MS} ms waiting for ${method} while measuring: ${step}`));
      }, CDP_TIMEOUT_MS);
      const settle = (f) => (v) => (clearTimeout(timer), f(v));
      this.pending.set(id, { resolve: settle(resolve), reject: settle(reject), method });
    });
  }
  async eval(fn, ...fnArgs) {
    const expression = `(${fn})(...${JSON.stringify(fnArgs)})`;
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      // Keep the page's message, without the stack, so "missing selector: …" and
      // "timed out …" read as what they are.
      const d = r.exceptionDetails.exception?.description ?? r.exceptionDetails.text;
      throw new Error(d.split(/\r?\n/)[0].replace(/^Error: /, ""));
    }
    return r.result.value;
  }
  close() {
    this.ws.close();
  }
}

/** Polls the DevTools endpoint until the app page (not the splash) is there. */
async function findPage(deadline) {
  while (Date.now() < deadline) {
    try {
      const list = await (await fetch(`${endpoint}/json/list`)).json();
      const page = list.find((t) => t.type === "page" && /^http:\/\/127\.0\.0\.1:\d+\//.test(t.url));
      if (page) return page;
    } catch {
      // Not listening yet.
    }
    await sleep(50);
  }
  throw new Error(`no app page on ${endpoint}`);
}

// ------------------------------------------------------------ page helpers
// These run inside the page; they cannot close over anything here.

/** Installs window.__k, the small toolkit the other page functions share. */
function pageKit() {
  if (window.__k) return true;
  try {
    performance.setResourceTimingBufferSize(1000);
  } catch {
    // Older WebViews: the default buffer (250) is enough for one session.
  }
  const k = (window.__k = { draws: 0 });
  k.MODES = { Inicio: "home", Buscar: "search", "Tu biblioteca": "library", Descubrir: "discover" };
  k.task = () => new Promise((r) => setTimeout(r));
  k.frame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r)));
  /** The moment the page can show a change: a draw happens inside a frame, so
   *  the next task already follows its paint; a DOM change needs the next frame. */
  k.painted = (kind) => (kind === "draw" ? k.task() : k.frame());

  // Counts the map's redraws: draw() in mapCanvas.js paints the background
  // once with fillRect(0, 0, w, h) (an opaque canvas since 08593b3; before,
  // clearRect). Other fills in the map never start at the origin.
  const watchers = new Set();
  const counted = (name, first) => {
    const proto = CanvasRenderingContext2D.prototype;
    const orig = proto[name];
    proto[name] = function (...a) {
      if ((!first || (a[0] === 0 && a[1] === 0)) && this.canvas?.closest?.(".gmap__view")) {
        k.draws++;
        watchers.forEach((f) => f("draw"));
      }
      return orig.apply(this, a);
    };
  };
  counted("clearRect", false);
  counted("fillRect", true);

  // Times the body read + JSON.parse of genre-map.json (decodeMap runs after).
  const json = Response.prototype.json;
  Response.prototype.json = function () {
    const t = performance.now();
    const url = this.url;
    return json.call(this).then((v) => {
      if (/genre-map\.json/.test(url)) k.mapJson = { startMs: t, ms: performance.now() - t };
      return v;
    });
  };

  /** Resolves with how `test` became true ("now", "dom", "draw", "poll"). */
  k.waitFor = (test, what, ms = 15000) =>
    new Promise((resolve, reject) => {
      let over = false;
      let raf = 0;
      const mo = new MutationObserver(() => check("dom"));
      const timer = setTimeout(() => stop(new Error(`timed out after ${ms} ms waiting for ${what}`)), ms);
      function stop(err, kind) {
        if (over) return;
        over = true;
        clearTimeout(timer);
        mo.disconnect();
        watchers.delete(check);
        cancelAnimationFrame(raf);
        if (err) reject(err);
        else resolve(kind);
      }
      function check(kind) {
        if (over) return;
        let ok = false;
        try {
          ok = test();
        } catch (e) {
          return stop(e);
        }
        if (ok) stop(null, kind);
      }
      const poll = () => {
        check("poll");
        if (!over) raf = requestAnimationFrame(poll);
      };
      mo.observe(document, { subtree: true, childList: true, attributes: true });
      watchers.add(check);
      check("now");
      if (!over) raf = requestAnimationFrame(poll);
    });

  /** The app marks a running View Transition with data-vt on <html>. While it
   *  lasts its snapshot covers the page and swallows every tap. */
  k.settled = () => k.waitFor(() => !document.documentElement.hasAttribute("data-vt"), "the screen transition to end");

  k.q = (selector, what) => {
    const el = document.querySelector(selector);
    if (!el) throw new Error(`missing selector: ${selector}${what ? ` (${what})` : ""}`);
    return el;
  };
  k.center = (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  };

  // The mode bar: the left nav on a desktop, the tab bar on a phone. By class:
  // their accessible names differ ("Modos", "Secciones"). One CSS hides has no boxes.
  k.nav = () => {
    const nav = [...document.querySelectorAll("nav.leftnav, nav.tabbar")].find((n) => n.getClientRects().length > 0);
    if (!nav) throw new Error("missing selector: nav.leftnav or nav.tabbar (a visible one)");
    return nav;
  };
  k.navButton = (label) => {
    const b = [...k.nav().querySelectorAll("button")].find(
      (x) => (x.getAttribute("aria-label") ?? x.textContent).trim() === label
    );
    if (!b) throw new Error(`missing selector: mode bar button named "${label}"`);
    return b;
  };
  k.currentMode = () => {
    try {
      const b = k.nav().querySelector('button[aria-current="page"]');
      const label = b && (b.getAttribute("aria-label") ?? b.textContent).trim();
      return k.MODES[label] ?? null;
    } catch {
      return null;
    }
  };
  k.navKind = () => {
    const nav = k.nav();
    return nav.classList.contains("leftnav") ? "leftnav" : "tabbar";
  };

  // Each mode's "first content rendered". `base` (Descubrir): the draw count
  // that has to be exceeded, so a visit counts its own draw and not an old one.
  const screenOf = (id) => document.querySelector(`[data-screen="${id}"]:not([hidden])`);
  k.visible = (id) => !!screenOf(id);
  k.ready = {
    // The greeting comes with the feed (or the first steps of an empty library);
    // .hfeed alone is also the loading skeleton's class.
    home: () => !!screenOf("home")?.querySelector(".hm__greet"),
    // The hero form is hidden on a desktop (the top bar holds the field), so
    // the screen is ready with its first button.
    search: () => !!screenOf("search")?.querySelector("button"),
    library: () => !!screenOf("library")?.querySelector(".lhome, .lempty"),
    discover: () => !!screenOf("discover")?.querySelector(".dhome button.dtile"),
  };
  k.WHAT = {
    home: 'the Inicio content ([data-screen="home"] .hm__greet)',
    search: 'the Buscar screen ([data-screen="search"] button)',
    library: 'the Tu biblioteca list ([data-screen="library"] .lhome, or .lempty when the library is empty)',
    discover: 'the genre tiles ([data-screen="discover"] .dhome button.dtile)',
  };

  return true;
}

/** Waits for the first content of the mode the app opened on and for the
 *  library, and reports the start-up timings. */
function pageStartup() {
  const k = window.__k;
  const CHUNK = { home: /HomeScreen-/, search: /SearchScreen-/, library: /LibraryScreen-/, discover: /DiscoverView-/ };
  const find = (re) => performance.getEntriesByType("resource").filter((e) => re.test(e.name));
  return (async () => {
    // The mode bar marks the mode the app opened on.
    await k.waitFor(() => k.currentMode(), 'the mode bar (nav.leftnav or nav.tabbar, button[aria-current])', 30000);
    const id = k.currentMode();
    const present = k.ready[id](-1);
    if (!present) await k.painted(await k.waitFor(() => k.ready[id](-1), `${k.WHAT[id]} to be rendered`, 30000));
    const observed = performance.now();
    await k.waitFor(() => find(/\/api\/library/).length > 0, "the /api/library request", 30000);
    const lib = find(/\/api\/library/)[0];
    await k.waitFor(() => document.readyState === "complete", "document.readyState complete", 30000);
    const nav = performance.getEntriesByType("navigation")[0];
    const fcp = performance.getEntriesByName("first-contentful-paint")[0];
    const chunk = find(CHUNK[id])[0];
    const bound = Math.max(lib.responseEnd, chunk?.responseEnd ?? 0, fcp?.startTime ?? 0);
    return {
      timeOrigin: performance.timeOrigin,
      mode: id,
      domContentLoaded: Math.round(nav?.domContentLoadedEventEnd ?? 0),
      load: Math.round(nav?.loadEventEnd ?? 0),
      fcp: fcp ? Math.round(fcp.startTime) : null,
      libraryRequestStart: Math.round(lib.startTime),
      libraryResponseEnd: Math.round(lib.responseEnd),
      usable: Math.round(present ? bound : Math.max(bound, observed)),
      usableBasis: present ? "lower-bound" : "observed",
      viewport: `${innerWidth}x${innerHeight}`,
      nav: k.navKind(),
    };
  })();
}

/** Arms a one-shot probe on a mode button: its click -> first frame, screen
 *  shown, and the mode's own content painted. */
function pageArmSwitch(label, id) {
  const k = window.__k;
  const btn = k.navButton(label);
  const base = k.draws;
  window.__perf = new Promise((resolve, reject) => {
    btn.addEventListener(
      "click",
      (e) => {
        const t0 = e.timeStamp;
        const out = { t0 };
        const at = (name) => () => {
          out[name] = performance.now() - t0;
        };
        const frame = k.frame().then(at("frame"));
        const shown = k
          .waitFor(
            () => k.visible(id) && btn.getAttribute("aria-current") === "page",
            `the ${id} screen to be shown after clicking "${label}"`
          )
          .then(k.painted)
          .then(at("shown"));
        const content = k
          .waitFor(() => k.ready[id](base), `${k.WHAT[id]} after clicking "${label}"`)
          .then(k.painted)
          .then(at("content"));
        Promise.all([frame, shown, content]).then(() => resolve(out), reject);
      },
      { once: true, capture: true }
    );
  });
  return k.center(btn);
}

/** Arms a one-shot probe on a mode button: pointerdown -> end of the next frame,
 *  and whether :active is on by then (the press feedback). */
function pageArmTap(label) {
  const k = window.__k;
  const el = k.navButton(label);
  window.__tapEl = el;
  window.__perf = new Promise((resolve) => {
    el.addEventListener(
      "pointerdown",
      (e) => {
        const t0 = e.timeStamp;
        requestAnimationFrame(() =>
          setTimeout(() => resolve({ frame: performance.now() - t0, active: el.matches(":active") }))
        );
      },
      { once: true, capture: true }
    );
  });
  return k.center(el);
}

/** Arms a probe on the map card: click -> the map's first drawn frame. */
function pageArmMap() {
  const k = window.__k;
  const el = k.q('[data-screen="discover"] .dmap', "the map card");
  el.scrollIntoView({ block: "center" });
  const base = k.draws;
  window.__perf = new Promise((resolve, reject) => {
    el.addEventListener(
      "click",
      (e) => {
        const t0 = e.timeStamp;
        k.waitFor(() => k.draws > base, "the genre map to be drawn")
          .then(k.painted)
          .then(() => resolve(performance.now() - t0), reject);
      },
      { once: true, capture: true }
    );
  });
  return k.center(el);
}

/** Records requestAnimationFrame intervals until stopped. */
function pageFramesStart() {
  const run = (window.__framesRun = (window.__framesRun ?? 0) + 1);
  window.__frames = [];
  window.__framesDraws = window.__k?.draws ?? 0;
  window.__scrollMax = 0;
  const tick = (ts) => {
    if (window.__framesRun !== run) return;
    window.__frames.push(ts);
    window.__scrollMax = Math.max(window.__scrollMax, window.scrollY);
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

function pageFramesStop() {
  window.__framesRun += 1;
  const s = window.__frames;
  const gaps = s.slice(1).map((v, i) => v - s[i]).sort((a, b) => a - b);
  const median = gaps[Math.floor(gaps.length / 2)] ?? 0;
  const total = s.length > 1 ? s[s.length - 1] - s[0] : 0;
  return {
    frames: s.length,
    durationMs: Math.round(total),
    fps: total ? Math.round(((s.length - 1) * 1000) / total * 10) / 10 : 0,
    refreshMs: Math.round(median * 100) / 100,
    p95Ms: Math.round((gaps[Math.floor(gaps.length * 0.95)] ?? 0) * 10) / 10,
    longestMs: Math.round((gaps[gaps.length - 1] ?? 0) * 10) / 10,
    // A frame "dropped" when its interval is over 1.5 refreshes.
    droppedPct: gaps.length ? Math.round((gaps.filter((g) => g > median * 1.5).length / gaps.length) * 1000) / 10 : 0,
    // How far the page got scrolled (to tell a fling that moved from one that did not).
    maxScrollPx: Math.round(window.__scrollMax),
    // Redraws of the Discover map since pageFramesStart (0 elsewhere).
    mapDraws: (window.__k?.draws ?? 0) - window.__framesDraws,
  };
}

/** What the page requested for Discover, from Resource Timing. */
function pageDiscoverResources() {
  const res = performance.getEntriesByType("resource");
  const pick = (re) =>
    res
      .filter((e) => re.test(e.name))
      .map((e) => ({
        url: e.name.replace(location.origin, ""),
        startMs: Math.round(e.startTime),
        responseEndMs: Math.round(e.responseEnd),
        durationMs: Math.round(e.duration * 10) / 10,
        transferBytes: e.transferSize,
        bodyBytes: e.encodedBodySize,
        decodedBytes: e.decodedBodySize,
      }));
  return {
    chunk: pick(/DiscoverView-.*\.js/),
    genreMap: pick(/genre-map\.json/),
    api: pick(/\/api\/discover/),
    jsonMs: window.__k?.mapJson ? Math.round(window.__k.mapJson.ms * 10) / 10 : null,
  };
}

/** Opens "Explorar la biblioteca" from the Inicio feed. */
async function pageOpenLibrary() {
  const k = window.__k;
  const root = k.q('[data-screen="home"]:not([hidden])', "the Inicio screen");
  const card = [...root.querySelectorAll("button.xcard")].find((b) => /Explorar la biblioteca/.test(b.textContent));
  if (!card) throw new Error('missing selector: [data-screen="home"] button.xcard "Explorar la biblioteca"');
  card.click();
  await k.waitFor(() => root.querySelector(".lpage .vlist .vrow"), 'the library page rows (.lpage .vlist .vrow)');
  window.scrollTo(0, 0);
  await k.frame();
  // How far the page can scroll: 0 when the whole library fits on screen.
  const scrollable = Math.max(0, document.documentElement.scrollHeight - innerHeight);
  return {
    rows: root.querySelectorAll(".vlist .vrow").length,
    total: Number(root.querySelector(".vlist [aria-setsize]")?.getAttribute("aria-setsize")),
    scrollable,
  };
}

/** Leaves the library page with "Volver": the top bar's on a desktop (when
 *  there is one), the page's own on a phone. */
async function pageCloseLibrary() {
  const k = window.__k;
  const root = k.q('[data-screen="home"]:not([hidden])', "the Inicio screen");
  const bar = [...document.querySelectorAll('.topbar :is([aria-label="Volver"], [aria-label^="Volver a"])')].find((b) => b.getClientRects().length > 0);
  const back = bar || root.querySelector('.lpage .vback, .lpage .hback, .lpage [aria-label="Volver"], .lpage [aria-label^="Volver a"]');
  if (!back) throw new Error('missing selector: .topbar [aria-label^="Volver"] or [data-screen="home"] .lpage .hback');
  back.click();
  await k.waitFor(() => root.querySelector(".hfeed"), 'the Inicio feed (.hfeed) after "Volver"');
  await k.frame();
  return true;
}

// ------------------------------------------------------------------ input

async function press(cdp, { x, y }) {
  if (touch) {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
  } else {
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
  }
}

async function release(cdp, { x, y }) {
  if (touch) {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } else {
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
  }
}

async function tapAt(cdp, point) {
  await press(cdp, point);
  await release(cdp, point);
}

async function moveTo(cdp, { x, y }) {
  if (touch) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y }] });
  else await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "left", buttons: 1 });
}

/** Drags in circles around (cx, cy) for `ms`, `turns` times round. */
async function dragCircles(cdp, { cx, cy, radius }, ms, turns = 2) {
  const at = (a) => ({ x: cx + Math.cos(a) * radius, y: cy + Math.sin(a) * radius });
  const start = at(0);
  await press(cdp, start);
  const t0 = performance.now();
  let last = start;
  for (;;) {
    const t = performance.now() - t0;
    if (t >= ms) break;
    last = at((t / ms) * turns * 2 * Math.PI);
    await moveTo(cdp, last);
    await sleep(8);
  }
  await release(cdp, last);
}

/** Turns the wheel over (cx, cy) for `ms`: negative deltaY zooms in. */
async function wheel(cdp, { cx, cy }, deltaY, ms) {
  const t0 = performance.now();
  while (performance.now() - t0 < ms) {
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: cx, y: cy, deltaX: 0, deltaY });
    await sleep(16);
  }
}

/** Taps the mode button and returns the probe's timings (ms) plus the longest
 *  frame while the screen change settles. */
async function switchMode(cdp, label, id) {
  await cdp.eval(() => window.__k.settled());
  await cdp.eval(pageFramesStart);
  const point = await cdp.eval(pageArmSwitch, label, id);
  await tapAt(cdp, point);
  let out;
  try {
    out = await cdp.eval(() => window.__perf);
  } finally {
    await sleep(600); // let the transition finish before the next step
  }
  const frames = await cdp.eval(pageFramesStop);
  return { ...out, longestFrame: frames.longestMs };
}

const MODE_LABEL = { home: "Inicio", search: "Buscar", library: "Tu biblioteca", discover: "Descubrir" };

/** Goes to a mode without measuring (set-up between measurements). */
async function goTo(cdp, id) {
  if ((await cdp.eval(() => window.__k.currentMode())) === id) return;
  await switchMode(cdp, MODE_LABEL[id], id);
}

const median = (xs) => {
  const s = xs.filter((x) => x != null && !Number.isNaN(x)).sort((a, b) => a - b);
  return s.length ? Math.round(s[Math.floor(s.length / 2)] * 10) / 10 : null;
};
const max = (xs) => {
  const s = xs.filter((x) => x != null && !Number.isNaN(x));
  return s.length ? Math.round(Math.max(...s) * 10) / 10 : null;
};
const round = (x) => (x == null ? null : Math.round(x * 10) / 10);

/** Medians of a list of switchMode results. */
const summarize = (rs) => ({
  frameMedianMs: median(rs.map((r) => r.frame)),
  frameMaxMs: max(rs.map((r) => r.frame)),
  shownMedianMs: median(rs.map((r) => r.shown)),
  contentMedianMs: median(rs.map((r) => r.content)),
  contentMaxMs: max(rs.map((r) => r.content)),
  longestFrameMedianMs: median(rs.map((r) => r.longestFrame)),
  longestFrameMaxMs: max(rs.map((r) => r.longestFrame)),
  runs: rs.length,
});

/** Cold-starts the app on the phone; returns the launch time (device clock). */
async function launchOnPhone() {
  const run = (...a) => execFileSync(adb, a, { encoding: "utf8" });
  run("shell", "input", "keyevent", "KEYCODE_WAKEUP");
  run("shell", "am", "force-stop", PACKAGE);
  await sleep(2000);
  run("logcat", "-c");
  run("shell", "am", "start", "-W", "-n", `${PACKAGE}/.MainActivity`);
  // ActivityTaskManager logs the START with the device's wall clock, the same
  // clock as performance.timeOrigin in the WebView.
  let launchedAt = null;
  let pid = "";
  for (let i = 0; i < 100 && (!launchedAt || !pid); i++) {
    const log = run("logcat", "-d", "-v", "epoch", "-s", "ActivityTaskManager:I");
    const line = log.split("\n").find((l) => l.includes("START u0") && l.includes(PACKAGE));
    if (line) launchedAt = Math.round(parseFloat(line.trim().split(/\s+/)[0]) * 1000);
    pid = run("shell", "pidof", PACKAGE).trim();
    if (!launchedAt || !pid) await sleep(100);
  }
  if (!launchedAt || !pid) throw new Error("the app did not start");
  const port = new URL(endpoint).port;
  // The socket appears once the WebView exists, after the backend is up.
  for (let i = 0; i < 300; i++) {
    const sockets = run("shell", "cat", "/proc/net/unix");
    if (sockets.includes(`webview_devtools_remote_${pid}`)) break;
    await sleep(50);
  }
  run("forward", `tcp:${port}`, `localabstract:webview_devtools_remote_${pid}`);
  return launchedAt;
}

/** Errors that mean "the page is not ready yet" (a navigation is under way). */
const transient = (e) => !/missing selector|timed out after/.test(e.message);

/** Waits until the first load (/?token=…) has been redirected and is complete.
 *  DevTools lists the page with its URL while it is still about:blank. */
async function waitForSession(cdp) {
  const until = Date.now() + 30_000;
  while (Date.now() < until) {
    try {
      if (await cdp.eval(() => location.protocol === "http:" && document.readyState === "complete" && !location.search.includes("token="))) return;
    } catch (e) {
      if (!transient(e)) throw e;
    }
    await sleep(50);
  }
  throw new Error("timed out after 30000 ms waiting for the app's first load");
}

async function main() {
  let launchedAt = args["launched-at"] ? Number(args["launched-at"]) : null;
  let child = null;
  if (adb) launchedAt = await launchOnPhone();
  if (args.launch) {
    const port = new URL(endpoint).port || "9222";
    launchedAt = Date.now();
    child = spawn(args.launch, [], {
      env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` },
      stdio: "ignore",
      detached: false,
    });
  }

  const page = await findPage(Date.now() + 90_000);
  const cdp = new Cdp(page.webSocketDebuggerUrl);
  await cdp.ready;
  const result = { page: page.url.replace(/token=[^&]+/, "token=…"), warnings: [] };
  const warn = (msg) => {
    result.warnings.push(msg);
    console.error(`ui.mjs: warning: ${msg}`);
  };
  result.profile = midRange
    ? `mid-range (CPU throttle ${cpuThrottle}x, Slow 4G, 412x915 @2.625 DPR, touch)`
    : "default (no emulation)";
  console.error(`ui.mjs: profile: ${result.profile}`);
  if (midRange) await applyMidRangeProfile(cdp);
  // A desktop Chromium ignores touch input unless touch is emulated; on the
  // phone the input is real.
  if (touch && !adb) await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });

  if (args.reload) {
    // From the app's root URL, which opens on Inicio (the page may be on
    // another mode, and the mode is kept in the URL). The session cookie from the
    // first load carries over.
    // The HTTP cache is off for the whole run, so the chunks and genre-map.json
    // are really fetched.
    // Not before that first load is over: without its cookie "/" is "unauthorized".
    await waitForSession(cdp);
    await cdp.send("Network.enable");
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    launchedAt = Date.now();
    await cdp.send("Page.navigate", { url: new URL("/", page.url).href });
  }

  // The first load is /?token=…, which the backend redirects to a clean URL, and
  // a reload replaces the document: retry while there is no page to evaluate in.
  let s;
  for (let tries = 0; !s; tries++) {
    try {
      await cdp.eval(pageKit);
      s = await cdp.eval(pageStartup);
    } catch (e) {
      if (!transient(e) || tries > 200) throw e;
      await sleep(20);
    }
  }
  result.startup = {
    ...s,
    launchToNavigation: launchedAt ? Math.round(s.timeOrigin - launchedAt) : null,
    launchToUsable: launchedAt ? Math.round(s.timeOrigin + s.usable - launchedAt) : null,
  };
  delete result.startup.timeOrigin;
  result.startup.tracks = await cdp.eval(async () => (await (await fetch("/api/library")).json()).count);
  // What Discover cost before the user opened it: after the idle preload had its
  // chance, neither genre-map.json nor /api/discover should have been requested.
  // Read on the opening mode: Buscar asks /api/discover for its own genre tiles.
  await sleep(4000);
  const before = await cdp.eval(pageDiscoverResources);
  await goTo(cdp, "search"); // everything below starts from Buscar

  measuring("tap feedback");
  // Tap feedback: pointerdown on a real control that shows :active -> the frame
  // with it. The press is held until the frame ends so :active can be read.
  const tap = [];
  for (let i = 0; i < runs; i++) {
    await cdp.eval(() => window.__k.settled());
    const point = await cdp.eval(pageArmTap, "Tu biblioteca");
    await press(cdp, point);
    const t = await cdp.eval(() => window.__perf);
    // Chromium sets :active on a touch only after its show-press delay (~150 ms).
    if (touch) {
      await sleep(300);
      t.activeLater = await cdp.eval(() => window.__tapEl.matches(":active"));
    }
    tap.push(t);
    await release(cdp, point);
    // The release switched mode: let that transition start, then come back.
    await sleep(250);
    await goTo(cdp, "search");
  }
  result.tapFeedback = {
    control: "mode bar button",
    medianMs: median(tap.map((t) => t.frame)),
    maxMs: max(tap.map((t) => t.frame)),
    activeShown: `${tap.filter((t) => t.active).length}/${tap.length}`,
    ...(touch && { activeAfter300ms: `${tap.filter((t) => t.activeLater).length}/${tap.length}` }),
    runs: tap.length,
  };

  measuring("first visits");
  // First visits (cold). Descubrir goes first, straight from Buscar, so its
  // JS chunk (not preloaded by the idle callback, which only guesses the next
  // mode) and genre-map.json are both fetched inside the measurement.
  const cold = await switchMode(cdp, "Descubrir", "discover");
  const afterCold = await cdp.eval(pageDiscoverResources);
  // "Empieza por un género": the user's own genres were not ready, so the app
  // waited for them (PATIENCE_MS in discover/Home.jsx) before offering these.
  const starters = await cdp.eval(() => /Empieza/.test(document.querySelector("#d-gen")?.textContent ?? ""));
  const clickAt = cold.t0;
  const map = afterCold.genreMap[0];
  const chunk = afterCold.chunk[0];
  const coldLibrary = await switchMode(cdp, "Tu biblioteca", "library");
  await goTo(cdp, "search");

  measuring("mode switches");
  // Mode switch, warm: Buscar -> Tu biblioteca -> Descubrir -> Buscar.
  const toLibrary = [];
  const toDiscover = [];
  const toSearch = [];
  for (let i = 0; i < runs; i++) {
    toLibrary.push(await switchMode(cdp, "Tu biblioteca", "library"));
    toDiscover.push(await switchMode(cdp, "Descubrir", "discover"));
    toSearch.push(await switchMode(cdp, "Buscar", "search"));
  }
  result.modeSwitch = {
    firstVisit: {
      discover: { frameMs: round(cold.frame), shownMs: round(cold.shown), contentMs: round(cold.content), longestFrameMs: cold.longestFrame },
      library: { frameMs: round(coldLibrary.frame), shownMs: round(coldLibrary.shown), contentMs: round(coldLibrary.content), longestFrameMs: coldLibrary.longestFrame },
    },
    toLibrary: summarize(toLibrary),
    toDiscover: summarize(toDiscover),
    toSearch: summarize(toSearch),
  };

  measuring("library scroll");
  // Library scroll: open "Explorar la biblioteca" (the virtual list) from
  // Inicio, fling through it and back, close it.
  await goTo(cdp, "home");
  // An empty library has no "Explorar la biblioteca" card to open.
  const lib = result.startup.tracks === 0 ? null : await cdp.eval(pageOpenLibrary);
  if (lib) await sleep(700); // the rows' entry cascade
  const vp = await cdp.eval(() => ({ w: innerWidth, h: innerHeight }));
  if (!lib) {
    result.libraryScroll = { skipped: "empty library" };
  } else if (lib.scrollable < vp.h) {
    // A small library scrolls less than one screen: there is not enough list
    // to fling and no frame rate to read. Skip instead of warning.
    await cdp.eval(pageCloseLibrary);
    result.libraryScroll = { skipped: `library scrolls less than one screen (${lib.total || lib.rows} rows, ${lib.scrollable} px)` };
  } else {
    const flings = [];
    // A desktop Chromium with emulated touch does not scroll for a synthesized touch
    // gesture: fall back to the mouse wheel's, and say so.
    let source = touch ? "touch" : "mouse";
    const fling = async () => {
      await cdp.eval(pageFramesStart);
      for (const dir of [-1, 1]) {
        await cdp.send("Input.synthesizeScrollGesture", {
          x: Math.round(vp.w / 2),
          y: Math.round(vp.h * 0.6),
          yDistance: dir * Math.round(vp.h * 4),
          speed: 2000,
          gestureSourceType: source,
          repeatCount: 1,
        });
      }
      return cdp.eval(pageFramesStop);
    };
    for (let i = 0; i < 3; i++) {
      let f = await fling();
      if (i === 0 && source === "touch" && !adb && !(f.maxScrollPx > vp.h)) {
        source = "mouse";
        f = await fling();
      }
      flings.push(f);
    }
    await cdp.eval(pageCloseLibrary);
    if (!(max(flings.map((f) => f.maxScrollPx)) > vp.h)) {
      warn("the library fling did not scroll the page (maxScrollPx too small): libraryScroll numbers are meaningless");
    }
    result.libraryScroll = {
      rowsMounted: lib.rows,
      rowsTotal: lib.total,
      gesture: source,
      flings,
      medianFps: median(flings.map((f) => f.fps)),
      medianP95Ms: median(flings.map((f) => f.p95Ms)),
      medianDroppedPct: median(flings.map((f) => f.droppedPct)),
      longestFrameMs: max(flings.map((f) => f.longestMs)),
    };
  }
  await goTo(cdp, "search");
  await sleep(300);

  measuring("genre map");
  // Discover: open the map from its home (first draw), then pan and zoom.
  await goTo(cdp, "discover");
  await sleep(500);
  const opened = [];
  for (let i = 0; i < runs; i++) {
    await tapAt(cdp, await cdp.eval(pageArmMap));
    opened.push(await cdp.eval(() => window.__perf));
    await sleep(600);
    if (i === runs - 1) break;
    await cdp.eval(() => history.back());
    await cdp.eval(() => window.__k.waitFor(() => window.__k.ready.discover(), window.__k.WHAT.discover));
    await sleep(400);
  }
  // Where to drag and zoom: a circle whose centre and four edges land on the
  // canvas itself, so the legend or a panel over the map (landscape phones,
  // narrow windows) does not swallow the gesture.
  const where = await cdp.eval(() => {
    const c = window.__k.q('[data-screen="discover"] .gmap__view canvas', "the map canvas");
    const r = c.getBoundingClientRect();
    const hits = (x, y) => document.elementFromPoint(x, y) === c;
    for (const k of [0.2, 0.12, 0.06]) {
      const radius = Math.min(r.width, r.height) * k;
      for (const fy of [0.5, 0.35, 0.65, 0.2, 0.8]) {
        for (const fx of [0.38, 0.5, 0.25, 0.62, 0.75, 0.15, 0.85]) {
          const cx = r.left + r.width * fx;
          const cy = r.top + r.height * fy;
          if ([[0, 0], [radius, 0], [-radius, 0], [0, radius], [0, -radius]].every(([dx, dy]) => hits(cx + dx, cy + dy))) {
            return { cx, cy, radius };
          }
        }
      }
    }
    return { cx: r.left + r.width * 0.38, cy: r.top + r.height * 0.5, radius: Math.min(r.width, r.height) * 0.2 };
  });
  await cdp.eval(pageFramesStart);
  await dragCircles(cdp, where, 2000);
  await sleep(600); // the release's inertia
  const pan = await cdp.eval(pageFramesStop);
  if (pan.mapDraws < 5) warn(`the map was redrawn only ${pan.mapDraws} times during the drag: the pan did not register`);

  await cdp.eval(pageFramesStart);
  await wheel(cdp, where, -100, 1000);
  await wheel(cdp, where, 100, 1000);
  await sleep(400);
  const zoom = await cdp.eval(pageFramesStop);
  if (zoom.mapDraws < 5) warn(`the map was redrawn only ${zoom.mapDraws} times during the wheel zoom: the zoom did not register`);
  await cdp.eval(() => window.__k.q('[data-screen="discover"] button[aria-label="Ver todo el mapa"]', "fit button").click());
  await sleep(600);

  const afterAll = await cdp.eval(pageDiscoverResources);

  result.discover = {
    // "starter": the tiles' times include the app's own wait of up to 2.5 s for
    // the user's genres (always so with a seeded library). Read shownMs instead.
    tiles: starters ? "starter" : "own",
    cold: {
      tilesMs: round(cold.content),
      shownMs: round(cold.shown),
      chunkPreloaded: chunk ? chunk.startMs < clickAt : null,
      chunkMs: chunk ? { startAfterClick: round(chunk.startMs - clickAt), durationMs: chunk.durationMs, bodyBytes: chunk.bodyBytes } : null,
      genreMap: map && {
        startAfterClickMs: round(map.startMs - clickAt),
        fetchMs: map.durationMs,
        // Reading the body and JSON.parse (Response.json()); decodeMap and the
        // render follow inside responseToTilesMs.
        jsonMs: afterCold.jsonMs,
        transferBytes: map.transferBytes,
        bodyBytes: map.bodyBytes,
        decodedBytes: map.decodedBytes,
        // Response end -> genre tiles painted: JSON, decodeMap, render.
        responseToTilesMs: round(clickAt + cold.content - map.responseEndMs),
      },
    },
    warm: {
      tilesMedianMs: median(toDiscover.map((r) => r.content)),
      tilesMaxMs: max(toDiscover.map((r) => r.content)),
      runs: toDiscover.length,
    },
    // Tap on "Abrir el mapa" -> the map's first drawn frame. The first one also
    // fetches the map page's own chunk.
    mapOpen: { firstMs: round(opened[0]), medianMs: median(opened), maxMs: max(opened), runs: opened.length },
    pan: { gesture: touch ? "touch drag" : "mouse drag", ...pan },
    zoom: { gesture: "wheel, 1 s in then 1 s out", ...zoom },
  };
  result.discoverOnStartup = {
    // Requests made before the first visit to Descubrir (after 4 s idle).
    genreMapRequested: before.genreMap.length > 0,
    apiDiscoverRequested: before.api.length > 0,
    chunkRequested: before.chunk.length > 0 ? `at ${before.chunk[0].startMs} ms` : false,
    // Everything after the whole run, to show it does get fetched once opened.
    afterRun: {
      genreMapRequests: afterAll.genreMap.length,
      apiDiscoverRequests: afterAll.api.length,
      apiDiscoverDurationMs: afterAll.api.map((r) => r.durationMs),
    },
  };

  cdp.close();
  if (child) child.kill();

  if (args.json) console.log(JSON.stringify(result));
  else console.log(JSON.stringify(result, null, 2));
  process.exit(result.warnings.length ? 2 : 0);
}

main().catch((e) => {
  const clear = /^(missing selector|timed out after)/.test(e.message ?? "");
  console.error(clear ? `ui.mjs: ${e.message}` : e);
  process.exit(1);
});
