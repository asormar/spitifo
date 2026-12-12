#!/usr/bin/env python3
"""Time streaming playback and track changes with the app's real player engine.

    python scripts/perf/stream_bench.py [--rounds 3] [--json out.json]

Starts the backend from this checkout (a throwaway data folder and library,
yt-dlp on), opens Playwright's headless Chromium (`--channel msedge` for
Edge, the engine WebView2 uses, where it is installed) on the backend's
origin and drives
`frontend/src/player/engine.js` plus `streamPrefetch.js`, bundled with esbuild,
the way the app does: the same `/api/stream` sources, the same preloading and
the same "prepare ahead" calls. Every round takes a queue of 8 songs nobody has
asked for yet (found with a yt-dlp search at start) and measures, from the call
to the audio element's `playing` (or `seeked`) event:

- `cold`: play the first song of the queue, not prepared (tap a search result);
- `next`: "next" after 10 s of listening;
- `prev`: "previous" 2 s later (back to the song that just played);
- `jump`: tap the 6th song of the queue in the Queue view, 6 s later;
- `seek`: move the bar to 60 % of the song, 8 s later;
- `tap`: a search result nobody prepared, tapped: the row's pointerdown
  prepares it (as `resultPlayback.js` does) 100 ms before the click;
- `hover`: the same with the mouse resting 400 ms on the row first;
- `visible`: a row already on screen (no hover, no touch): its stream is
  prepared when it becomes visible and the tap counts from the play call.

`tap` and `hover` count from the click. On a checkout without the pointer
intent, pass `--no-intent`: then nothing is prepared before the click.

Medians and every sample are printed; `--json` also writes them to a file.
Needs the frontend's node_modules (esbuild) and Python Playwright with its
Chromium. Network-bound: run it on a quiet connection and compare runs made
the same day.
"""
from __future__ import annotations

import argparse
import concurrent.futures
import json
import os
import secrets
import shutil
import statistics
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parents[2]
#: The checkout whose backend and engine are measured (`--root`): another
#: worktree (say, main) can be timed with this script and these node_modules.
ROOT = HERE
FRONTEND = ROOT / "frontend"
READY = "SPITIFO_READY port="

#: Well-known songs with an official upload; each round takes 8 of them.
QUERIES = [
    "Queen Bohemian Rhapsody official audio", "Daft Punk Get Lucky audio",
    "Rosalia Malamente audio", "Coldplay Viva La Vida audio",
    "Bad Bunny Titi Me Pregunto audio", "Adele Rolling in the Deep audio",
    "The Weeknd Blinding Lights audio", "Shakira Hips Dont Lie audio",
    "Nirvana Smells Like Teen Spirit audio", "Dua Lipa Levitating audio",
    "Michael Jackson Billie Jean audio", "Arctic Monkeys Do I Wanna Know audio",
    "Bizarrap Quevedo Session 52 audio", "Radiohead Creep audio",
    "Fleetwood Mac Dreams audio", "Karol G Provenza audio",
    "Oasis Wonderwall audio", "Billie Eilish bad guy audio",
    "ABBA Dancing Queen audio", "Mana Rayando el Sol audio",
    "Gorillaz Feel Good Inc audio", "Juanes La Camisa Negra audio",
    "Pink Floyd Wish You Were Here audio", "Tame Impala The Less I Know The Better audio",
    "Soda Stereo De Musica Ligera audio", "Bruno Mars Uptown Funk audio",
    "Red Hot Chili Peppers Californication audio", "Enrique Iglesias Bailando audio",
    "Linkin Park In the End audio", "Amy Winehouse Back to Black audio",
    "Kendrick Lamar HUMBLE audio", "Los Prisioneros Tren al Sur audio",
    "Daddy Yankee Gasolina audio", "Gloria Gaynor I Will Survive audio",
    "The Killers Mr Brightside audio", "Calle 13 Latinoamerica audio",
    "Muse Uprising audio", "Selena Bidi Bidi Bom Bom audio",
    "David Bowie Heroes audio", "Natalia Lafourcade Hasta la Raiz audio",
    "Kings of Leon Sex on Fire audio", "Alejandro Sanz Corazon Partio audio",
    "The Strokes Last Nite audio", "Cafe Tacvba Eres audio",
]
QUEUE_LEN = 8
#: Three more songs per round play as lone results: `visible`, `tap`, `hover`.
ROUND_LEN = QUEUE_LEN + 3
#: pointerdown -> click of a tap or a mouse click, and mouse dwell before one.
TAP_LEAD_MS = 100
HOVER_LEAD_MS = 400

