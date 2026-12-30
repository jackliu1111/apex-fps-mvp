import {test} from "node:test";
import assert from "node:assert/strict";
import {createTrafficMeter, downloadRoute, downloadFocus} from "../web/transfer-network.mjs";
import {formatBytes, memberTransfer, recipientProgress} from "../web/clip-status.mjs";
import {createDownloadPipeline} from "../web/transfer.mjs";
import {loadRateControl, rateControlBadge, saveRateControl} from "../web/rate-control.mjs";

test("pausing one direction preserves both custom limits when the room reopens", () => {
  const data = new Map([["review-room.rate-control", JSON.stringify({
    pauseUpload: true, pauseAutoDownload: false, uploadRateMBps: 0.75, downloadRateMBps: 3.25,
  })]]);
  const storage = {getItem: key => data.get(key), setItem: (key, value) => data.set(key, value)};
  const saved = loadRateControl(storage);
  assert.equal(rateControlBadge(saved), "↓3.25MB/s · 暂停上传");
  saveRateControl({...saved, pauseUpload: false, pauseAutoDownload: true}, storage);
  const reopened = loadRateControl(storage);
  assert.deepEqual(reopened, {
    pauseUpload: false, pauseAutoDownload: true, uploadRateMBps: 0.75, downloadRateMBps: 3.25,
  });
  assert.equal(rateControlBadge(reopened), "暂停自动下载 · ↑0.75MB/s");
});

test("helper throughput counts once for the room and relay, never for individual peers", () => {
  let now = 0;
  const meter = createTrafficMeter(() => now);
  meter.record({direction: "upload", bytes: 1400, memberId: "direct"});
  meter.record({direction: "upload", bytes: 1200});
  meter.record({direction: "download", bytes: 1000});
  now = 2000;
  assert.deepEqual(meter.read(undefined, 260000), {upload: 261300, download: 500});
  assert.deepEqual(meter.read("", 260000), {upload: 260600, download: 500});
  assert.deepEqual(meter.read("direct", 260000), {upload: 700, download: 0});
  assert.deepEqual(meter.read(undefined, 0), {upload: 1300, download: 500});
  now = 4000;
  assert.deepEqual(meter.read(undefined, 0), {upload: 0, download: 0});
});

test("actual payload rates count each relay upload once and expire on idle", () => {
  let now = 0;
  const meter = createTrafficMeter(() => now);
  now = 2000;
  meter.record({memberId: "direct", direction: "download", bytes: 12000});
  meter.record({memberId: "direct", direction: "upload", bytes: 900});
  meter.record({direction: "upload", bytes: 2100});
  now = 3000;
  assert.deepEqual(meter.read(), {upload: 1000, download: 4000});
  assert.deepEqual(meter.read("direct"), {upload: 300, download: 4000});
  assert.deepEqual(meter.read(""), {upload: 700, download: 0});
  now = 5000;
  assert.deepEqual(meter.read(), {upload: 0, download: 0});
});

test("two 4 MiB relay chunks in a three-second window display 2.8 MB/s even for a short burst", () => {
  let now = 0;
  const meter = createTrafficMeter(() => now);
  now = 4000;
  meter.record({direction: "download", bytes: 4 * 1024 * 1024});
  now += 200;
  meter.record({direction: "download", bytes: 4 * 1024 * 1024});
  assert.equal(formatBytes(meter.read("").download), "2.8 MB");
  now += 3000;
  assert.equal(meter.read("").download, 0);
});

test("registration waits for a source, legacy clips stay on the relay and direct transfers work without a cloud lease", () => {
  const clip = {id: "A", uploader: "host", preferDirect: true, ready: [false]};
  const route = patch => downloadRoute({...clip, ...patch}, "guest", id => id === "host" ? "direct" : "relay");
  assert.equal(route({}), "connecting");
  assert.equal(route({hasSource: true}), "direct");
  assert.equal(route({hasSource: true, preferDirect: false}), "relay");
  assert.equal(route({ready: [true]}), "relay");
  const plans = [{id: "A", route: "direct"}, {id: "B", route: "relay"}];
  const state = {activeClip: "A"};
  const progress = new Map();
  assert.equal(downloadFocus(state, plans, progress), "A");
  state.downloadFocus = "B";
  assert.equal(downloadFocus(state, plans, progress), "A");
  progress.set("A", {progress: 1});
  assert.equal(downloadFocus(state, plans, progress), "B");
});

test("readiness uses recipient progress even if no bytes have been uploaded to the relay", () => {
  const clip = {uploader: "host", preferDirect: true, hasSource: true, size: 80,
    progress: {host: 1, a: 0.5, b: 1}};
  const peers = ["host", "a", "b"].map(id => ({id}));
  assert.equal(recipientProgress(clip, peers), 0.75);
  assert.equal(recipientProgress(clip, peers.slice(0, 1)), null);
  const options = {available: 0, connected: true, route: "direct"};
  assert.deepEqual(memberTransfer(clip, peers[1], options), {status: "P2P 直连", bytes: 40, measuring: true});
  assert.equal(memberTransfer(clip, peers[2], options).ready, true);
  assert.equal(memberTransfer(clip, peers[1], {...options, route: "relay"}).status, "服务器中转");
});

