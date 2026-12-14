// node --test "scripts/site/*.test.mjs"
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { formatSize, releaseData } from "./build_release_data.mjs";

const SCRIPT = fileURLToPath(new URL("./build_release_data.mjs", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "spitifo-site-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const asset = (name, size = 1000, tag = "v1.2.3") => ({
  name, size, state: "uploaded",
  browser_download_url: `https://github.com/asormar/spitifo/releases/download/${tag}/${name}`,
});
const release = (changes = {}) => ({
  tag_name: "v1.2.3", draft: false, prerelease: false,
  assets: [asset("SHA256SUMS.txt", 192), asset("spitifo-1.2.3-android.apk", 30425868), asset("spitifo-1.2.3-windows-setup.exe", 20823642)],
  ...changes,
});
const run = (input, ...args) => spawnSync(process.execPath, [SCRIPT, ...args], { input, encoding: "utf8" });
const read = (file) => {
  const context = { window: {} };
  vm.runInNewContext(readFileSync(file, "utf8"), context);
  return JSON.parse(JSON.stringify(context.window.SPITIFO_RELEASE));
};

test("takes version, names, sizes and URLs from the release", () => {
  const base = "https://github.com/asormar/spitifo/releases/download/v1.2.3";
  assert.deepEqual(releaseData(release()), {
    version: "1.2.3",
    windows: { file: "spitifo-1.2.3-windows-setup.exe", size: "20,8 MB", url: `${base}/spitifo-1.2.3-windows-setup.exe` },
    android: { file: "spitifo-1.2.3-android.apk", size: "30,4 MB", url: `${base}/spitifo-1.2.3-android.apk` },
    sums: `${base}/SHA256SUMS.txt`,
  });
  assert.equal(formatSize(9_960_000), "10,0 MB");
});

const assets = release().assets;
const bad = {
  "no .exe": { assets: assets.slice(0, 2) },
  "no .apk": { assets: [assets[0], assets[2]] },
  "no SHA256SUMS.txt": { assets: assets.slice(1) },
  "two .exe": { assets: [...assets, asset("other.exe")] },
  "two .apk": { assets: [...assets, asset("other.apk")] },
  "no assets": { assets: undefined },
  "tag without v": { tag_name: "1.2.3" },
  "tag with suffix": { tag_name: "v1.2.3-beta" },
  "no tag": { tag_name: undefined },
  draft: { draft: true },
  prerelease: { prerelease: true },
  "empty file": { assets: [assets[0], assets[1], asset("app.exe", 0)] },
  "URL of another tag": { assets: [assets[0], assets[1], asset("app.exe", 10, "v1.0.0")] },
  "upload not finished": { assets: [assets[0], assets[1], { ...assets[2], state: "starter" }] },
};
for (const [name, changes] of Object.entries(bad)) {
  test(`rejects: ${name}`, () => assert.throws(() => releaseData(release(changes))));
}

test("writes the file from stdin and from a path", () => {
  const out = join(dir, "ok.js");
  const input = join(dir, "release.json");
  assert.equal(run(JSON.stringify(release()), "--out", out).status, 0);
  assert.equal(read(out).version, "1.2.3");
  writeFileSync(input, JSON.stringify(release()));
  rmSync(out);
  assert.equal(run("", input, "--out", out).status, 0);
  assert.equal(read(out).android.size, "30,4 MB");
});

test("a bad release fails and writes nothing", () => {
  const fresh = join(dir, "fresh.js");
  const kept = join(dir, "kept.js");
  writeFileSync(kept, "old");
  for (const input of [JSON.stringify(release(bad["no .exe"])), "not json", ""]) {
    for (const out of [fresh, kept]) {
      const result = run(input, "--out", out);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /^build_release_data: /);
    }
  }
  assert.equal(existsSync(fresh), false);
  assert.equal(readFileSync(kept, "utf8"), "old");
  assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith(".tmp")), []);
});

test("the published file has the shape the page reads", () => {
  const data = read(fileURLToPath(new URL("../../site/release.js", import.meta.url)));
  assert.match(data.version, /^\d+\.\d+\.\d+$/);
  for (const app of [data.windows, data.android]) assert.ok(app.file && app.size && app.url.includes(`/v${data.version}/`));
  assert.match(data.sums, /SHA256SUMS\.txt$/);
});