ENTRY = """
import { createEngine } from "./src/player/engine.js";
import { bindStreamPrefetch } from "./src/player/streamPrefetch.js";
import { prepareVisibleStream, watchVisible } from "./src/listen/rows.jsx";
window.__bench = { createEngine, bindStreamPrefetch, prepareVisibleStream, watchVisible };
"""

PAGE = """<!doctype html><meta charset="utf-8"><title>stream bench</title>
<script>%s</script>
<script>
(() => {
  const events = [];
  const elements = [];
  const createAudio = () => {
    const a = new Audio();
    elements.push(a);
    for (const type of ["playing", "seeked", "error"]) {
      a.addEventListener(type, () =>
        events.push({ type, at: performance.now(), src: a.currentSrc || a.src || "" }));
    }
    return a;
  };
  const engine = window.__bench.createEngine({ createAudio });
  window.__bench.bindStreamPrefetch(engine);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (type, from, src, timeout = 30000) => {
    const end = performance.now() + timeout;
    while (performance.now() < end) {
      const hit = events.find((e) => e.at >= from
        && (e.type === type || e.type === "error")
        && (!src || e.src.endsWith(src)));
      if (hit) {
        if (hit.type === "error") throw new Error("audio error on " + hit.src);
        return hit.at - from;
      }
      await sleep(1);
    }
    throw new Error("timeout waiting for " + type + " on " + src);
  };
  const tracks = (ids) => ids.map((id) => {
    const url = "https://www.youtube.com/watch?v=" + id;
    return { key: "stream:" + url, kind: "stream", title: id, label: id,
             src: "/api/stream?url=" + encodeURIComponent(url),
             result: { extra: { webpage_url: url } } };
  });
  const prepare = (track) => fetch("/api/stream/prepare", { method: "POST",
    body: JSON.stringify({ url: track.result.extra.webpage_url }) });
  window.runRound = async (ids, intent) => {
    const all = tracks(ids);
    const q = all.slice(0, 8);
    const out = {};
    let t0 = performance.now();
    engine.play(q[0], { queue: q, index: 0 });
    out.cold = await waitFor("playing", t0, q[0].src);
    await sleep(10000);
    t0 = performance.now();
    engine.next();
    out.next = await waitFor("playing", t0, q[1].src);
    await sleep(2000);
    t0 = performance.now();
    engine.prev();
    out.prev = await waitFor("playing", t0, q[0].src);
    await sleep(6000);
    t0 = performance.now();
    engine.playAt(5);
    out.jump = await waitFor("playing", t0, q[5].src);
    await sleep(8000);
    const dur = engine.getState().duration || 180;
    t0 = performance.now();
    engine.seek(dur * 0.6);
    out.seek = await waitFor("seeked", t0, q[5].src);
    await sleep(1500);
    /* Visible row, no hover or touch: watchVisible prepares it on sight. */
    const visTrack = all[10];
    const vel = document.createElement("div");
    vel.dataset.streamUrl = visTrack.result.extra.webpage_url;
    document.body.append(vel);
    if (intent) window.__bench.watchVisible(vel);
    await sleep(1200);
    t0 = performance.now();
    engine.play(visTrack, { queue: [visTrack], index: 0 });
    out.visible = await waitFor("playing", t0, visTrack.src);
    vel.remove();
    await sleep(1500);
    for (const [name, lead, track] of [["tap", 100, all[8]], ["hover", 400, all[9]]]) {
      if (intent) prepare(track);
      await sleep(lead);
      t0 = performance.now();
      engine.play(track, { queue: [track], index: 0 });
      out[name] = await waitFor("playing", t0, track.src);
      await sleep(3000);
    }
    engine.pause();
    for (const k of Object.keys(out)) out[k] = Math.round(out[k] * 10) / 10;
    return out;
  };
})();
</script>"""


