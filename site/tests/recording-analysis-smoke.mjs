// Exercise the analysis-only entry point on the same B.mp4 as recording-cut-smoke.mjs.
import assert from "node:assert/strict";
import {fileURLToPath} from "node:url";
import {chromium} from "playwright-core";

const url = new URL(process.argv[2]);
assert.equal(url.hostname, "127.0.0.1");
const source = fileURLToPath(new URL("../../tests/fixtures/recordings-v1/B.mp4", import.meta.url));
const browser = await chromium.launch({channel: process.env.REVIEW_BROWSER_CHANNEL || "chrome", timeout: 90000});
try {
  const page = await browser.newPage({serviceWorkers: "block"});
  const unexpected = [], assets = new Set();
  page.on("websocket", socket => unexpected.push(socket.url()));
  page.on("pageerror", error => unexpected.push(error.message));
  await page.context().route("**/*", route => {
    const request = route.request();
    const {origin, pathname} = new URL(request.url());
    if (origin === url.origin && request.method() === "GET") {
      if (pathname === "/local-recording-test") {
        return route.fulfill({contentType: "text/html", body: '<!doctype html><input type="file">'});
      }
      if (/^\/(?:cut\/)?[\w-]+\.m?js$|^\/assets\/(vendor|efficientsed)\//.test(pathname)) {
        assets.add(pathname);
        return route.continue();
      }
    }
    unexpected.push(request.method() + " " + request.url());
    return route.abort();
  });
  await page.goto(url.origin + "/local-recording-test");
  await page.setInputFiles("input", source);
  const result = await page.evaluate(async moduleUrl => {
    const MB = await import("/assets/vendor/mediabunny.mjs");
    const {analyzeRecording} = await import(moduleUrl);
    const file = document.querySelector("input").files[0];
    const root = await navigator.storage.getDirectory();
    const before = await Array.fromAsync(root.keys());
    const stages = new Set();
    const summary = await analyzeRecording({MB, file, onProgress: event => stages.add(event.stage)});
    const after = await Array.fromAsync(root.keys());
    const {waveform, gunshot, ...facts} = summary;
    return {
      source: {name: file.name, size: file.size, lastModified: file.lastModified},
      facts, before, after, stages: [...stages],
      summaryBytes: new TextEncoder().encode(JSON.stringify(summary)).length,
      peaks: waveform.length, scores: gunshot.length,
      peakMax: Math.max(...waveform), gunMax: Math.max(...gunshot),
    };
  }, new URL("recording-analysis.mjs", url).href);
  assert.deepEqual(unexpected, []);
  assert.deepEqual(result.before, []);
  assert.deepEqual(result.after, []);
  assert.deepEqual(result.stages, ["analyzing"]);
  assert.ok([...assets].some(path => path.endsWith("/inference-worker.js")));
  assert.ok(![...assets].some(path => /browser-export|auto-cut-files|local-helper|upload|watcher/.test(path)));
  assert.deepEqual(result.facts, {
    duration: 60, origin: 0, analysisAudioTrackIndex: 0, outputAudioTrackIndex: 0,
    tracks: [{codec: "aac"}], audioOffset: 0, audioDuration: 60,
    model: "efficientsed", threshold: 0.2, strategy: "room-cut-v3",
    rawCandidates: [{start: 11.84, end: 33.84}], roomCandidates: [{start: 11.84, end: 33.84}],
  });
  assert.ok(result.summaryBytes <= 46_000);
  assert.ok(result.peaks > 0 && result.peaks <= 2000);
  assert.equal(result.scores, result.peaks);
  assert.ok(result.peakMax > 0 && result.peakMax <= 1);
  assert.ok(result.gunMax > result.facts.threshold && result.gunMax <= 1);
  console.log(JSON.stringify({browser: browser.version(), ...result, unexpected}, null, 2));
} finally {
  await browser.close();
}
