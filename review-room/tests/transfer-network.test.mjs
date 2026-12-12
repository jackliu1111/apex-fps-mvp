import {test} from "node:test";
import assert from "node:assert/strict";
import {createTrafficMeter, downloadRoute, downloadFocus} from "../web/transfer-network.mjs";
import {memberTransfer, recipientProgress} from "../web/clip-status.mjs";
import {createDownloadPipeline} from "../web/transfer.mjs";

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
  assert.equal(memberTransfer(clip, peers[1], {...options, route: "relay"}).status, "腾讯云中转");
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
