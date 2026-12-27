import assert from "node:assert/strict";
import {test} from "node:test";
import {createDownloadPipeline} from "../web/transfer.mjs";

const chunks = new Map();

test("a rejected pre-existing copy can be fetched again without clearing good clips", {timeout: 3000}, async () => {
  const removed = [], fetched = [];
  const clips = ["damaged", "valid"].map(id => ({id, size: 1, chunkSize: 1, ready: [true]}));
  const received = [];
  let done;
  const finished = new Promise(resolve => { done = resolve; });
  const refresh = () => pipeline.update(clips, new Set(), {focus: "damaged", active: "damaged"});
  const pipeline = createDownloadPipeline({
    store: {
      async open({id}) {
        return {ready: [!removed.includes(id)], async file() {return new Blob();}, async close() {}, async write() {}};
      },
      async remove(id) { removed.push(id); },
    },
    async fetchChunk({id}) {
      fetched.push(id);
      return new Response(Uint8Array.of(10)).body;
    },
    onProgress() {},
    onError: (_, error) => assert.fail(error),
    onFile(id, _file, reused) {
      received.push([id, reused]);
      if (id === "damaged" && reused) {
        pipeline.discard(id);
        refresh();
      }
      if (received.length === 3) done();
    },
  });
  refresh();
  await finished;
  assert.deepEqual(removed, ["damaged"]);
  assert.deepEqual(fetched, ["damaged"]);
  assert.deepEqual(received.sort(), [["damaged", false], ["damaged", true], ["valid", true]]);
  await pipeline.close();
});
const store = {
  async open() {
    return {
      ready: [],
      async write(index, stream) {
        chunks.set(index, [...new Uint8Array(await new Response(stream).arrayBuffer())]);
      },
      async file() { return new Blob([...chunks.values()].map(bytes => Uint8Array.from(bytes))); },
      async close() {},
    };
  },
  async remove() {},
};

test("a peer streams available chunks into local storage while the original uploader skips download", async () => {
  const fetched = [];
  const updates = [];
  let knowFirst;
  const first = new Promise(resolve => { knowFirst = resolve; });
  let knowFile;
  const complete = new Promise(resolve => { knowFile = resolve; });
  const pipeline = createDownloadPipeline({
    store,
    fetchChunk: async (_clip, index) => {
      fetched.push(index);
      return new Response(index === 0 ? Uint8Array.of(10, 20) : Uint8Array.of(30)).body;
    },
    onProgress(id, progress) {
      updates.push([id, progress]);
      if (progress > 0 && progress < 1) knowFirst();
    },
    onFile: (id, file) => knowFile([id, file]),
    onError: (_id, error) => assert.fail(error),
  });
  const peer = {id: "peer", size: 3, chunkSize: 2, ready: [true, false]};
  const own = {id: "own", size: 2, chunkSize: 2, ready: [true]};
  pipeline.update([peer, own], new Set(["own"]), {focus: "peer", active: "peer"});
  await first;
  assert.deepEqual(fetched, [0]);
  assert.deepEqual(chunks.get(0), [10, 20]);
  pipeline.update([{...peer, ready: [true, true]}, own], new Set(["own"]), {focus: "peer", active: "peer"});
  const [id, file] = await complete;
  assert.equal(id, "peer");
  assert.deepEqual([...new Uint8Array(await file.arrayBuffer())], [10, 20, 30]);
  assert.deepEqual(updates.filter(([, percent]) => percent > 0), [["peer", 2 / 3], ["peer", 1]]);
  assert.deepEqual(fetched, [0, 1]);
  await pipeline.close();
});

test("changing the focus cancels old requests and a late member asks only for locally missing chunks", {timeout: 3000}, async () => {
  const starts = [];
  let startOld;
  const oldStarted = new Promise(resolve => { startOld = resolve; });
  let abortOld;
  const oldAborted = new Promise(resolve => { abortOld = resolve; });
  let finishNew;
  const newFinished = new Promise(resolve => { finishNew = resolve; });
  const pipeline = createDownloadPipeline({
    store: {
      async open(clip) {
        return {
          ready: clip.id === "new" ? [true, false, false] : [],
          async write() {},
          async file() { return new Blob(); },
          async close() {},
        };
      },
      async remove() {},
    },
    async fetchChunk(clip, index, signal) {
      starts.push([clip.id, index]);
      if (clip.id === "old") {
        await new Promise((_, reject) => {
          signal.addEventListener("abort", () => {
            abortOld();
            reject(signal.reason);
          }, {once: true});
          startOld();
        });
      }
      return new Response(Uint8Array.of(1)).body;
    },
    onProgress() {},
    onFile: id => { if (id === "new") finishNew(); },
    onError: (_id, error) => assert.fail(error),
  });
  const old = {id: "old", size: 1, chunkSize: 1, ready: [true]};
  const newer = {id: "new", size: 3, chunkSize: 1, ready: [true, true, true]};
  pipeline.update([old, newer], new Set(), {focus: "old", active: "old"});
  await oldStarted;
  assert.deepEqual(starts, [["old", 0]]);
  pipeline.update([old, newer], new Set(), {focus: "new", active: "new"});
  await oldAborted;
  await newFinished;
  assert.deepEqual(starts, [["old", 0], ["new", 1], ["new", 2]]);
  await pipeline.close();
});

