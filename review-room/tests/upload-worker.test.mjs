import assert from "node:assert/strict";
import {test} from "node:test";
import {MessageChannel} from "node:worker_threads";
import {createDownloadPipeline} from "../web/transfer.mjs";
import {createTrafficMeter} from "../web/transfer-network.mjs";
import {bindUploadWorker, computeUploadConcurrency, createUploadPipeline} from "../web/upload-pipeline.mjs";
import {createUploadClient} from "../web/upload-client.mjs";

const flush = () => new Promise(resolve => setImmediate(resolve));

function createChannelWorker({uploadChunk, byteFlushMs, now} = {}) {
  const {port1, port2} = new MessageChannel();
  const posted = [];
  let terminated = false;
  bindUploadWorker(port2, {uploadChunk, byteFlushMs, now});
  const worker = {
    onmessage: null,
    onerror: null,
    postMessage(data) {
      posted.push(data);
      port1.postMessage(data);
    },
    terminate() {
      terminated = true;
      port1.close();
      port2.close();
    },
  };
  port1.onmessage = event => worker.onmessage?.(event);
  return {worker, posted, get terminated() { return terminated; }};
}

function createWorkerPool(options = {}) {
  const handles = [];
  return {
    handles,
    createWorker() {
      const id = handles.length;
      const handle = createChannelWorker({
        ...options,
        uploadChunk: (url, opts) => options.uploadChunk(url, opts, id),
      });
      handles.push(handle);
      return handle.worker;
    },
  };
}

test("upload pipeline slices 4 MiB and tail chunks, skips ready bitmap entries, and reports batched upload bytes", async () => {
  const chunkSize = 4;
  const payload = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8, 9, 10);
  const file = new File([payload], "clip.mp4", {type: "video/mp4"});
  const sent = [];
  const uploaded = [];
  const byteReports = [];
  let now = 0;

  const done = Promise.withResolvers();
  const pipeline = createUploadPipeline({
    now: () => now,
    byteFlushMs: 120,
    async uploadChunk({clip, index, body, signal, onBytes}) {
      signal.throwIfAborted();
      const bytes = [...new Uint8Array(await body.arrayBuffer())];
      sent.push({id: clip.id, index, bytes});
      onBytes(1);
      now += 60;
      onBytes(bytes.length - 1);
    },
    onBytes(bytes) { byteReports.push(bytes); },
    onUploaded(id, index) {
      uploaded.push([id, index]);
      if (uploaded.length === 2) done.resolve();
    },
    onError(_id, error) { assert.fail(error); },
  });

  pipeline.attachSource("c1", file);
  pipeline.update({
    clips: [{id: "c1", size: payload.byteLength, chunkSize, ready: [false, true, false]}],
    focus: "c1",
  });

  await done.promise;
  await pipeline.close();

  assert.deepEqual(sent, [
    {id: "c1", index: 0, bytes: [1, 2, 3, 4]},
    {id: "c1", index: 2, bytes: [9, 10]},
  ]);
  assert.deepEqual(uploaded, [["c1", 0], ["c1", 2]]);
  assert.equal(byteReports.reduce((sum, n) => sum + n, 0), 6);
});

test("upload pipeline drains in-flight focus chunks without refilling while allowing parallel clips and selective relayNeeded", async t => {
  const started = [];
  const aborted = [];
  const pending = new Map();
  const pipeline = createUploadPipeline({
    async uploadChunk({clip, index, signal}) {
      const key = `${clip.id}:${index}`;
      started.push(key);
      const gate = Promise.withResolvers();
      pending.set(key, gate);
      signal.addEventListener("abort", () => {
        aborted.push(key);
        gate.reject(signal.reason);
      }, {once: true});
      await gate.promise;
    },
    onError(_id, error) { assert.fail(error); },
  });
  t.after(() => pipeline.close());

  const focusFile = new File([new Uint8Array(20)], "focus.mp4");
  const directFile = new File([new Uint8Array(12)], "direct.mp4");
  pipeline.attachSource("focus", focusFile);
  pipeline.attachSource("direct", directFile);

  const focusClip = {id: "focus", size: 20, chunkSize: 4, ready: [false, false, false, false, false]};
  const directClip = {id: "direct", size: 12, chunkSize: 4, ready: [false, false, false], preferDirect: true, relayNeeded: [false, true, false]};

  pipeline.update({clips: [focusClip, directClip], focus: "focus", parallel: [], drain: false});
  await flush();
  assert.deepEqual(started, ["focus:0", "focus:1", "focus:2"]);

  // Drain focus: in-flight 0..2 continue, 3..4 must not start; direct:1 in parallel runs.
  pipeline.update({clips: [focusClip, directClip], focus: "focus", parallel: ["direct"], drain: true});
  await flush();
  assert.deepEqual(aborted, []);

  pending.get("focus:0").resolve();
  await flush();
  assert.deepEqual(started, ["focus:0", "focus:1", "focus:2", "direct:1"]);

  // Clearing relayNeeded aborts direct:1 immediately.
  pipeline.update({
    clips: [focusClip, {...directClip, relayNeeded: [false, false, false]}],
    focus: "focus",
    parallel: ["direct"],
    drain: true,
  });
  await flush();
  assert.deepEqual(aborted, ["direct:1"]);

  pending.get("focus:1").resolve();
  pending.get("focus:2").resolve();
  await flush();
  assert.deepEqual(started, ["focus:0", "focus:1", "focus:2", "direct:1"]);
});

