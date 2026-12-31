import test from 'node:test';
import assert from 'node:assert/strict';

function installFakeWorker(context, behavior) {
  const prevWorker = globalThis.Worker;
  const instances = [];
  class FakeWorker {
    constructor(url, options) {
      this.url = url;
      this.options = options;
      this.messages = [];
      this.terminated = false;
      this.index = instances.length;
      instances.push(this);
    }
    postMessage(msg, transfer) {
      this.messages.push({ msg, transfer });
      behavior?.(this, msg, transfer);
    }
    terminate() {
      this.terminated = true;
    }
  }
  globalThis.Worker = FakeWorker;
  context.after(() => {
    if (prevWorker !== undefined) globalThis.Worker = prevWorker;
    else delete globalThis.Worker;
  });
  return instances;
}

test('transient init failure terminates broken worker and recovers cleanly on next call', async (context) => {
  const extractor = await import('../aim-review-extractor.mjs');
  assert.equal(typeof extractor.getAimDetectorClient, 'function');
  assert.equal(typeof extractor.disposeAimDetectorClient, 'function');
  context.after(() => extractor.disposeAimDetectorClient());

  const workers = installFakeWorker(context, (worker, msg) => {
    if (msg.type === 'init') {
      queueMicrotask(() => {
        if (worker.index === 0) {
          worker.onmessage?.({ data: { type: 'error', id: msg.id, message: 'transient fetch failure' } });
        } else {
          worker.onmessage?.({ data: { type: 'ready', id: msg.id, manifest: { inputSize: 640 } } });
        }
      });
    }
  });

  const first = extractor.getAimDetectorClient();
  assert.ok(first);
  await assert.rejects(() => first.init(), /transient fetch failure/);
  assert.equal(workers[0].terminated, true);

  // Next call must spawn a fresh worker and succeed rather than staying poisoned
  const second = extractor.getAimDetectorClient();
  assert.ok(second);
  assert.notEqual(second, first);
  const ready = await second.init();
  assert.equal(ready.type, 'ready');
  assert.equal(workers.length, 2);
});

test('worker onerror and onmessageerror reject pending requests, terminate worker, and allow retry', async (context) => {
  const extractor = await import('../aim-review-extractor.mjs');
  context.after(() => extractor.disposeAimDetectorClient());

  const workers = installFakeWorker(context, (worker, msg) => {
    if (msg.type === 'init') {
      queueMicrotask(() => worker.onmessage?.({ data: { type: 'ready', id: msg.id } }));
    } else if (msg.type === 'detect' && worker.index === 2) {
      queueMicrotask(() => worker.onmessage?.({ data: { type: 'result', id: msg.id, detections: [] } }));
    }
  });

  // 1) worker.onmessageerror rejects pending detect and cleans up
  const c1 = extractor.getAimDetectorClient();
  await c1.init();
  assert.equal(typeof workers[0].onmessageerror, 'function');
  const p1 = c1.detect(new ArrayBuffer(16), {}, 640);
  workers[0].onmessageerror({});
  await assert.rejects(() => p1);
  assert.equal(workers[0].terminated, true);

  // 2) worker.onerror rejects pending detect and cleans up
  const c2 = extractor.getAimDetectorClient();
  assert.ok(c2);
  await c2.init();
  const p2 = c2.detect(new ArrayBuffer(16), {}, 640);
  workers[1].onerror({ message: 'wasm OOM' });
  await assert.rejects(() => p2, /wasm OOM/);
  assert.equal(workers[1].terminated, true);

  // 3) Third call spawns a healthy fresh worker
  const c3 = extractor.getAimDetectorClient();
  assert.ok(c3);
  await c3.init();
  const res = await c3.detect(new ArrayBuffer(16), {}, 640);
  assert.deepEqual(res.detections, []);
  assert.equal(workers.length, 3);
});