test("quota pressure defers new downloads without revoking ready files before or after relay cleanup", {timeout: 3000}, async t => {
  const old = {id: "old", size: 1, chunkSize: 1, ready: [true]};
  const purged = {...old, id: "purged", cloudPurged: true, ready: [false]};
  const next = {...old, id: "next"};
  const removed = [], progress = [], errors = [];
  const blocked = Promise.withResolvers();
  const done = Promise.withResolvers();
  const pipeline = createDownloadPipeline({
    store: {
      async open(clip) {
        return {
          ready: [clip !== next],
          allocated: clip !== next,
          prepare() {
            if (!removed.length) throw new DOMException("full", "QuotaExceededError");
          },
          async write() {},
          async file() { return new Blob(["x"]); },
          async close() {},
        };
      },
      async remove(id) { removed.push(id); },
    },
    async fetchChunk() { return new Response("x").body; },
    onFile(id) { if (id === next.id) done.resolve(); },
    onProgress(id, fraction, deferred) {
      progress.push([id, fraction, !!deferred]);
      if (id === next.id && deferred) blocked.resolve();
    },
    onError(id, error) { errors.push([id, error.message]); },
  });
  t.after(() => pipeline.close());
  const selection = {active: "", focus: next.id};
  pipeline.update([purged, old, next], new Set(), selection);
  await Promise.race([blocked.promise, done.promise]);
  assert.deepEqual(removed, []);
  assert.deepEqual(progress.filter(([id]) => id !== next.id), [["purged", 1, false], ["old", 1, false]]);
  assert.equal(errors[0][0], next.id);
  assert.match(errors[0][1], /空间不足/);
  // Deferral releases the background lease. Removing a clip should resume
  // the queued download even though it no longer holds the lease.
  pipeline.update([purged, next], new Set(), {active: "", focus: ""});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(removed, ["old"]);
  assert.deepEqual(progress.at(-1), [next.id, 0, false]);
  pipeline.update([purged, next], new Set(), selection);
  await done.promise;
});

test("quota eviction removes the oldest inactive incomplete cache and waits for selection before downloading it again", {timeout: 3000}, async () => {
  const removed = [];
  const evicted = [];
  const requested = [];
  let completeTarget;
  const targetDone = new Promise(resolve => { completeTarget = resolve; });
  let restoreOld;
  const oldRestored = new Promise(resolve => { restoreOld = resolve; });
  let restored = false;
  const store = {
    async open(clip) {
      const present = clip.id !== "target" && !removed.includes(clip.id);
      return {
        ready: [false],
        allocated: present,
        cachedAt: {protected: 1, oldest: 2, newer: 3}[clip.id],
        async write() {
          if (clip.id === "target" && !removed.length) {
            throw new DOMException("not enough space", "QuotaExceededError");
          }
        },
        async file() { return new Blob(); },
        async close() {},
      };
    },
    async remove(id) { removed.push(id); },
  };
  const pipeline = createDownloadPipeline({
    store,
    async fetchChunk(clip, index) {
      requested.push([clip.id, index]);
      return new Response(Uint8Array.of(1)).body;
    },
    onProgress() {},
    onFile(id) {
      if (id === "target") completeTarget();
      if (id === "oldest" && restored) restoreOld();
    },
    onEvict(id) { evicted.push(id); },
    onError: (_id, error) => assert.fail(error),
  });
  const clips = ["protected", "oldest", "newer", "target"].map(id => ({
    id, size: 1, chunkSize: 1, ready: [true],
  }));
  pipeline.update(clips, new Set(), {focus: "", active: "protected"});
  await new Promise(resolve => setImmediate(resolve));
  pipeline.update(clips, new Set(), {focus: "target", active: "protected"});
  await targetDone;
  assert.deepEqual(removed, ["oldest"]);
  assert.deepEqual(evicted, ["oldest"]);
  pipeline.update(clips, new Set(), {focus: "oldest", active: "protected"});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requested, [["target", 0], ["target", 0]]);
  restored = true;
  pipeline.update(clips, new Set(), {focus: "oldest", active: "oldest"});
  await oldRestored;
  assert.deepEqual(requested, [["target", 0], ["target", 0], ["oldest", 0]]);
  await pipeline.close();
});