def find_ids(count: int) -> list[str]:
    """Video ids for the first songs of QUERIES that a flat search finds."""
    import yt_dlp

    def one(q: str) -> str | None:
        opts = {"quiet": True, "no_warnings": True, "extract_flat": True,
                "skip_download": True}
        try:
            with yt_dlp.YoutubeDL(opts) as ydl:
                info = ydl.extract_info(f"ytsearch1:{q}", download=False)
            entries = info.get("entries") or []
            return entries[0]["id"] if entries else None
        except Exception:
            return None

    with concurrent.futures.ThreadPoolExecutor(8) as pool:
        ids = [i for i in pool.map(one, QUERIES[:count + 8]) if i]
    seen: list[str] = []
    for i in ids:
        if i not in seen:
            seen.append(i)
    if len(seen) < count:
        raise RuntimeError(f"only {len(seen)} songs found, {count} needed")
    return seen[:count]


def bundle(out: Path) -> str:
    modules = HERE / "frontend" / "node_modules"
    esbuild = modules / ".bin" / ("esbuild.cmd" if os.name == "nt" else "esbuild")
    if not esbuild.exists():
        raise RuntimeError("frontend/node_modules missing: run npm ci in frontend/")
    entry = FRONTEND / "__stream_bench_entry.js"
    entry.write_text(ENTRY, encoding="utf-8")
    try:
        subprocess.run([str(esbuild), str(entry), "--bundle", "--format=iife",
                        "--log-level=warning", "--alias:react=preact/compat",
                        f"--outfile={out}"], check=True, cwd=FRONTEND,
                       env={**os.environ, "NODE_PATH": str(modules)})
    finally:
        entry.unlink(missing_ok=True)
    return out.read_text(encoding="utf-8")


def start_backend(python: str, data: Path, log_path: Path):
    token = secrets.token_hex(16)
    library = data / "library"
    library.mkdir()
    env = {**os.environ, "SPITIFO_PORT": "0", "SPITIFO_TOKEN": token,
           "SPITIFO_DATA_DIR": str(data / "data"), "SPITIFO_LIBRARY": str(library),
           "YTDLP_ENABLED": "1", "PYTHONIOENCODING": "utf-8",
           # A fresh data folder would download the newest yt-dlp 10 s after
           # start, which an installed app does once a day: keep it out.
           "SPITIFO_YTDLP_AUTOUPDATE": "0"}
    log = open(log_path, "w", encoding="utf-8")
    proc = subprocess.Popen([python, "-m", "backend.app"], env=env, cwd=ROOT,
                            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=log, text=True, encoding="utf-8")
    port = None
    for line in proc.stdout:
        if line.startswith(READY):
            port = int(line[len(READY):].strip())
            break
    if port is None:
        log.close()
        raise RuntimeError(f"backend exited with {proc.wait()} before READY")
    threading.Thread(target=lambda: [None for _ in proc.stdout], daemon=True).start()
    return proc, log, port, token


def watch_requests(page) -> None:
    """Print each /api/stream request: range asked, status and its timing."""
    t0 = time.perf_counter()

    def done(req):
        if "/api/stream?" not in req.url:
            return
        t = req.timing
        vid = req.url.split("v%3D", 1)[-1][:11]
        print(f"  {time.perf_counter() - t0:8.2f}s {vid} range={req.headers.get('range')} "
              f"headers={t['responseStart']:.0f} ms end={t['responseEnd']:.0f} ms", flush=True)

    page.on("requestfinished", done)
    page.on("requestfailed", lambda req: "/api/stream?" in req.url and print(
        f"  {time.perf_counter() - t0:8.2f}s failed {req.url[-11:]} {req.failure}", flush=True))


