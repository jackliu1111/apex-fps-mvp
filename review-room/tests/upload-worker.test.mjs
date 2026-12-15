import assert from "node:assert/strict";
import {test} from "node:test";
import {MessageChannel} from "node:worker_threads";
import {createDownloadPipeline} from "../web/transfer.mjs";
import {createTrafficMeter} from "../web/transfer-network.mjs";
import {bindUploadWorker, createUploadPipeline} from "../web/upload-pipeline.mjs";
import {createUploadClient} from "../web/upload-client.mjs";

const flush = () => new Promise(resolve => setImmediate(resolve));

function createChannelWorker({uploadChunk, concurrency, byteFlushMs, now} = {}) {
  const {port1, port2} = new MessageChannel();
  const posted = [];
  let terminated = false;
  bindUploadWorker(port2, {uploadChunk, concurrency, byteFlushMs, now});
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

test("upload client runs chunked uploads across the worker message boundary and ignores unrelated room updates", async () => {
  const requests = [];
  const bytes = [];
  const uploaded = [];
  const done = Promise.withResolvers();
  const handle = createChannelWorker({
    byteFlushMs: 0,
    async uploadChunk(url, {headers, body, signal, onBytes}) {
      signal.throwIfAborted();
      const data = [...new Uint8Array(await body.arrayBuffer())];
      requests.push({url, auth: headers.Authorization, data});
      onBytes(data.length);
    },
  });
  const client = createUploadClient({
    session: {room: "room-42", token: "secret-tok", pass: "must-not-leak"},
    createWorker: () => handle.worker,
    onBytes: n => bytes.push(n),
    onUploaded(id, index) {
      uploaded.push([id, index]);
      if (uploaded.length === 2) done.resolve();
    },
    onError(message) { assert.fail(message); },
  });

  // View-only room updates before attaching any file never spawn a worker.
  client.sync({
    clips: [{id: "peer-clip", size: 8, chunkSize: 4, ready: [true, false]}],
    uploadFocus: "peer-clip",
    downloadFocus: "peer-clip",
  }, true);
  assert.equal(handle.posted.length, 0);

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

  // Unrelated teammate progress / downloadFocus changes must not post to the upload worker.
  const postedBefore = handle.posted.length;
  client.sync({
    ...snapshot,
    clips: [
      snapshot.clips[0],
      {id: "peer-clip", size: 8, chunkSize: 4, ready: [true, true]},
    ],
    downloadFocus: "",
  }, true);
  assert.equal(handle.posted.length, postedBefore);

  // Worker init must carry only room/token, never room passphrase.
  assert.deepEqual(handle.posted[0], {type: "init", session: {room: "room-42", token: "secret-tok"}});
  assert.deepEqual(requests, [
    {url: "/api/rooms/room-42/clips/own/chunks/0", auth: "Bearer secret-tok", data: [10, 20, 30, 40]},
    {url: "/api/rooms/room-42/clips/own/chunks/1", auth: "Bearer secret-tok", data: [50, 60]},
  ]);
  assert.deepEqual(uploaded, [["own", 0], ["own", 1]]);
  assert.equal(bytes.reduce((sum, n) => sum + n, 0), 6);

  await client.close();
  assert.equal(handle.terminated, true);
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

  const handle = createChannelWorker({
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
    createWorker: () => handle.worker,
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

test("upload client reconnect syncs updated server bitmap before resuming and aborts cleanly on close", async () => {
  const started = [];
  const aborted = [];
  const uploaded = [];
  const holdChunk0 = Promise.withResolvers();
  const chunk0Started = Promise.withResolvers();
  const resumedDone = Promise.withResolvers();
  const errors = [];

  const handle = createChannelWorker({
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
    createWorker: () => handle.worker,
    onUploaded(_id, index) {
      uploaded.push(index);
      if (index === 1) resumedDone.resolve();
    },
    onError: message => errors.push(message),
  });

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
  handle.worker.onerror(new Event("error"));
  assert.deepEqual(errors, ["无法启动后台上传线程"]);

  holdChunk0.resolve();
  await client.close();
  assert.equal(handle.terminated, true);
});