test("upload pipeline pause aborts in-flight chunks, retains sources, retries failures, and skips chunks committed before resume", async t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const attempts = [];
  const errors = [];
  const uploaded = [];
  let failFirst = true;
  let holdChunk1 = Promise.withResolvers();

  const pipeline = createUploadPipeline({
    async uploadChunk({clip, index, signal}) {
      attempts.push(`${clip.id}:${index}`);
      if (index === 0 && failFirst) {
        failFirst = false;
        throw new Error("中转传输中断，正在重试");
      }
      if (index === 1 && holdChunk1) {
        const gate = holdChunk1;
        await new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {once: true});
          gate.promise.then(resolve, reject);
        });
      }
    },
    onUploaded(id, index) { uploaded.push([id, index]); },
    onError(id, error) { errors.push([id, error.message]); },
  });
  t.after(() => pipeline.close());

  pipeline.attachSource("c1", new File([new Uint8Array(12)], "resume.mp4"));
  const clip = {id: "c1", size: 12, chunkSize: 4, ready: [false, false, false]};
  pipeline.update({clips: [clip], focus: "c1"});
  await flush();

  // Chunk 0 failed once, chunk 1 is held, chunk 2 succeeded immediately.
  assert.deepEqual(errors, [["c1", "中转传输中断，正在重试"]]);
  assert.deepEqual(uploaded, [["c1", 2]]);

  // Pause cancels both in-flight chunk 1 and the pending retry timer for chunk 0.
  pipeline.pause();
  await flush();
  t.mock.timers.tick(2000);
  await flush();
  assert.deepEqual(attempts, ["c1:0", "c1:1", "c1:2"]);

  // Reconnect snapshot says chunk 0 is still missing, chunk 1 was committed on server, chunk 2 already uploaded locally.
  holdChunk1 = null;
  pipeline.update({clips: [{...clip, ready: [false, true, false]}], focus: "c1"});
  pipeline.resume();
  await flush();
  assert.deepEqual(attempts, ["c1:0", "c1:1", "c1:2", "c1:0"]);
  assert.deepEqual(uploaded, [["c1", 2], ["c1", 0]]);

  // Removing source while a failure retry is pending cancels retries cleanly.
  failFirst = true;
  pipeline.attachSource("c2", new File([new Uint8Array(4)], "drop.mp4"));
  pipeline.update({clips: [{id: "c2", size: 4, chunkSize: 4, ready: [false]}], focus: "c2"});
  await flush();
  pipeline.removeSource("c2");
  t.mock.timers.tick(2000);
  await flush();
  assert.deepEqual(attempts, ["c1:0", "c1:1", "c1:2", "c1:0", "c2:0"]);
});

test("upload pipeline retries a transient chunk failure after one second without losing the source", async t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  let calls = 0;
  const uploaded = [];
  const errors = [];
  const pipeline = createUploadPipeline({
    async uploadChunk({clip, index}) {
      calls++;
      if (calls === 1) throw new Error("中转传输中断，正在重试");
    },
    onUploaded(id, index) { uploaded.push([id, index]); },
    onError(id, error) { errors.push([id, error.message]); },
  });
  t.after(() => pipeline.close());

  pipeline.attachSource("c1", new File([Uint8Array.of(7, 8)], "retry.mp4"));
  pipeline.update({clips: [{id: "c1", size: 2, chunkSize: 4, ready: [false]}], focus: "c1"});
  await flush();
  assert.equal(calls, 1);
  assert.deepEqual(errors, [["c1", "中转传输中断，正在重试"]]);
  assert.deepEqual(uploaded, []);

  t.mock.timers.tick(1000);
  await flush();
  assert.equal(calls, 2);
  assert.deepEqual(uploaded, [["c1", 0]]);
});

test("upload client runs chunked uploads across parallel worker message boundaries and ignores unrelated room updates", {timeout: 5000}, async t => {
  const requests = [];
  const bytes = [];
  const uploaded = [];
  const done = Promise.withResolvers();
  const pool = createWorkerPool({
    byteFlushMs: 0,
    async uploadChunk(url, {headers, body, signal, onBytes}, workerId) {
      signal.throwIfAborted();
      const data = [...new Uint8Array(await body.arrayBuffer())];
      requests.push({url, auth: headers.Authorization, data, workerId});
      onBytes(data.length);
    },
  });
  const client = createUploadClient({
    session: {room: "room-42", token: "secret-tok", pass: "must-not-leak"},
    hardwareConcurrency: 8,
    createWorker: pool.createWorker,
    onBytes: n => bytes.push(n),
    onUploaded(id, index) {
      uploaded.push([id, index]);
      if (uploaded.length === 2) done.resolve();
    },
    onError(message) { assert.fail(message); },
  });
  t.after(() => client.close());

  // View-only room updates before attaching any file never spawn a worker.
  client.sync({
    clips: [{id: "peer-clip", size: 8, chunkSize: 4, ready: [true, false]}],
    uploadFocus: "peer-clip",
    downloadFocus: "peer-clip",
  }, true);
  assert.equal(pool.handles.length, 0);

  const file = new File([Uint8Array.of(10, 20, 30, 40, 50, 60)], "own.mp4");
  client.attachSource("own", file);
  const snapshot = {
    clips: [
      {id: "own", size: 6, chunkSize: 4, ready: [false, false]},
      {id: "peer-clip", size: 8, chunkSize: 4, ready: [true, false]},
    ],
    uploadFocus: "own",
    downloadFocus: "peer-clip",
  };
  client.sync(snapshot, true);
  await done.promise;

  // Unrelated teammate progress / downloadFocus changes must not post to any upload worker.
  const postedBefore = pool.handles.map(h => h.posted.length);
  client.sync({
    ...snapshot,
    clips: [
      snapshot.clips[0],
      {id: "peer-clip", size: 8, chunkSize: 4, ready: [true, true]},
    ],
    downloadFocus: "",
  }, true);
  assert.deepEqual(pool.handles.map(h => h.posted.length), postedBefore);

  // Two distinct workers handled the two chunks in parallel, carrying only room/token (never passphrase).
  assert.equal(pool.handles.length, 2);
  for (const h of pool.handles) {
    assert.deepEqual(h.posted[0], {type: "init", session: {room: "room-42", token: "secret-tok"}});
  }
  assert.deepEqual(requests.toSorted((a, b) => a.url.localeCompare(b.url)).map(({url, auth, data}) => ({url, auth, data})), [
    {url: "/api/rooms/room-42/clips/own/chunks/0", auth: "Bearer secret-tok", data: [10, 20, 30, 40]},
    {url: "/api/rooms/room-42/clips/own/chunks/1", auth: "Bearer secret-tok", data: [50, 60]},
  ]);
  assert.equal(new Set(requests.map(r => r.workerId)).size, 2);
  assert.deepEqual(uploaded.toSorted((a, b) => a[1] - b[1]), [["own", 0], ["own", 1]]);
  assert.equal(bytes.reduce((sum, n) => sum + n, 0), 6);

  await client.close();
  assert(pool.handles.every(h => h.terminated));
});