def stop(proc) -> None:
    """Kill the backend and whatever it started (ffmpeg, yt-dlp helpers): on
    Windows a child still holding the log would keep the temp folder alive."""
    if os.name == "nt":
        subprocess.run(["taskkill", "/T", "/F", "/PID", str(proc.pid)],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    proc.kill()
    proc.wait()


def resolve_times(log_path: Path) -> list[tuple[str, int]]:
    """`stream resolve <key>: fast 212 ms` lines the backend logged, as
    (path, ms): `fast` is the quick yt-dlp path, `full` the fallback."""
    out = []
    for line in log_path.read_text(encoding="utf-8", errors="replace").splitlines():
        if "stream resolve" in line and line.rstrip().endswith(" ms"):
            parts = line.rstrip()[:-3].rsplit(" ", 2)
            try:
                out.append((parts[1], int(parts[2])))
            except (IndexError, ValueError):
                pass
    return out


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--rounds", type=int, default=3)
    p.add_argument("--channel", default="chromium", help="chromium (Playwright's) or msedge")
    p.add_argument("--python", default=sys.executable)
    p.add_argument("--root", type=Path, help="checkout to measure (default: this one)")
    p.add_argument("--json", type=Path, help="also write the results here")
    p.add_argument("--requests", action="store_true",
                   help="print every /api/stream request (range, status, timing)")
    p.add_argument("--no-intent", action="store_true",
                   help="tap/hover without preparing first (code before the pointer intent)")
    p.add_argument("--log", type=Path, help="keep a copy of the backend's log here")
    p.add_argument("--warm-s", type=float, default=10.0,
                   help="wait after the first /api/library so the warm-up is done")
    args = p.parse_args()
    global ROOT, FRONTEND
    if args.root:
        ROOT = args.root.resolve()
        FRONTEND = ROOT / "frontend"

    from playwright.sync_api import sync_playwright

    ids = find_ids(args.rounds * ROUND_LEN)
    with tempfile.TemporaryDirectory(prefix="spitifo-stream-bench-") as tmp:
        tmp_path = Path(tmp)
        script = bundle(tmp_path / "bench.js")
        log_path = tmp_path / "backend.log"
        proc, log, port, token = start_backend(args.python, tmp_path, log_path)
        rounds = []
        failures: list[str] = []
        try:
            base = f"http://127.0.0.1:{port}"
            with sync_playwright() as pw:
                launch = {"headless": True,
                          "args": ["--autoplay-policy=no-user-gesture-required"]}
                if args.channel != "chromium":
                    launch["channel"] = args.channel
                browser = pw.chromium.launch(**launch)
                try:
                    page = browser.new_page()
                    if args.requests:
                        watch_requests(page)
                    page.goto(f"{base}/?token={token}")  # leaves the session cookie
                    # The app's first /api/library is what starts the backend's
                    # yt-dlp warm-up (import, visitor data, YoutubeDL pool).
                    page.request.get(f"{base}/api/library")
                    time.sleep(args.warm_s)
                    page.route(f"{base}/__bench", lambda r: r.fulfill(
                        status=200, content_type="text/html", body=PAGE % script))
                    page.goto(f"{base}/__bench")
                    for i in range(args.rounds):
                        chunk = ids[i * ROUND_LEN:(i + 1) * ROUND_LEN]
                        try:
                            r = page.evaluate("([ids, intent]) => window.runRound(ids, intent)",
                                              [chunk, not args.no_intent])
                        except Exception as e:
                            # A song that does not play is a result too: count
                            # it and go on with a fresh page.
                            failures.append(str(e).splitlines()[0])
                            print(f"round {i + 1}: FAILED {failures[-1]}", flush=True)
                            page.goto(f"{base}/__bench")
                            continue
                        rounds.append(r)
                        print(f"round {i + 1}: " + "  ".join(f"{k}={v} ms" for k, v in r.items()),
                              flush=True)
                finally:
                    browser.close()
        except Exception:
            stop(proc)
            log.close()
            tail = log_path.read_text(encoding="utf-8", errors="replace").splitlines()[-15:]
            print("backend log (last lines):\n" + "\n".join(tail), file=sys.stderr)
            raise
        else:
            stop(proc)
            log.close()
        resolves = resolve_times(log_path)
        if args.log:
            shutil.copyfile(log_path, args.log)
        # The temp folder goes with the `with`; the log is read before.
    keys = list(rounds[0]) if rounds else []
    median = {k: round(statistics.median(r[k] for r in rounds), 1) for k in keys}
    print("median: " + "  ".join(f"{k}={v} ms" for k, v in median.items()))
    if failures:
        print(f"failed rounds: {len(failures)}")
    if resolves:
        print(f"backend resolves: {len(resolves)}, median "
              f"{statistics.median(ms for _, ms in resolves):.0f} ms: "
              + " ".join(f"{path}:{ms}" for path, ms in resolves))
    result = {"when": time.strftime("%Y-%m-%d %H:%M"), "channel": args.channel,
              "rounds": rounds, "median": median, "failures": failures,
              "resolves": resolves}
    if args.json:
        args.json.write_text(json.dumps(result, indent=2), encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