test('disposeAimDetectorClient posts dispose, rejects pending calls, terminates worker, and allows fresh respawn', async (context) => {
  const extractor = await import('../aim-review-extractor.mjs');
  context.after(() => extractor.disposeAimDetectorClient());

  const workers = installFakeWorker(context, (worker, msg) => {
    if (msg.type === 'init') {
      queueMicrotask(() => worker.onmessage?.({ data: { type: 'ready', id: msg.id } }));
    }
  });

  const c1 = extractor.getAimDetectorClient();
  await c1.init();
  const pendingDetect = c1.detect(new ArrayBuffer(16), {}, 640);

  extractor.disposeAimDetectorClient();

  await assert.rejects(() => pendingDetect, (err) => err?.name === 'AbortError');
  assert.ok(workers[0].messages.some(({ msg }) => msg.type === 'dispose'));
  assert.equal(workers[0].terminated, true);

  const c2 = extractor.getAimDetectorClient();
  assert.ok(c2);
  assert.notEqual(c2, c1);
  await c2.init();
  assert.equal(workers.length, 2);
});

test('aim-review-modal disposes detector worker on close and on pagehide after aborting extraction', async (context) => {
  const extractor = await import('../aim-review-extractor.mjs');
  const { createAimReviewModal } = await import('../aim-review-modal.mjs');
  context.after(() => extractor.disposeAimDetectorClient());

  const workers = installFakeWorker(context, (worker, msg) => {
    if (msg.type === 'init') {
      queueMicrotask(() => worker.onmessage?.({ data: { type: 'ready', id: msg.id } }));
    }
  });

  const prevWindow = globalThis.window;
  const listeners = new Map();
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 720,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (list) listeners.set(type, list.filter((x) => x !== fn));
    },
  };
  context.after(() => {
    if (prevWindow !== undefined) globalThis.window = prevWindow;
    else delete globalThis.window;
  });

  const ctx2d = { clearRect() {} };
  const stageCanvas = {
    width: 640,
    height: 360,
    dataset: {},
    parentElement: { style: {} },
    getContext: () => ctx2d,
    addEventListener() {},
    removeEventListener() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 360 }),
  };
  const root = {
    dataset: { size: 'compact' },
    style: {},
    hidden: true,
    classList: { add() {}, remove() {}, toggle() {} },
    querySelector(sel) {
      if (sel === '[data-aim-stage-canvas]') return stageCanvas;
      return null;
    },
    querySelectorAll: () => [],
  };

  let resolveTrack;
  const pendingTrack = new Promise((r) => { resolveTrack = r; });
  const MB = {
    ALL_FORMATS: [],
    BlobSource: class { constructor(f) { this.f = f; } },
    Input: class {
      async getPrimaryVideoTrack() { return pendingTrack; }
      dispose() {}
    },
  };

  const modal = createAimReviewModal({ root, MB });
  // Trigger open() which creates the detector worker and starts extraction
  const openPromise = modal.open({
    file: new Blob([new Uint8Array(16)]),
    start: 0,
    end: 2,
    sourceName: 'clip.mp4',
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(workers.length, 1);
  assert.equal(workers[0].terminated, false);

  // Closing the modal must abort extraction, then dispose and terminate the worker
  modal.close();
  resolveTrack({ canDecode: async () => false });
  await openPromise;
  assert.ok(workers[0].messages.some(({ msg }) => msg.type === 'dispose'));
  assert.equal(workers[0].terminated, true);

  // Re-open / spawn a fresh worker, then fire pagehide -> must also dispose
  const c2 = extractor.getAimDetectorClient();
  await c2.init();
  assert.equal(workers.length, 2);
  assert.equal(workers[1].terminated, false);
  const pagehideHandlers = listeners.get('pagehide') || [];
  assert.ok(pagehideHandlers.length > 0, 'aim-review-modal must listen to pagehide');
  for (const fn of pagehideHandlers) fn({ persisted: false });
  assert.ok(workers[1].messages.some(({ msg }) => msg.type === 'dispose'));
  assert.equal(workers[1].terminated, true);
});