test("upload worker and OPFS download pipeline advance asynchronously without blocking each other", async t => {
  let now = 0;
  const meter = createTrafficMeter(() => now);
  now = 1000;

  // Hold upload chunk 0 while download completes completely, then hold download chunk 1 while upload finishes.
  const holdUpload0 = Promise.withResolvers();
  const upload0Started = Promise.withResolvers();
  const upload1Done = Promise.withResolvers();
  const allUploaded = Promise.withResolvers();
  const uploadedIndices = [];

  const pool = createWorkerPool({
    byteFlushMs: 0,
    async uploadChunk(url, {body, signal, onBytes}) {
      const index = Number(url.split("/").at(-1));
      const buf = new Uint8Array(await body.arrayBuffer());
      onBytes(buf.byteLength / 2);
      if (index === 0) {
        upload0Started.resolve();
        await new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {once: true});
          holdUpload0.promise.then(resolve, reject);
        });
      }
      onBytes(buf.byteLength / 2);
    },
  });

  const upload = createUploadClient({
    session: {room: "r1", token: "tok"},
    hardwareConcurrency: 8,
    createWorker: pool.createWorker,
    onBytes: bytes => meter.record({direction: "upload", bytes}),
    onUploaded(_id, index) {
      uploadedIndices.push(index);
      if (index === 1) upload1Done.resolve();
      if (uploadedIndices.length === 2) allUploaded.resolve();
    },
    onError: message => assert.fail(message),
  });

  const downloadedChunks = new Map();
  const holdDownload1 = Promise.withResolvers();
  const download0Committed = Promise.withResolvers();
  const downloadComplete = Promise.withResolvers();

  const download = createDownloadPipeline({
    store: {
      async open() {
        return {
          ready: [],
          async write(index, stream) {
            downloadedChunks.set(index, [...new Uint8Array(await new Response(stream).arrayBuffer())]);
          },
          async file() {
            return new Blob([downloadedChunks.get(0), downloadedChunks.get(1)].map(a => Uint8Array.from(a)));
          },
          async close() {},
        };
      },
      async remove() {},
    },
    async fetchChunk(_clip, index, signal) {
      if (index === 1) {
        await new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {once: true});
          holdDownload1.promise.then(resolve, reject);
        });
      }
      const data = index === 0 ? Uint8Array.of(101, 102, 103, 104) : Uint8Array.of(105, 106);
      meter.record({direction: "download", bytes: data.byteLength});
      return new Response(data).body;
    },
    onProgress(id, fraction) {
      if (id === "peer" && fraction > 0 && fraction < 1) download0Committed.resolve();
    },
    onFile(id, file) {
      if (id === "peer") downloadComplete.resolve(file);
    },
    onError: (_id, error) => assert.fail(error),
  });

  t.after(async () => {
    holdUpload0.resolve();
    holdDownload1.resolve();
    await Promise.all([upload.close(), download.close()]);
  });

  const ownClip = {id: "own", size: 8, chunkSize: 4, ready: [false, false]};
  const peerClip = {id: "peer", size: 6, chunkSize: 4, ready: [true, true], route: "relay"};

  upload.attachSource("own", new File([Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8)], "own.mp4"));
  upload.sync({clips: [ownClip, peerClip], uploadFocus: "own", parallelUploads: []}, true);
  download.update([ownClip, peerClip], new Set(["own"]), {active: "own", focus: "", parallel: ["peer"]});

  // While upload chunk 0 is blocked, download chunk 0 commits AND upload chunk 1 finishes in parallel!
  await Promise.all([upload0Started.promise, download0Committed.promise, upload1Done.promise]);
  assert.deepEqual(downloadedChunks.get(0), [101, 102, 103, 104]);
  assert.deepEqual(uploadedIndices, [1]);

  // Both directions report positive throughput simultaneously on the traffic meter.
  const midRates = meter.read();
  assert(midRates.upload > 0, "upload throughput must be positive while download is active");
  assert(midRates.download > 0, "download throughput must be positive while upload is active");

  // While download chunk 1 is still blocked, releasing upload chunk 0 completes the upload independently!
  holdUpload0.resolve();
  await allUploaded.promise;
  assert.deepEqual(uploadedIndices.toSorted(), [0, 1]);
  assert.equal(downloadedChunks.has(1), false);

  // Now release download chunk 1 and verify full downloaded bytes.
  holdDownload1.resolve();
  const cachedFile = await downloadComplete.promise;
  assert.deepEqual([...new Uint8Array(await cachedFile.arrayBuffer())], [101, 102, 103, 104, 105, 106]);
});

test("upload client reconnect syncs updated server bitmap before resuming and aborts cleanly on close", {timeout: 5000}, async t => {
  const started = [];
  const aborted = [];
  const uploaded = [];
  const holdChunk0 = Promise.withResolvers();
  const chunk0Started = Promise.withResolvers();
  const resumedDone = Promise.withResolvers();
  const errors = [];

  const pool = createWorkerPool({
    byteFlushMs: 0,
    async uploadChunk(url, {signal}) {
      const index = Number(url.split("/").at(-1));
      started.push(index);
      if (index === 0) {
        chunk0Started.resolve();
        await new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => {
            aborted.push(index);
            reject(signal.reason);
          }, {once: true});
          holdChunk0.promise.then(resolve, reject);
        });
      }
    },
  });

  const client = createUploadClient({
    session: {room: "r2", token: "t2"},
    hardwareConcurrency: 1,
    createWorker: pool.createWorker,
    onUploaded(_id, index) {
      uploaded.push(index);
      if (index === 1) resumedDone.resolve();
    },
    onError: message => errors.push(message),
  });
  t.after(() => { holdChunk0.resolve(); return client.close(); });

  client.attachSource("c1", new File([new Uint8Array(8)], "reconnect.mp4"));
  const clip = {id: "c1", size: 8, chunkSize: 4, ready: [false, false]};
  client.sync({clips: [clip], uploadFocus: "c1"}, true);
  await chunk0Started.promise;

  // Simulate disconnect: pause aborts in-flight chunk 0.
  client.pause();
  client.sync({clips: [clip], uploadFocus: "c1"}, false);

  // Reconnect snapshot shows server already committed chunk 0; only chunk 1 remains.
  client.sync({clips: [{...clip, ready: [true, false]}], uploadFocus: "c1"}, true);
  client.resume();
  await resumedDone.promise;

  assert.deepEqual(aborted, [0]);
  // Chunk 0 must not be retried after server bitmap reported ready[0] = true.
  assert.equal(started.filter(i => i === 0).length, 1);
  assert.deepEqual(uploaded, [1]);

  // Worker error forwards cleanly to onError.
  pool.handles[0].worker.onerror(new Event("error"));
  assert.deepEqual(errors, ["无法启动后台上传线程"]);

  holdChunk0.resolve();
  await client.close();
  assert(pool.handles.every(h => h.terminated));
});