test("a quota error when opening storage evicts incomplete inactive media and retries the cache open", async () => {
  const old = {id: "old", size: 2, chunkSize: 2, ready: [true]};
  const active = {id: "active", size: 2, chunkSize: 2, ready: [true]};
  const events = [];
  let loaded;
  const complete = new Map([old, active].map(clip =>
    [clip.id, Promise.withResolvers()]));
  const pipeline = createDownloadPipeline({
    store: {
      async open(clip) {
        events.push(["open", clip.id]);
        if (clip.id === active.id && !loaded) {
          throw new DOMException("full", "QuotaExceededError");
        }
        return {
          ready: [false],
          allocated: clip.id === old.id,
          async write(_index, stream) { await new Response(stream).arrayBuffer(); },
          async file() { return new Blob(["ok"]); },
          async close() {},
        };
      },
      async remove(id) {
        events.push(["evict", id]);
        loaded = true;
      },
    },
    async fetchChunk(clip) {
      events.push(["fetch", clip.id]);
      return new Response("ok").body;
    },
    onFile(id, file) { complete.get(id).resolve(file); },
    onProgress() {},
    onError(_id, error) { assert.fail(error); },
  });
  pipeline.update([old], new Set(), {active: old.id, focus: ""});
  await new Promise(resolve => setImmediate(resolve));
  pipeline.update([old, active], new Set(), {active: active.id, focus: active.id});
  assert.equal(await (await complete.get(active.id).promise).text(), "ok");
  assert.deepEqual(events, [
    ["open", "old"], ["open", "active"], ["evict", "old"],
    ["open", "active"], ["fetch", "active"],
  ]);
  await pipeline.close();
});

test("concurrent cache discovery wakes a quota-blocked active clip", {timeout: 3000}, async () => {
  const old = {id: "old", size: 2, chunkSize: 2, ready: [true]};
  const current = {...old, id: "current"};
  const discoverOld = Promise.withResolvers();
  const quotaBlocked = Promise.withResolvers();
  const available = Promise.withResolvers();
  const removed = [];
  const pipeline = createDownloadPipeline({
    store: {
      async open(clip) {
        if (clip.id === old.id) await discoverOld.promise;
        else if (removed.length === 0) throw new DOMException("full", "QuotaExceededError");
        return {
          ready: [false],
          allocated: clip.id === old.id,
          async write(_index, stream) { await new Response(stream).arrayBuffer(); },
          async file() { return new Blob(["ok"]); },
          async close() {},
        };
      },
      async remove(id) { removed.push(id); },
    },
    async fetchChunk() { return new Response("ok").body; },
    onFile(id, file) { if (id === current.id) available.resolve(file); },
    onProgress(id, _progress, deferred) {
      if (id === current.id && deferred) quotaBlocked.resolve();
    },
    onError() {},
  });
  pipeline.update([old, current], new Set(), {active: current.id, focus: current.id});
  await quotaBlocked.promise;
  discoverOld.resolve();
  assert.equal(await (await available.promise).text(), "ok");
  assert.deepEqual(removed, ["old"]);
  await pipeline.close();
});

test("a transient File snapshot failure retries only finalization after the last chunk", {timeout: 3000}, async () => {
  const clip = {id: "current", size: 2, chunkSize: 2, ready: [true]};
  const complete = Promise.withResolvers();
  let fetches = 0;
  let writes = 0;
  let finalizations = 0;
  const pipeline = createDownloadPipeline({
    store: {
      async open() {
        return {
          ready: [],
          async write(_index, stream) {
            assert.equal(finalizations, 0, "write handles are closed during finalization");
            writes++;
            await new Response(stream).arrayBuffer();
          },
          async file() {
            finalizations++;
            if (finalizations === 1) throw new DOMException("try again", "NotReadableError");
            return new Blob(["ok"]);
          },
          async close() {},
        };
      },
    },
    async fetchChunk() {
      fetches++;
      return new Response("ok").body;
    },
    onFile(_id, file) { complete.resolve(file); },
    onProgress() {},
    onError() {},
  });
  pipeline.update([clip], new Set(), {active: clip.id, focus: clip.id});
  assert.equal(await (await complete.promise).text(), "ok");
  assert.deepEqual({fetches, writes, finalizations}, {fetches: 1, writes: 1, finalizations: 2});
  await pipeline.close();
});

