#!/usr/bin/env node
// Fails when a build output is over its size budget (scripts/perf/budgets.json).
//
//   node scripts/perf/check_size.mjs bundle frontend/dist
//   node scripts/perf/check_size.mjs installer dist/spitifo-X.Y.Z-windows-setup.exe
//   node scripts/perf/check_size.mjs apk dist/spitifo-X.Y.Z-android.apk
//
// `bundle` adds up every .js and every .css file under the folder (raw bytes:
// what the WebView parses; gzip is printed for reference only), and then the
// entry chunk on its own: the script, modulepreload and stylesheet tags of the
// folder's index.html, which is what the first paint waits for. The result also
// goes to the job summary when GITHUB_STEP_SUMMARY is set. No dependencies.

import { appendFileSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

const budgets = JSON.parse(readFileSync(new URL("./budgets.json", import.meta.url), "utf8"));
const [kind, target] = process.argv.slice(2);

function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]
  );
}

function sizes(name, list, budget) {
  const bytes = list.reduce((n, f) => n + statSync(f).size, 0);
  const gzip = list.reduce((n, f) => n + gzipSync(readFileSync(f), { level: 9 }).length, 0);
  return { name: `${name} (${list.length} files)`, bytes, gzip, ...budget };
}

/* The files index.html loads up front: <script src>, <link rel=modulepreload>
   and <link rel=stylesheet>, local ones only (an absolute "/assets/x" is under
   the folder). */
function entryFiles(dir) {
  const html = readFileSync(join(dir, "index.html"), "utf8");
  const found = { js: [], css: [] };
  for (const [tag] of html.matchAll(/<(?:script|link)\b[^>]*>/gi)) {
    const url = /\b(?:src|href)="([^"]+)"/i.exec(tag)?.[1];
    if (!url || /^[a-z]+:|^\/\//i.test(url)) continue;
    const kind = /^<script/i.test(tag) || /rel="modulepreload"/i.test(tag) ? "js" : /rel="stylesheet"/i.test(tag) ? "css" : null;
    if (kind) found[kind].push(join(dir, url.replace(/^\//, "")));
  }
  return found;
}

function measure() {
  if (kind === "bundle") {
    const all = files(target);
    const rows = Object.keys(budgets.bundle).map((ext) => {
      const mine = all.filter((f) => f.endsWith(`.${ext}`));
      if (mine.length === 0) throw new Error(`no .${ext} files under ${target}`);
      return sizes(`${ext.toUpperCase()} bundle`, mine, budgets.bundle[ext]);
    });
    const entry = entryFiles(target);
    for (const ext of Object.keys(budgets.entry)) {
      if (entry[ext].length === 0) throw new Error(`index.html under ${target} loads no .${ext} file`);
      rows.push(sizes(`Entry ${ext.toUpperCase()}`, entry[ext], budgets.entry[ext]));
    }
    return rows;
  }
  if (kind === "installer" || kind === "apk") {
    return [{ name: kind === "apk" ? "APK" : "Windows installer", bytes: statSync(target).size, ...budgets[kind] }];
  }
  throw new Error("usage: check_size.mjs bundle|installer|apk <path>");
}

const kb = (n) => `${(n / 1024).toFixed(1)} KiB`;
const pct = (n, of) => `${n >= of ? "+" : ""}${(((n - of) / of) * 100).toFixed(1)}%`;

let rows;
try {
  rows = measure();
} catch (e) {
  console.error(`::error::${e.message}`);
  process.exit(2);
}

const lines = ["| Output | Size | vs baseline | Budget | Headroom |", "| --- | --- | --- | --- | --- |"];
let over = false;
for (const r of rows) {
  const ok = r.bytes <= r.budget;
  over ||= !ok;
  const size = `${kb(r.bytes)}${r.gzip ? ` (gzip ${kb(r.gzip)})` : ""}`;
  lines.push(`| ${ok ? "" : "❌ "}${r.name} | ${size} | ${pct(r.bytes, r.baseline)} | ${kb(r.budget)} | ${kb(r.budget - r.bytes)} |`);
  if (!ok) {
    console.log(
      `::error::${r.name} is ${r.bytes} bytes, over its budget of ${r.budget} (scripts/perf/budgets.json, docs/performance.md)`
    );
  }
}
const table = lines.join("\n");
console.log(table);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${table}\n\n`);
process.exit(over ? 1 : 0);