test("computeUploadConcurrency adapts worker count to online members, active uploaders, concurrent downloads, and CPU cap", () => {
  // Solo room uses 2 workers; more waiting teammates scale single uploader up to 4.
  assert.equal(computeUploadConcurrency({onlineMembers: 1, activeUploaders: 1, hasActiveDownload: false, hardwareConcurrency: 8}), 2);
  assert.equal(computeUploadConcurrency({onlineMembers: 2, activeUploaders: 1, hasActiveDownload: false, hardwareConcurrency: 8}), 3);
  assert.equal(computeUploadConcurrency({onlineMembers: 4, activeUploaders: 1, hasActiveDownload: false, hardwareConcurrency: 8}), 4);
  assert.equal(computeUploadConcurrency({onlineMembers: 6, activeUploaders: 1, hasActiveDownload: false, hardwareConcurrency: 8}), 4);

  // Multiple concurrent uploaders share room bandwidth fairly while keeping >= 2 workers each.
  assert.equal(computeUploadConcurrency({onlineMembers: 2, activeUploaders: 2, hasActiveDownload: false, hardwareConcurrency: 8}), 3);
  assert.equal(computeUploadConcurrency({onlineMembers: 3, activeUploaders: 3, hasActiveDownload: false, hardwareConcurrency: 8}), 2);
  assert.equal(computeUploadConcurrency({onlineMembers: 6, activeUploaders: 6, hasActiveDownload: false, hardwareConcurrency: 8}), 2);

  // Active download caps uploads to 2 workers so 3 relay GET + 2 relay PUT stays below Chrome's 6-connection HTTP/1.1 limit.
  assert.equal(computeUploadConcurrency({onlineMembers: 4, activeUploaders: 1, hasActiveDownload: true, hardwareConcurrency: 8}), 2);
  assert.equal(computeUploadConcurrency({onlineMembers: 2, activeUploaders: 2, hasActiveDownload: true, hardwareConcurrency: 8}), 2);
  assert.equal(computeUploadConcurrency({onlineMembers: 6, activeUploaders: 6, hasActiveDownload: true, hardwareConcurrency: 8}), 2);

  // Respects low hardwareConcurrency ceilings cleanly.
  assert.equal(computeUploadConcurrency({onlineMembers: 6, activeUploaders: 1, hasActiveDownload: false, hardwareConcurrency: 1}), 1);
  assert.equal(computeUploadConcurrency({onlineMembers: 6, activeUploaders: 1, hasActiveDownload: false, hardwareConcurrency: 2}), 2);
});

test("upload pipeline scales concurrency up immediately and scales down without aborting in-flight chunks", async t => {
  const started = [];
  const aborted = [];
  const pending = new Map();
  const pipeline = createUploadPipeline({
    concurrency: 2,
    async uploadChunk({index, signal}) {
      started.push(index);
      const gate = Promise.withResolvers();
      pending.set(index, gate);
      signal.addEventListener("abort", () => {
        aborted.push(index);
        gate.reject(signal.reason);
      }, {once: true});
      await gate.promise;
    },
    onError(_id, error) { assert.fail(error); },
  });
  t.after(() => pipeline.close());

  pipeline.attachSource("c1", new File([new Uint8Array(24)], "scale.mp4"));
  pipeline.update({
    clips: [{id: "c1", size: 24, chunkSize: 4, ready: [false, false, false, false, false, false]}],
    focus: "c1",
  });
  await flush();
  assert.deepEqual(started, [0, 1]);

  // Scale up from 2 -> 4 immediately dispatches chunks 2 and 3.
  pipeline.setConcurrency(4);
  await flush();
  assert.deepEqual(started, [0, 1, 2, 3]);

  // Scale down from 4 -> 2 does NOT abort chunks 0..3.
  pipeline.setConcurrency(2);
  await flush();
  assert.deepEqual(aborted, []);

  // Finishing chunk 0 leaves 3 running (>= 2), so chunk 4 must wait.
  pending.get(0).resolve();
  await flush();
  assert.deepEqual(started, [0, 1, 2, 3]);

  // Finishing chunk 1 leaves 2 running (>= 2), chunk 4 still waits.
  pending.get(1).resolve();
  await flush();
  assert.deepEqual(started, [0, 1, 2, 3]);

  // Finishing chunk 2 drops to 1 running (< 2), so chunk 4 starts now.
  pending.get(2).resolve();
  await flush();
  assert.deepEqual(started, [0, 1, 2, 3, 4]);

  pending.get(3).resolve();
  pending.get(4).resolve();
  await flush();
  assert.deepEqual(started, [0, 1, 2, 3, 4, 5]);
  pending.get(5).resolve();
  await flush();
});

