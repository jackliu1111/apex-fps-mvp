import {test} from "node:test";
import {registerHooks} from "node:module";
import assert from "node:assert/strict";
import {clipName, clipProblem, cutMetadata, recordings, openOutput, saveManifest, stem} from "../../site/auto-cut-files.mjs";
import {createLocalHelperClient} from "../../site/local-helper-client.mjs";

test("both room cutters resolve their shared modules on the /cut/ mount", async t => {
  const hooks = registerHooks({resolve(specifier, context, resolve) {
    if (specifier.startsWith("/cut/")) return resolve("../../site/" + specifier.slice(5), context);
    if (specifier.startsWith("/assets/")) return resolve("../../site" + specifier, context);
    return resolve(specifier, context);
  }});
  t.after(() => hooks.deregister());
  const {startEngine} = await import("../web/auto-cut-engine.mjs");
  const {analyzeRecording, trimSelection} = await import("../web/manual-cut-engine.mjs");
  const signal = AbortSignal.abort();
  await assert.rejects(startEngine({signal}), {name: "AbortError"});
  await assert.rejects(analyzeRecording(null, signal), {name: "AbortError"});
  assert.equal(typeof trimSelection, "function");
});

test("traceable names use original position, room clock uses exact relative milliseconds", () => {
  const clip = {start:495.123,end:587.9};
  assert.equal(clipName("排位_第一局.mkv",1,clip), "排位_第一局__F02__00-08-15_00-09-47.mp4");
  const time = {id: "one", start: Date.parse("2026-12-20T20:15:32Z")};
  const {autoCut} = cutMetadata(time,clip);
  assert.equal(autoCut.taskId, "one");
  assert.equal(autoCut.startMs,495123);
  assert.equal(autoCut.endMs,587900);
});

test("nested source discovery excludes output, highlights, and known edits", async () => {
  const file = {kind:"file"};
  const dir = files => ({kind:"directory",entries: () => Object.entries(files)});
  const sub = dir({"match.mp4":file, "match_成盒1.mp4":file, "match_被扶起2.mp4":file,"match__F02__00-00-00_00-00-40.mp4":file});
  const root = dir({ApexLocalCut:sub,highlights:sub,month:sub,".hidden":sub});
  const found = [];
  for await (const [path] of recordings(root,new AbortController().signal)) found.push(path);
  assert.deepEqual(found,["month/match.mp4"]);
});

test("foreign output folder is not adopted or overwritten",async () => {
  const foreign = {async getFileHandle(name,opts) {
    assert.equal(opts,undefined);
    throw new DOMException("missing","NotFoundError");
  }};
  await assert.rejects(openOutput({name:"Apex",getDirectoryHandle:async () => foreign}),/未写入/);
});

test("same path is processed once per stable file, including a later replacement", async () => {
  const {createDirectoryWatcher} = await import("../../site/directory-watcher.mjs");
  let file = {size:10,lastModified:10};
  const handle = {kind:"file",getFile:async () => file};
  const ready = [];
  const watcher = createDirectoryWatcher({trackReplacements:true,onReady:item => ready.push(item.file.size)});
  await watcher.start({entries: () => [["game.mp4",handle]]});
  try {
    for (const size of [10,11,12,12,12,12,12,30,30,30,30]) {
      file = {size,lastModified:size};
      await watcher.pollNow();
    }
    assert.deepEqual(ready,[12,30]);
  } finally { watcher.stop(); }
});

test("only saved clips covering the request within room limits can be shared", () => {
  const clip = {saved:true, artifact:{}, start:5, end:10, actualStart:4, actualEnd:10,
    measuredDuration:6, bytes:2_000_000_000};
  assert.equal(clipProblem(clip), null);
  assert.match(clipProblem({...clip, bytes:clip.bytes + 1}), /2 GB/);
  assert.match(clipProblem({...clip, actualStart:5.01, measuredDuration:4.99}), /覆盖/);
  assert.match(clipProblem({...clip, measuredDuration:80}), /时长/);
  assert.equal(clipProblem({...clip, verificationError:"解码失败"}), "解码失败");
  assert.ok(clipProblem({...clip, saved:false}));
});

test("preflight catches a locked browser output without replacing its marker", async () => {
  let attempts = 0, aborted = 0, closed = 0;
  const dir = {async getFileHandle(name) {
    assert.equal(name, ".apex-local-cut-v1");
    return {async createWritable() {
      return {
        async write() { attempts++; throw new DOMException("locked", "NoModificationAllowedError"); },
        async abort() { aborted++; },
        async close() { closed++; },
      };
    }};
  }};
  const root = {name: "Evo", getDirectoryHandle: async () => dir};
  await assert.rejects(openOutput(root, {delays: [1]}), /无法写入/);
  assert.deepEqual({attempts, aborted, closed}, {attempts: 2, aborted: 2, closed: 0});
});