test("a route change cancels unfinished reads and only asks for holes after opening the durable bitmap", {timeout: 3000}, async t => {
  const first = Promise.withResolvers(), opened = Promise.withResolvers(), done = Promise.withResolvers();
  const needs = [], gets = [], abandoned = [], errors = [];
  const pipeline = createDownloadPipeline({
    store: {async open() {
      return {ready: [false, true, false], async write() {}, async file() {}, async close() {}};
    }},
    async fetchChunk(clip, index, signal) {
      if (clip.route === "direct" && index === 2) {
        return new Promise((_, reject) => signal.addEventListener("abort", () => {
          abandoned.push(index);
          reject(signal.reason);
        }));
      }
      gets.push([clip.route, index]);
    },
    onProgress(_, fraction) {
      if (fraction === 0.4) opened.resolve();
      if (fraction === 0.8) first.resolve();
      if (fraction === 1) done.resolve();
    },
    onRelayNeed: (_, indices) => needs.push(indices),
    onError: (_, error) => errors.push(error),
    onFile() {},
  });
  t.after(() => pipeline.close());
  const update = (route, tail = false) => pipeline.update([
    {id: "c", size: 5, chunkSize: 2, ready: [false, false, tail], preferDirect: true, route},
  ], new Set(), {focus: "c", active: "c"});
  update("connecting");
  await opened.promise;
  assert.deepEqual(gets, []);
  update("direct");
  await first.promise;
  assert.deepEqual(needs, []);
  update("relay");
  update("relay");
  assert.deepEqual(needs, [[2]]);
  pipeline.pause();
  pipeline.resume();
  update("relay", true);
  await done.promise;
  assert.deepEqual(needs, [[2], [], [2], []]);
  assert.deepEqual(abandoned, [2]);
  assert.deepEqual(gets, [["direct", 0], ["relay", 2]]);
  assert.deepEqual(errors, []);
});

test("reselecting a quota-blocked clip requests the relay again without waiting for its lease", {timeout: 3000}, async t => {
  const requested = Promise.withResolvers(), blocked = Promise.withResolvers(), complete = Promise.withResolvers();
  const needs = [], deferred = [];
  let full = true;
  const pipeline = createDownloadPipeline({
    store: {async open() {
      return {
        ready: [false],
        prepare() { if (full) throw new DOMException("No space", "QuotaExceededError"); },
        async write() {}, async file() {}, async close() {},
      };
    }},
    async fetchChunk() {},
    onProgress(_, fraction, paused) {
      deferred.push(Boolean(paused));
      if (fraction === 1) complete.resolve();
    },
    onRelayNeed(_, indices) {
      needs.push(indices);
      if (indices.length) requested.resolve();
      else blocked.resolve();
    },
    onError(_, error) { assert.match(error.message, /空间不足/); },
    onFile() {},
  });
  t.after(() => pipeline.close());
  const clip = {id: "c", size: 1, chunkSize: 1, ready: [true], preferDirect: true, route: "relay"};
  const update = (active, focus) => pipeline.update([clip], new Set(), {active, focus});
  update("c", "");
  await requested.promise;
  update("c", "c");
  await blocked.promise;
  update("c", "");
  assert.deepEqual(needs, [[0], []]);
  full = false;
  update("other", "");
  update("c", "");
  assert.deepEqual(needs, [[0], [], [0]]);
  assert.deepEqual(deferred, [false, true, false]);
  update("c", "c");
  await complete.promise;
});

test("copied diagnostics exclude identifiers, free text, raw candidates, credentials and file paths", async () => {
  const {diagnosis} = await import("../web/transfer-network.mjs");
  const secret = "SDP 192.0.2.7 /Users/private token=foo ice-pwd:bar";
  const text = diagnosis([{mode:"relay",memberId:secret,reason:secret,path:secret,rtt:secret,
    description:secret,session:secret,candidate:secret,generation:1,received:524288}]);
  assert.doesNotMatch(text,/SDP|192\.0|private|token|ice-pwd/);
  assert.match(text,/524288 B/);
});

test("preloading respects the room plan and keeps an eligible background transfer through edits", () => {
  const clips = ["earlier", "next", "last"].map(id => ({id, route: "direct"}));
  const state = {activeClip: "playing", preloadOrder: ["playing", "next", "last", "earlier"]};
  const progress = new Map();
  assert.equal(downloadFocus(state, clips, progress), "next");
  assert.equal(downloadFocus(state, clips, progress, "earlier"), "earlier");
  progress.set("earlier", {progress: 1});
  assert.equal(downloadFocus(state, clips, progress, "earlier"), "next");
  progress.set("next", {progress: 0, deferred: true});
  assert.equal(downloadFocus(state, clips, progress, "next"), "last");
  state.activeClip = "next";
  assert.equal(downloadFocus(state, clips, progress, "last"), "next");
});