test("multi-worker upload pool scales up with online members and retires surplus idle workers without aborting in-flight chunks", {timeout: 5000}, async t => {
  const inFlight = new Map();
  const assignments = [];
  const aborted = [];
  const uploaded = [];
  let waitFour = Promise.withResolvers();
  let allDone = Promise.withResolvers();

  const pool = createWorkerPool({
    byteFlushMs: 0,
    async uploadChunk(url, {signal}, workerId) {
      const index = Number(url.split("/").at(-1));
      assignments.push({index, workerId});
      const gate = Promise.withResolvers();
      inFlight.set(index, gate);
      if (inFlight.size === 4) waitFour.resolve();
      signal.addEventListener("abort", () => {
        aborted.push(index);
        gate.reject(signal.reason);
      }, {once: true});
      await gate.promise;
    },
  });

  const client = createUploadClient({
    session: {room: "r-scale", token: "tok", member: "alice"},
    hardwareConcurrency: 8,
    createWorker: pool.createWorker,
    onUploaded(_id, index) {
      uploaded.push(index);
      if (uploaded.length === 6) allDone.resolve();
    },
    onError: message => assert.fail(message),
  });
  t.after(() => client.close());

  const clipA = {id: "A", uploader: "alice", size: 24, chunkSize: 4, ready: [false, false, false, false, false, false], progress: {alice: 1}};
  client.attachSource("A", new File([new Uint8Array(24)], "a.mp4"));

  // Start solo (1 member -> 2 workers): chunks 0 and 1 run on 2 distinct workers.
  client.sync({
    members: [{id: "alice", online: true}],
    clips: [clipA],
    uploadFocus: "A",
    parallelUploads: [],
  }, true);
  while (inFlight.size < 2) await flush();
  assert.equal(pool.handles.length, 2);
  assert.equal(new Set(assignments.map(a => a.workerId)).size, 2);

  // 3 more members join (4 online, 1 uploader -> scales up to 4 workers): chunks 2 and 3 start immediately on workers 2 & 3!
  client.sync({
    members: ["alice", "bob", "carol", "dave"].map(id => ({id, online: true})),
    clips: [clipA],
    uploadFocus: "A",
    parallelUploads: [],
  }, true);
  await waitFour.promise;
  assert.equal(pool.handles.length, 4);
  assert.equal(new Set(assignments.map(a => a.workerId)).size, 4);

  // Bob and Carol also start uploading while Alice starts downloading -> target drops from 4 -> 2!
  // In-flight chunks 0..3 must NOT abort!
  const clipB = {id: "B", uploader: "bob", size: 8, chunkSize: 4, ready: [true, false], progress: {bob: 1}};
  const clipC = {id: "C", uploader: "carol", size: 8, chunkSize: 4, ready: [true, false], progress: {carol: 1}};
  client.sync({
    members: ["alice", "bob", "carol", "dave"].map(id => ({id, online: true})),
    clips: [clipA, clipB, clipC],
    uploadFocus: "A",
    parallelUploads: ["B", "C"],
    downloadFocus: "A",
    parallelDownloads: ["B", "C"],
  }, true);
  await flush();
  assert.deepEqual(aborted, []);

  // Release chunks 0 and 1: two surplus workers become idle and are gracefully terminated!
  inFlight.get(0).resolve();
  inFlight.get(1).resolve();
  while (pool.handles.filter(h => h.terminated).length < 2) await flush();
  assert.equal(pool.handles.filter(h => !h.terminated).length, 2);
  // Chunks 4 and 5 must NOT have started while chunks 2 and 3 occupy the 2 remaining workers.
  assert.equal(assignments.length, 4);

  // Release chunks 2 and 3 -> remaining 2 workers immediately finish chunks 4 and 5!
  inFlight.get(2).resolve();
  inFlight.get(3).resolve();
  while (inFlight.size < 6) await flush();
  inFlight.get(4).resolve();
  inFlight.get(5).resolve();
  await allDone.promise;

  assert.deepEqual(aborted, []);
  assert.deepEqual(uploaded.toSorted((a, b) => a - b), [0, 1, 2, 3, 4, 5]);
  // No new workers were spawned beyond the 4 peak workers.
  assert.equal(pool.handles.length, 4);
});

test("a crashing upload worker isolates failure, terminates itself, and retries cleanly on a fresh worker", {timeout: 5000}, async t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const errors = [];
  const uploaded = [];
  const worker0Started = Promise.withResolvers();
  const retriedDone = Promise.withResolvers();
  const pool = createWorkerPool({
    byteFlushMs: 0,
    async uploadChunk(url, _opts, workerId) {
      if (workerId === 0) {
        worker0Started.resolve();
        await new Promise(() => {});
      }
    },
  });

  const client = createUploadClient({
    session: {room: "r-err", token: "tok", member: "alice"},
    hardwareConcurrency: 1,
    createWorker: pool.createWorker,
    onUploaded(_id, index) {
      uploaded.push(index);
      retriedDone.resolve();
    },
    onError: message => errors.push(message),
  });
  t.after(() => client.close());

  client.attachSource("c1", new File([Uint8Array.of(1, 2, 3, 4)], "crash.mp4"));
  client.sync({
    members: [{id: "alice", online: true}],
    clips: [{id: "c1", uploader: "alice", size: 4, chunkSize: 4, ready: [false]}],
    uploadFocus: "c1",
  }, true);
  await worker0Started.promise;

  // Crash worker 0 while chunk 0 is in flight.
  pool.handles[0].worker.onerror(new Event("error"));
  await flush();
  assert.equal(pool.handles[0].terminated, true);
  assert.deepEqual(errors, ["无法启动后台上传线程"]);

  // Retry timer fires after 1s and succeeds on fresh worker 1.
  t.mock.timers.tick(1000);
  await retriedDone.promise;
  assert.equal(pool.handles.length, 2);
  assert.deepEqual(uploaded, [0]);
});