test("helper preflight writes and discards a staged file, not its virtual ownership marker", async () => {
  const writes = [];
  const client = createLocalHelperClient({storage: null, fetchImpl: async (url, {method, body}) => {
    const path = new URL(url).pathname;
    if (path === "/local-api/health") return Response.json({ok: true, authenticated: true});
    if (path === "/local-api/room-auto-cut/open") return Response.json({ok: true});
    writes.push([method, path]);
    if (method === "POST") {
      const {scope, relPath} = JSON.parse(body);
      assert.equal(scope, "room-auto-cut");
      assert.match(relPath, /^ApexLocalCut\/[^./][^/]*$/);
      return Response.json({id: "probe"});
    }
    return Response.json({ok: true});
  }});
  await client.connect();
  await openOutput(client.createRoomAutoCutDirectoryHandle());
  assert.deepEqual(writes, [
    ["POST", "/local-api/writes"], ["PUT", "/local-api/writes/probe"], ["DELETE", "/local-api/writes/probe"],
  ]);
});

test("manifest retries browser write locks and helper commit locks with a fresh stream", async () => {
  const data = {source: "match.mkv", clips: [{name: "saved.mp4", saved: true}]};
  let opened = 0, aborted = 0, saved;
  const dir = {async getFileHandle(name, {create}) {
    assert.equal(name, "manifest.json");
    assert.equal(create, true);
    return {async createWritable() {
      opened++;
      let draft;
      return {
        async write(text) {
          if (opened === 1) throw new DOMException("locked", "NoModificationAllowedError");
          draft = text;
        },
        async close() {
          if (opened === 2) throw Object.assign(new Error("locked"), {code: "file_locked"});
          saved = JSON.parse(draft);
        },
        async abort() { aborted++; },
      };
    }};
  }};
  await saveManifest(dir, data, {delays: [1, 1]});
  assert.deepEqual({opened, aborted, saved}, {opened: 3, aborted: 2, saved: data});
});

test("permission denial is terminal and never retries or deletes saved clips", async () => {
  const denied = new DOMException("denied", "NotAllowedError");
  let attempts = 0;
  const dir = {async getFileHandle(name) {
    assert.equal(name, "manifest.json");
    attempts++;
    throw denied;
  }};
  await assert.rejects(saveManifest(dir, {}, {delays: [1, 1]}), error => error === denied);
  assert.equal(attempts, 1);
});

test("cancelling while writing a manifest aborts its stream before commit", async () => {
  const controller = new AbortController();
  let closed = 0, aborted = 0;
  const dir = {async getFileHandle() {
    return {async createWritable() {
      return {
        async write() { controller.abort(); },
        async close() { closed++; },
        async abort() { aborted++; },
      };
    }};
  }};
  await assert.rejects(saveManifest(dir, {}, {signal: controller.signal}), {name: "AbortError"});
  assert.deepEqual({closed, aborted}, {closed: 0, aborted: 1});
});

test("stopping a watch interrupts the manifest retry delay", {timeout: 1000}, async () => {
  const controller = new AbortController();
  let attempts = 0;
  const dir = {async getFileHandle() {
    attempts++;
    setImmediate(() => controller.abort());
    throw new DOMException("locked", "NoModificationAllowedError");
  }};
  await assert.rejects(saveManifest(dir, {}, {signal: controller.signal, delays: [3000]}), {name: "AbortError"});
  assert.equal(attempts, 1);
});

test("Windows output stems avoid device names and keep Unicode intact within the path budget", () => {
  for (const name of ["CON", "NUL", "com1", "LPT9", "aux.demo"]) {
    assert.equal(stem(name + ".mp4"), "_" + name);
  }
  assert.equal(stem("a".repeat(78) + "🎮.mp4"), "a".repeat(78));
  assert.ok(Buffer.byteLength(stem("排位录像".repeat(12) + ".mkv")) <= 80);
  assert.equal(stem("bad:name. .mp4"), "bad_name");
});

test("stopping during folder creation leaves a recognized output for the next watch", async () => {
  const controller = new AbortController();
  let marked = false, probed = false;
  const root = {name: "Evo", async getDirectoryHandle(name, options) {
    if (!options?.create) throw new DOMException("missing", "NotFoundError");
    controller.abort();
    return {async getFileHandle(name, options) {
      marked = options?.create && name === ".apex-local-cut-v1";
      return {async createWritable() { probed = true; }};
    }};
  }};
  await assert.rejects(openOutput(root, {signal: controller.signal}), {name: "AbortError"});
  assert.ok(marked);
  assert.equal(probed, false);
});

test("a persistent helper lock gets one extra attempt after native replacement retries", async () => {
  const lock = Object.assign(new Error("busy"), {code: "file_locked"});
  let attempts = 0;
  const dir = {__isLocalHelper: true, async getFileHandle() {
    return {async createWritable() {
      return {
        async write() {},
        async close() { attempts++; throw lock; },
        async abort() {},
      };
    }};
  }};
  await assert.rejects(saveManifest(dir, {}), error => error === lock);
  assert.equal(attempts, 2);
});