test("only granted and unblocked relay work can displace a direct preload", () => {
  const clips = [{id: "a", route: "direct"}, {id: "b", route: "relay"}, {id: "c", route: "relay"}];
  const state = {activeClip: "other", preloadOrder: ["other", "b", "c", "a"]};
  const progress = new Map();
  assert.equal(downloadFocus(state, clips, progress, "b"), "a");
  state.downloadFocus = "b";
  assert.equal(downloadFocus(state, clips, progress), "b");
  assert.equal(downloadFocus(state, clips, progress, "a"), "a");
  state.activeClip = "b";
  assert.equal(downloadFocus(state, clips, progress, "a"), "b");
  state.activeClip = "other";
  progress.set("b", {progress: 0.1, deferred: true});
  assert.equal(downloadFocus(state, clips, progress), "a");
});

test("background direct reads finish across reorder, but queued work obeys the new plan", {timeout: 3000}, async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers(), changed = Promise.withResolvers();
  const calls = [], aborted = [], progress = [];
  const pipeline = createDownloadPipeline({
    store: {async open() {
      return {ready: [], async write() {}, async close() {}, async file() {}};
    }},
    async fetchChunk({id}, index, signal) {
      calls.push(id + index);
      signal.addEventListener("abort", () => aborted.push(id + index));
      if (id === "a") {
        if (index === 3) started.resolve();
        await release.promise;
      }
    },
    onProgress(id, fraction) {
      if (id === "a" && fraction) progress.push(fraction);
      if (id === "b" && fraction === 1) changed.resolve();
    },
    onFile() {}, onError(_, error) {assert.fail(error);},
  });
  t.after(() => { release.resolve(); return pipeline.close(); });
  const clips = ["a", "b"].map(id => ({id, ready: Array(5).fill(false), size: 5, chunkSize: 1, route: "direct", preferDirect: true}));
  const plan = focus => pipeline.update(clips, new Set(), {active: "playing", focus});
  plan("a");
  await started.promise;
  plan("b");
  plan("b");
  assert.deepEqual(aborted, []);
  release.resolve();
  await changed.promise;
  assert.deepEqual(calls, ["a0","a1","a2","a3","b0","b1","b2","b3","b4"]);
  assert.equal(progress.at(-1), 0.8);
});

test("an empty relay grant leaves the receiver free for a direct preload", () => {
  const state = {activeClip: "relay", downloadFocus: "relay", preloadOrder: ["relay", "peer"]};
  const plans = [{id: "relay", route: "relay", ready: [false]}, {id: "peer", route: "direct", ready: [false]}];
  assert.equal(downloadFocus(state, plans, new Map(), "relay"), "peer");
  plans[0].ready[0] = true;
  assert.equal(downloadFocus(state, plans, new Map(), "peer"), "relay");
});

test("quota recovery never waits on another direct write that needs the same recovery", {timeout: 3000}, async t => {
  const first = Promise.withResolvers(), release = Promise.withResolvers(), blocked = Promise.withResolvers();
  const errors = [];
  const pipeline = createDownloadPipeline({
    store: {
      async open() {
        return {
          ready: [false], allocated: true,
          async write() { await release.promise; throw new DOMException("Out of space", "QuotaExceededError"); },
          async close() {},
        };
      },
      async remove() { assert.fail("evicted an active write"); },
    },
    async fetchChunk({id}) { if (id === "a") first.resolve(); else release.resolve(); },
    onProgress() {}, onFile() { assert.fail("unexpected completion"); },
    onError(id, err) {
      errors.push([id, err.message]);
      if (errors.length === 2) blocked.resolve();
    },
  });
  t.after(() => { release.resolve(); return pipeline.close(); });
  const clips = ["a", "b"].map(id => ({id, size: 1, chunkSize: 1, ready: [false], route: "direct", preferDirect: true}));
  pipeline.update(clips, new Set(), {active: "playing", focus: "a"});
  await first.promise;
  pipeline.update(clips, new Set(), {active: "playing", focus: "b"});
  await blocked.promise;
  assert.deepEqual(errors.map(([id]) => id).sort(), ["a", "b"]);
  for (const [, message] of errors) assert.match(message, /空间不足/);
});

test("draining the old relay window finishes four reads without starting the fifth", {timeout: 3000}, async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers(), drained = Promise.withResolvers();
  const calls = [], aborted = [];
  const pipeline = createDownloadPipeline({
    store: {async open() {
      return {ready: [], async write() {}, async close() {}, async file() {}};
    }},
    async fetchChunk({id}, index, signal) {
      calls.push(id + index);
      signal.addEventListener("abort", () => aborted.push(index));
      if (index === 3) started.resolve();
      await release.promise;
    },
    onProgress(id, fraction) { if (fraction === 0.8) drained.resolve(); },
    onFile() {}, onError(_, error) {assert.fail(error);},
  });
  t.after(() => { release.resolve(); return pipeline.close(); });
  const clips = [{id: "old", ready: Array(5).fill(true), size: 5, chunkSize: 1, route: "relay"}];
  const plan = drain => pipeline.update(clips, new Set(), {active: "playing", focus: "old", drain});
  plan(false);
  await started.promise;
  plan(true);
  release.resolve();
  await drained.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["old0","old1","old2","old3"]);
  assert.deepEqual(aborted, []);
});