test("three room members concurrently upload via multi-worker pools and cross-download without serial blocking", {timeout: 5000}, async t => {
  const members = ["alice", "bob", "carol"];
  const chunkSize = 4;
  const payloads = {
    A: Uint8Array.from({length: 12}, (_, i) => 10 + i),
    B: Uint8Array.from({length: 12}, (_, i) => 40 + i),
    C: Uint8Array.from({length: 12}, (_, i) => 70 + i),
  };
  const ownerOf = {A: "alice", B: "bob", C: "carol"};

  // Shared in-memory relay store matching focus.go parallel upload/download lanes.
  const serverChunks = new Map([["A", new Map()], ["B", new Map()], ["C", new Map()]]);
  const clips = {
    A: {id: "A", uploader: "alice", size: 12, chunkSize, ready: [false, false, false], progress: {alice: 1, bob: 0, carol: 0}},
    B: {id: "B", uploader: "bob", size: 12, chunkSize, ready: [false, false, false], progress: {alice: 0, bob: 1, carol: 0}},
    C: {id: "C", uploader: "carol", size: 12, chunkSize, ready: [false, false, false], progress: {alice: 0, bob: 0, carol: 1}},
  };

  // Hold Alice's chunk 0 to prove Bob & Carol finish uploading AND Alice downloads B & C BEFORE Alice finishes A!
  const holdAlice0 = Promise.withResolvers();
  const alice0Started = Promise.withResolvers();
  const alice1Uploaded = Promise.withResolvers();
  const bobAndCarolUploaded = Promise.withResolvers();
  const aliceDownloadedPeers = Promise.withResolvers();
  const allReady = Promise.withResolvers();

  const seats = new Map();
  let now = 1000;

  function buildSnapshot() {
    const clipList = [clips.A, clips.B, clips.C].map(c => ({
      ...c,
      ready: [...c.ready],
      progress: {...c.progress},
    }));
    const uploadLanes = clipList.filter(c => c.ready.some(r => !r)).map(c => c.id);
    const downloadLanes = clipList.filter(c =>
      (c.ready.some(Boolean) || uploadLanes.includes(c.id)) &&
      members.some(m => m !== c.uploader && c.progress[m] < 1)
    ).map(c => c.id);
    return {
      members: members.map(id => ({id, online: true})),
      clips: clipList,
      activeClip: "A",
      uploadFocus: uploadLanes[0] || "",
      parallelUploads: uploadLanes.slice(1),
      downloadFocus: downloadLanes[0] || "",
      parallelDownloads: downloadLanes.slice(1),
    };
  }

  function broadcast() {
    const snap = buildSnapshot();
    for (const seat of seats.values()) seat.apply(snap);
    if (clips.B.ready.every(Boolean) && clips.C.ready.every(Boolean)) bobAndCarolUploaded.resolve();
    if (clips.B.progress.alice === 1 && clips.C.progress.alice === 1) aliceDownloadedPeers.resolve();
    if (Object.values(clips).every(c => c.ready.every(Boolean) && members.every(m => c.progress[m] === 1))) {
      allReady.resolve();
    }
  }

  for (const id of members) {
    const ownClipId = Object.keys(ownerOf).find(cid => ownerOf[cid] === id);
    const meter = createTrafficMeter(() => now);
    const cached = new Map();
    const pool = createWorkerPool({
      byteFlushMs: 0,
      async uploadChunk(url, {body, signal, onBytes}) {
        const [, clipId, indexStr] = url.match(/\/clips\/([^/]+)\/chunks\/(\d+)$/);
        const index = Number(indexStr);
        const bytes = new Uint8Array(await body.arrayBuffer());
        onBytes(bytes.byteLength);
        if (clipId === "A" && index === 0) {
          alice0Started.resolve();
          await new Promise((resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), {once: true});
            holdAlice0.promise.then(resolve, reject);
          });
        }
        serverChunks.get(clipId).set(index, bytes);
        clips[clipId].ready[index] = true;
        broadcast();
      },
    });

    const upload = createUploadClient({
      session: {room: "multi", token: "tok-" + id, member: id},
      hardwareConcurrency: 8,
      createWorker: pool.createWorker,
      onBytes: bytes => meter.record({direction: "upload", bytes}),
      onUploaded(clipId, index) {
        if (id === "alice" && clipId === "A" && index === 1) alice1Uploaded.resolve();
      },
      onError: message => assert.fail(`${id} upload error: ${message}`),
    });

    const storeChunks = new Map();
    const download = createDownloadPipeline({
      store: {
        async open(clip) {
          const map = storeChunks.get(clip.id) || new Map();
          storeChunks.set(clip.id, map);
          return {
            ready: clip.ready.map((_, i) => map.has(i)),
            async write(index, stream) {
              map.set(index, new Uint8Array(await new Response(stream).arrayBuffer()));
            },
            async file() {
              return new Blob(Array.from({length: clip.ready.length}, (_, i) => map.get(i)));
            },
            async close() {},
          };
        },
        async remove() {},
      },
      async fetchChunk(clip, index) {
        const data = serverChunks.get(clip.id).get(index);
        assert(data, `missing server chunk ${clip.id}:${index}`);
        meter.record({direction: "download", bytes: data.byteLength});
        return new Response(data).body;
      },
      onProgress(clipId, fraction) {
        clips[clipId].progress[id] = fraction;
        broadcast();
      },
      onFile(clipId, file) {
        cached.set(clipId, file);
      },
      onError: (_id, error) => assert.fail(`${id} download error: ${error.message}`),
    });

    upload.attachSource(ownClipId, new File([payloads[ownClipId]], ownClipId + ".mp4"));
    seats.set(id, {
      pool, upload, download, meter, cached,
      apply(snap) {
        upload.sync(snap, true);
        const dlClips = snap.clips.map(c => ({...c, route: "relay"}));
        const focus = snap.downloadFocus && snap.downloadFocus !== ownClipId ? snap.downloadFocus : "";
        const parallel = snap.parallelDownloads.filter(cid => cid !== ownClipId);
        download.update(dlClips, new Set([ownClipId]), {active: snap.activeClip, focus, parallel});
      },
    });
  }

  t.after(async () => {
    holdAlice0.resolve();
    await Promise.all([...seats.values()].flatMap(s => [s.upload.close(), s.download.close()]));
  });

  broadcast();

  // While Alice's chunk 0 is still held, Alice's chunk 1 finishes on Worker 1, Bob & Carol finish uploading,
  // AND Alice finishes downloading BOTH B and C!
  await Promise.all([alice0Started.promise, alice1Uploaded.promise, bobAndCarolUploaded.promise, aliceDownloadedPeers.promise]);
  await flush();
  assert.equal(clips.A.ready[0], false, "Alice chunk 0 is still blocked");
  assert.equal(clips.B.ready.every(Boolean), true, "Bob finished uploading without waiting for Alice");
  assert.equal(clips.C.ready.every(Boolean), true, "Carol finished uploading without waiting for Alice");
  assert.equal(clips.B.progress.alice, 1, "Alice finished downloading Bob's clip while uploading her own");
  assert.equal(clips.C.progress.alice, 1, "Alice finished downloading Carol's clip while uploading her own");

  // Every seat used >= 2 parallel upload workers and measured both upload & download throughput.
  for (const [id, seat] of seats) {
    assert(seat.pool.handles.length >= 2, `${id} should spawn >= 2 parallel upload workers`);
    const rates = seat.meter.read();
    assert(rates.upload > 0, `${id} should report nonzero upload throughput`);
    assert(rates.download > 0, `${id} should report nonzero download throughput`);
  }

  // Release Alice's chunk 0 -> all 3 members reach 100% media readiness on all 3 clips with exact bytes.
  holdAlice0.resolve();
  await allReady.promise;
  for (const [id, seat] of seats) {
    for (const [clipId, expected] of Object.entries(payloads)) {
      if (ownerOf[clipId] === id) continue;
      const file = seat.cached.get(clipId);
      assert(file, `${id} missing cached file for ${clipId}`);
      assert.deepEqual(new Uint8Array(await file.arrayBuffer()), expected);
    }
  }
});