test("in-flight counters are unique, cancelable, bounded by the tail and independent of commits", async t => {
  const calls = [], observations = [], commits = [];
  const pipeline = createDownloadPipeline({
    store: {async open() {
      return {ready:[true,false,false], async write() {}, async close() {}, async file() { return new Blob(); }};
    }},
    fetchChunk(clip,index,signal,receive) {
      const pending = Promise.withResolvers();
      signal.addEventListener("abort", () => pending.reject(signal.reason));
      calls.push({index,receive,...pending});
      return pending.promise;
    },
    onReceive: (_,sample) => observations.push(sample),
    onProgress: (_,value) => commits.push(value),
    onFile() {}, onError: (_,error) => assert.fail(error),
  });
  t.after(() => pipeline.close());
  const clip = {id:"v",chunkSize:4,size:10,ready:[true,true,true]};
  pipeline.update([clip],new Set(),{active:"v",focus:"v"});
  const flush = () => new Promise(resolve => setImmediate(resolve));
  await flush();
  t.mock.timers.enable({apis:["setTimeout"]});
  calls[0].receive(2);
  calls[0].receive(2);
  calls[1].receive(5);
  calls[1].receive(1);
  t.mock.timers.tick(180);
  assert.deepEqual(observations.at(-1),{received:7,cached:4});
  assert.equal(commits.at(-1),.4);
  pipeline.pause();
  await flush();
  assert.deepEqual(observations.at(-1),{received:4,cached:4});
  pipeline.resume();
  await flush();
  calls[0].receive(4);
  calls[2].receive(1);
  calls[3].receive(2);
  calls[3].resolve();
  await flush();
  assert.deepEqual(observations.at(-1),{received:7,cached:6});
  calls[2].resolve();
  await flush();
  assert.deepEqual(observations.at(-1),{received:10,cached:10});
  assert.equal(commits.at(-1),1);
  assert.deepEqual(calls.map(c => c.index),[1,2,1,2]);
});

test("a waiting primary upload does not block another sender's ready chunks", async () => {
  const fetched = [];
  const pipeline = createDownloadPipeline({
    store, fetchChunk: async clip => {
      fetched.push(clip.id);
      return new Response(Uint8Array.of(1)).body;
    }, onProgress() {}, onFile() {}, onError: (_, e) => assert.fail(e),
  });
  const clip = {id: "a", route:"relay", size: 2, chunkSize: 1, ready: [true, false]};
  pipeline.update([clip, {...clip, id: "b"}, {...clip, id:"own"}], new Set(["own"]),
    {active:"a", focus:"a", parallel:["b","own"]});
  await new Promise(resolve => setImmediate(resolve));
  await pipeline.close();
  assert.deepEqual(fetched.sort(), ["a","b"]);
});

test("quota recovery rechecks a candidate that finished while the previous removal failed", {timeout: 3000}, async t => {
  const removing = Promise.withResolvers();
  const finished = Promise.withResolvers();
  const attempts = [];
  const settled = Promise.withResolvers();
  const pipeline = createDownloadPipeline({
    store: {
      async open({id}) {
        return {
          ready: [false], allocated: id !== "target", cachedAt: id === "old" ? 1 : 2,
          prepare() {
            if (id === "target" && attempts.length < 2) throw new DOMException("full", "QuotaExceededError");
          },
          async write() {},
          async file() { return new Blob(["x"]); },
          async close() {},
        };
      },
      async remove(id) {
        attempts.push(id);
        if (id === "old") {
          removing.resolve();
          await finished.promise;
          await new Promise(resolve => setImmediate(resolve));
          throw new Error("remove failed");
        }
      },
    },
    async fetchChunk({id}) {
      if (id === "pending") await removing.promise;
      return new Response("x").body;
    },
    onFile(id) {
      if (id === "pending") finished.resolve();
      if (id === "target") settled.resolve();
    },
    onProgress(id, _, deferred) { if (id === "target" && deferred) settled.resolve(); },
    onError() {},
  });
  t.after(() => pipeline.close());
  const clips = ["old", "pending", "target"].map(id => ({id, size: 1, chunkSize: 1, ready: [true]}));
  pipeline.update(clips, new Set(), {active: "target", focus: "target", parallel: ["pending"]});
  await settled.promise;
  assert.deepEqual(attempts, ["old"]);
});
