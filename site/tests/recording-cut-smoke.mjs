// Run against npm run serve. Use an isolated, room-free page and real Chrome OPFS.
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
    const {saveLocalRecording} = await import(moduleUrl);
    const file = document.querySelector("input").files[0];
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle("Recordings", {create: true});
    const handle = await root.getFileHandle(file.name, {create: true});
    const writer = await handle.createWritable();
    await writer.write(file);
    await writer.close();
    const time = {id: "test-job", completedAt: 1800000000000};
    const stages = new Set();
    let deliveries = 0;
    const deliver = () => { deliveries++; };
    const options = {MB, root, file: await handle.getFile(), handle, time,
      onProgress: event => stages.add(event.stage), onSaved: deliver, share: deliver};
    const first = await saveLocalRecording(options);
    if (first.status !== "done") throw Error(JSON.stringify(first.failures));
    const {directoryHandle, manifest} = first;
    const clip = await (await directoryHandle.getFileHandle(manifest.clips[0].name)).getFile();
    const probe = new MB.Input({source: new MB.BlobSource(clip), formats: MB.ALL_FORMATS});
    const media = {bytes: clip.size, durationMs: Math.round(await probe.computeDuration() * 1000),
      video: (await probe.getPrimaryVideoTrack()).codec, audio: (await probe.getPrimaryAudioTrack()).codec};
    probe.dispose();
    const second = await saveLocalRecording({MB, root, file, time: {...time, id: "next"}});
    const saved = JSON.parse(await (await (await directoryHandle.getFileHandle("manifest.json")).getFile()).text());
    // Create a real directory at the manifest destination after allocating the next output folder.
    const output = await root.getDirectoryHandle("ApexLocalCut");
    const conflictRoot = {name: root.name, getDirectoryHandle: async () => ({
      getFileHandle: (...args) => output.getFileHandle(...args),
      async getDirectoryHandle(...args) {
        const day = await output.getDirectoryHandle(...args);
        return {async getDirectoryHandle(name, options) {
          const dir = await day.getDirectoryHandle(name, options);
          if (options?.create) await dir.getDirectoryHandle("manifest.json", {create: true});
          return dir;
        }};
      },
    })};
    const conflict = await saveLocalRecording({...options, root: conflictRoot});
    const retained = await (await conflict.directoryHandle.getFileHandle(manifest.clips[0].name)).getFile();
    const cancel = new AbortController();
    const aborted = await saveLocalRecording({...options, signal: cancel.signal,
      onProgress: () => cancel.abort()}).then(() => false, error => error.name === "AbortError");
    return {manifest, saved, media, stages: [...stages], deliveries, aborted,
      conflict: [conflict.status, conflict.failures[0]?.stage, conflict.failures[0]?.saved, retained.size],
      path: await root.resolve(directoryHandle), repeat: [second.status, second.directoryHandle?.name]};
  }, new URL("recording-cut.mjs", url).href);
  assert.deepEqual(unexpected, []);
  assert.ok([...assets].some(path => path.endsWith("/inference-worker.js")));
  assert.ok(![...assets].some(path => /local-helper|room\.js|upload|watcher/.test(path)));
  assert.equal(result.deliveries, 0);
  assert.equal(result.aborted, true);
  assert.deepEqual(result.stages, ["analyzing", "cutting"]);
  assert.deepEqual(result.repeat, ["done", "B__v02"]);
  assert.equal(result.path[0], "ApexLocalCut");
  assert.equal(result.path[2], "B");
  const {manifest, media} = result;
  assert.deepEqual(result.conflict, ["failed", "manifest", true, media.bytes]);
  assert.deepEqual(result.saved, manifest);
  assert.equal(manifest.strategy, "room-cut-v3");
  assert.equal(manifest.source, "B.mp4");
  assert.equal(manifest.time.id, "test-job");
  assert.equal(manifest.time.start, 1800000000000 - manifest.durationMs);
  assert.equal(manifest.clips.length, 1);
  const [entry] = manifest.clips;
  assert.deepEqual([entry.saved, entry.verificationError, entry.exportMode], [true, null, "copy"]);
  assert.deepEqual([entry.requestedStartMs, entry.requestedEndMs], [11840, 33840]);
  assert.ok(entry.startMs < entry.requestedStartMs && entry.endMs >= entry.requestedEndMs);
  assert.deepEqual(media, {bytes: entry.bytes, durationMs: entry.measuredDurationMs, video: "avc", audio: "aac"});
  console.log(JSON.stringify({browser: browser.version(), ...result, saved: undefined, unexpected}, null, 2));
} finally {
  await browser.close();
}