test("final chunk PUT is not aborted when completion snapshot revokes uploadFocus before HTTP 204 returns", async t => {
  const aborted = [];
  const uploaded = [];
  const holdFinal204 = Promise.withResolvers();
  const finalStarted = Promise.withResolvers();
  const pipeline = createUploadPipeline({
    async uploadChunk({clip, index, signal}) {
      if (index === 1) {
        finalStarted.resolve();
        await new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => {
            aborted.push(`${clip.id}:${index}`);
            reject(signal.reason);
          }, {once: true});
          holdFinal204.promise.then(resolve, reject);
        });
      }
    },
    onUploaded(id, index) { uploaded.push([id, index]); },
    onError(_id, error) { assert.fail(error); },
  });
  t.after(() => { holdFinal204.resolve(); return pipeline.close(); });

  pipeline.attachSource("c1", new File([new Uint8Array(8)], "final-race.mp4"));
  pipeline.update({
    clips: [{id: "c1", size: 8, chunkSize: 4, ready: [true, false]}],
    focus: "c1",
    parallel: [],
  });
  await finalStarted.promise;

  // Server commits final chunk 1, revokes uploadFocus, and broadcasts snapshot before HTTP 204 arrives.
  pipeline.update({
    clips: [{id: "c1", size: 8, chunkSize: 4, ready: [true, true]}],
    focus: "",
    parallel: [],
  });
  await flush();
  assert.deepEqual(aborted, [], "finishing PUT for a server-committed final chunk must not be aborted");

  holdFinal204.resolve();
  await flush();
  assert.deepEqual(uploaded, [["c1", 1]]);
});

test("upload client retires all idle workers once local clips finish uploading while keeping warm during rotation", {timeout: 5000}, async t => {
  const pool = createWorkerPool({
    byteFlushMs: 0,
    async uploadChunk() {},
  });
  const done = Promise.withResolvers();
  const client = createUploadClient({
    session: {room: "r-idle", token: "tok", member: "alice"},
    hardwareConcurrency: 8,
    createWorker: pool.createWorker,
    onUploaded() { done.resolve(); },
    onError: message => assert.fail(message),
  });
  t.after(() => client.close());

  client.attachSource("c1", new File([new Uint8Array(8)], "idle.mp4"));
  client.sync({
    members: [{id: "alice", online: true}, {id: "bob", online: true}],
    clips: [{id: "c1", uploader: "alice", size: 8, chunkSize: 4, ready: [false, true]}],
    uploadFocus: "c1",
    parallelUploads: [],
  }, true);
  await done.promise;
  assert.equal(pool.handles.length, 1);

  // Temporary focus rotation with remaining un-uploaded chunks keeps worker warm.
  client.sync({
    members: [{id: "alice", online: true}, {id: "bob", online: true}],
    clips: [{id: "c1", uploader: "alice", size: 8, chunkSize: 4, ready: [false, true]}],
    uploadFocus: "",
    parallelUploads: [],
  }, true);
  await flush();
  assert.equal(pool.handles[0].terminated, false);

  // Once all local clips are 100% ready on server, idle upload workers retire cleanly to 0.
  client.sync({
    members: [{id: "alice", online: true}, {id: "bob", online: true}],
    clips: [{id: "c1", uploader: "alice", size: 8, chunkSize: 4, ready: [true, true]}],
    uploadFocus: "",
    parallelUploads: [],
  }, true);
  while (!pool.handles[0].terminated) await flush();
  assert.equal(pool.handles[0].terminated, true);
});

test("upload client respects clip.sender, cloudPurged, cloudGen headers, and generation resets on restore", {timeout: 5000}, async t => {
  const requests = [];
  const gen1Done = Promise.withResolvers();
  const gen2Done = Promise.withResolvers();
  const pool = createWorkerPool({
    byteFlushMs: 0,
    async uploadChunk(url, {headers, signal}) {
      signal.throwIfAborted();
      requests.push({url, gen: headers["X-Clip-Generation"] ?? null});
    },
  });

  let uploadedCount = 0;
  const client = createUploadClient({
    session: {room: "r-gen", token: "tok", member: "alice"},
    hardwareConcurrency: 4,
    createWorker: pool.createWorker,
    onUploaded() {
      uploadedCount++;
      if (uploadedCount === 1) gen1Done.resolve();
      if (uploadedCount === 2) gen2Done.resolve();
    },
    onError: message => assert.fail(message),
  });
  t.after(() => client.close());

  client.attachSource("c1", new File([Uint8Array.of(1, 2, 3, 4)], "gen.mp4"));

  // Purged clip or clip owned by another restorer (bob) must NOT trigger PUTs from alice.
  client.sync({
    members: [{id: "alice", online: true}, {id: "bob", online: true}],
    clips: [{id: "c1", uploader: "alice", sender: "bob", cloudGen: 2, cloudPurged: false, size: 4, chunkSize: 4, ready: [false]}],
    uploadFocus: "c1",
  }, true);
  client.sync({
    members: [{id: "alice", online: true}, {id: "bob", online: true}],
    clips: [{id: "c1", uploader: "alice", sender: "alice", cloudGen: 1, cloudPurged: true, size: 4, chunkSize: 4, ready: [false]}],
    uploadFocus: "c1",
  }, true);
  await flush();
  assert.equal(requests.length, 0);

  // Generation 1 upload owned by alice sends X-Clip-Generation: 1.
  client.sync({
    members: [{id: "alice", online: true}],
    clips: [{id: "c1", uploader: "alice", sender: "alice", cloudGen: 1, cloudPurged: false, size: 4, chunkSize: 4, ready: [false]}],
    uploadFocus: "c1",
  }, true);
  await gen1Done.promise;
  assert.deepEqual(requests, [{url: "/api/rooms/r-gen/clips/c1/chunks/0", gen: "1"}]);

  // After purge + restore to generation 2, same attached file re-uploads chunk 0 with X-Clip-Generation: 2.
  client.sync({
    members: [{id: "alice", online: true}],
    clips: [{id: "c1", uploader: "alice", sender: "alice", cloudGen: 2, cloudPurged: false, size: 4, chunkSize: 4, ready: [false]}],
    uploadFocus: "c1",
  }, true);
  await gen2Done.promise;
  assert.deepEqual(requests, [
    {url: "/api/rooms/r-gen/clips/c1/chunks/0", gen: "1"},
    {url: "/api/rooms/r-gen/clips/c1/chunks/0", gen: "2"},
  ]);
});

test("upload client applies rate limit cap, pause/resume, and stops retrying on fatal HTTP status", {timeout: 5000}, async t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const seen = [];
  const holdChunk0 = Promise.withResolvers();
  const chunk0Started = Promise.withResolvers();
  const resumedDone = Promise.withResolvers();
  const errors = [];
  let fatalMode = false;

  const pool = createWorkerPool({
    byteFlushMs: 0,
    async uploadChunk(url, {rateBytesPerSec, signal}) {
      const index = Number(url.split("/").at(-1));
      seen.push({index, rateBytesPerSec});
      if (fatalMode) {
        throw Object.assign(new Error("存储配额已满"), {status: 507});
      }
      if (index === 0 && seen.length === 1) {
        chunk0Started.resolve();
        await new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {once: true});
          holdChunk0.promise.then(resolve, reject);
        });
      }
    },
  });

  const client = createUploadClient({
    session: {room: "r-rate", token: "tok", member: "alice"},
    hardwareConcurrency: 8,
    createWorker: pool.createWorker,
    onUploaded(_id, index) {
      if (index === 1) resumedDone.resolve();
    },
    onError(message, id, error, attempt) {
      errors.push({message, id, status: error?.status, attempt});
      if (error?.status === 507) return false;
    },
  });
  t.after(() => { holdChunk0.resolve(); return client.close(); });

  // Rate limit caps worker concurrency to 1 and forwards rateBytesPerSec.
  client.setRateControl({bytesPerSec: 1048576, paused: false});
  client.attachSource("c1", new File([new Uint8Array(8)], "rate.mp4"));
  const snap = {
    members: [{id: "alice", online: true}, {id: "bob", online: true}, {id: "carol", online: true}],
    clips: [{id: "c1", uploader: "alice", sender: "alice", size: 8, chunkSize: 4, ready: [false, false]}],
    uploadFocus: "c1",
  };
  client.sync(snap, true);
  await chunk0Started.promise;
  await flush();
  assert.equal(pool.handles.length, 1);
  assert.deepEqual(seen, [{index: 0, rateBytesPerSec: 1048576}]);

  // Pausing upload aborts in-flight chunk 0 and retires idle worker.
  client.setRateControl({bytesPerSec: 1048576, paused: true});
  while (!pool.handles[0].terminated) await flush();

  // Resuming upload completes both chunks sequentially with the configured rate.
  client.setRateControl({bytesPerSec: 2097152, paused: false});
  await resumedDone.promise;
  assert(seen.some(item => item.index === 1 && item.rateBytesPerSec === 2097152));

  // Fatal HTTP 507 propagates status through worker and halts retries when onError returns false.
  fatalMode = true;
  client.attachSource("c2", new File([new Uint8Array(4)], "full.mp4"));
  client.sync({
    members: [{id: "alice", online: true}],
    clips: [{id: "c2", uploader: "alice", sender: "alice", size: 4, chunkSize: 4, ready: [false]}],
    uploadFocus: "c2",
  }, true);
  while (errors.length < 1) await flush();
  assert.deepEqual(errors, [{message: "存储配额已满", id: "c2", status: 507, attempt: 1}]);
  const callsAfterFatal = seen.length;
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(seen.length, callsAfterFatal);
});

test("download pipeline combines HTTP/1.1 budget concurrency and user rate-control concurrency with Math.min", async t => {
  const started = [];
  const pending = new Map();
  const pipeline = createDownloadPipeline({
    store: {
      async open(clip) {
        return {
          ready: clip.ready.map(() => false),
          async write() {},
          async file() { return new Blob(); },
          async close() {},
        };
      },
      async remove() {},
    },
    async fetchChunk(_clip, index, signal) {
      started.push(index);
      const gate = Promise.withResolvers();
      pending.set(index, gate);
      signal.addEventListener("abort", () => gate.reject(signal.reason), {once: true});
      await gate.promise;
      return new Response(new Uint8Array(4)).body;
    },
    onProgress() {},
    onFile() {},
    onError: (_id, error) => assert.fail(error),
  });
  t.after(() => pipeline.close());

  // User sets rate limit (concurrency=1), then state update sends budget concurrency=4 -> effective limit stays 1.
  pipeline.setRateControl({concurrency: 1, pauseAutoDownload: false, manualIds: []});
  pipeline.setConcurrency(4);
  pipeline.update(
    [{id: "c1", name: "a.mp4", size: 16, chunkSize: 4, ready: [true, true, true, true], route: "relay"}],
    new Set(),
    {active: "c1", focus: "c1", parallel: []},
  );
  while (started.length < 1) await flush();
  await flush();
  assert.deepEqual(started, [0]);

  // Clearing rate limit while upload budget caps downloads at 3 raises effective limit to 3 (not 4).
  pipeline.setConcurrency(3);
  pipeline.setRateControl({concurrency: 4, pauseAutoDownload: false, manualIds: []});
  await flush();
  assert.deepEqual(started, [0, 1, 2]);

  // Releasing upload budget back to 4 allows chunk 3 immediately.
  pipeline.setConcurrency(4);
  await flush();
  assert.deepEqual(started, [0, 1, 2, 3]);
});
