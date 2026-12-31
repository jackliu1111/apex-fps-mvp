import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveReviewRoomOrigin, reviewRoomUrl, parseRoomInvitation } from '../review-room-links.mjs';
import { createUploadStager, computeFileFingerprint } from '../room-upload-staging.mjs';
import { createRoomUploadQueue } from '../room-upload-queue.mjs';
import { loadRateControl, saveRateControl, rateControlBadge, normalizeRateMBps } from '../../review-room/web/rate-control.mjs';

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function makeFakeDir() {
  const files = new Map();
  return {
    files,
    async getFileHandle(name, { create } = {}) {
      if (!files.has(name)) {
        if (!create) throw Object.assign(new Error('not found'), { name: 'NotFoundError' });
        files.set(name, { bytes: new Uint8Array(), lastModified: Date.now() });
      }
      return {
        async getFile() {
          const entry = files.get(name);
          const blob = new Blob([entry.bytes], { type: 'video/mp4' });
          return Object.assign(blob, { name, lastModified: entry.lastModified });
        },
      };
    },
    async removeEntry(name) {
      files.delete(name);
    },
  };
}

test('resolveReviewRoomOrigin & parseRoomInvitation handle loopback override, prod safety, and Chinese invite text', async () => {
  const { roomBasePath } = await import('../review-room-links.mjs');
  assert.equal(typeof roomBasePath, 'function');
  assert.equal(roomBasePath('https://112.126.89.38'), '/review/');
  assert.equal(roomBasePath('https://review.fpslocalcut.top'), '/');
  assert.equal(roomBasePath('http://127.0.0.1:18811'), '/');

  assert.equal(resolveReviewRoomOrigin('www.fpslocalcut.top', '?reviewRoomOrigin=http://127.0.0.1:9999'), 'https://review.fpslocalcut.top');
  assert.equal(resolveReviewRoomOrigin('112.126.89.38', ''), 'https://112.126.89.38');
  assert.equal(reviewRoomUrl('112.126.89.38', 'create', ''), 'https://112.126.89.38/review/');
  assert.equal(reviewRoomUrl('112.126.89.38', 'join', ''), 'https://112.126.89.38/review/?join=1');
  assert.equal(resolveReviewRoomOrigin('127.0.0.1', ''), 'http://127.0.0.1:18811');
  assert.equal(resolveReviewRoomOrigin('127.0.0.1', '?reviewRoomOrigin=http://127.0.0.1:18821'), 'http://127.0.0.1:18821');
  assert.equal(resolveReviewRoomOrigin('localhost', '?reviewRoomOrigin=https://evil.example.com'), 'http://127.0.0.1:18811');
  assert.equal(reviewRoomUrl('127.0.0.1', 'join', '?reviewRoomOrigin=http://127.0.0.1:18821'), 'http://127.0.0.1:18821/?join=1');

  const parsed = parseRoomInvitation('https://review.fpslocalcut.top/?room=AbCdEf123456\n房间口令：X9kP2mQ7', 'https://review.fpslocalcut.top');
  assert.deepEqual(parsed, {
    room: 'AbCdEf123456',
    origin: 'https://review.fpslocalcut.top',
    link: 'https://review.fpslocalcut.top/?room=AbCdEf123456',
    pass: 'X9kP2mQ7',
  });
  assert.deepEqual(
    parseRoomInvitation('https://112.126.89.38/review/?room=AbCdEf123456\n房间口令：X9kP2mQ7', 'https://112.126.89.38'),
    {
      room: 'AbCdEf123456',
      origin: 'https://112.126.89.38',
      link: 'https://112.126.89.38/review/?room=AbCdEf123456',
      pass: 'X9kP2mQ7',
    },
  );
  assert.deepEqual(
    parseRoomInvitation('https://112.126.89.38/?room=AbCdEf123456', 'https://review.fpslocalcut.top'),
    {
      room: 'AbCdEf123456',
      origin: 'https://112.126.89.38',
      link: 'https://112.126.89.38/review/?room=AbCdEf123456',
      pass: '',
    },
  );
  assert.deepEqual(
    parseRoomInvitation('http://127.0.0.1:18811/review/?room=AbCdEf123456', 'http://127.0.0.1:18811'),
    {
      room: 'AbCdEf123456',
      origin: 'http://127.0.0.1:18811',
      link: 'http://127.0.0.1:18811/review/?room=AbCdEf123456',
      pass: '',
    },
  );
  assert.deepEqual(
    parseRoomInvitation('AbCdEf123456', 'https://112.126.89.38'),
    {
      room: 'AbCdEf123456',
      origin: 'https://112.126.89.38',
      link: 'https://112.126.89.38/review/?room=AbCdEf123456',
      pass: '',
    },
  );
  assert.equal(parseRoomInvitation('https://evil.example.com/?room=AbCdEf123456', 'https://review.fpslocalcut.top'), null);
});

test('createUploadStager prefers saved disk clip, then OPFS cache, and computes 64-hex SHA-256 fingerprint', async () => {
  const dir = makeFakeDir();
  let convertCalls = 0;
  let diskClip = null;

  const stager = createUploadStager({
    findSavedClip: async () => diskClip,
    getStagingDirectory: async () => ({ directoryHandle: dir, dispose: async () => {} }),
    probe: async (file, fallback) => ({
      name: fallback.name || file.name,
      size: file.size,
      duration: fallback.duration || 5,
      width: 1920,
      height: 1080,
    }),
    convert: async ({ clip }) => {
      convertCalls++;
      const name = `staged-${clip.id}.mp4`;
      const payload = new Uint8Array(64).fill(convertCalls);
      dir.files.set(name, { bytes: payload, lastModified: 1000 + convertCalls });
      const fileHandle = await dir.getFileHandle(name);
      return { name, artifact: { fileHandle, size: payload.byteLength, lastModified: 1000 + convertCalls }, measuredDuration: clip.end - clip.start };
    },
  });

  const sourceFile = new Blob([new Uint8Array(16)]);
  const batch = { sourceId: 'src-1', audio: { trackIndex: 0 }, output: { format: 'mp4', width: 1920, height: 1080 } };
  const clip = { id: 'c1', start: 2, end: 7 };

  // 1st call encodes to OPFS
  const first = await stager.stage({ batch, clip, source: { file: sourceFile, origin: 0 } });
  assert.equal(first.reused, false);
  assert.equal(convertCalls, 1);
  assert.match(first.fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(first.fingerprint, await computeFileFingerprint(first.file));

  // 2nd call hits OPFS cache without re-encoding
  const second = await stager.stage({ batch, clip, source: { file: sourceFile, origin: 0 } });
  assert.equal(second.reused, 'opfs');
  assert.equal(convertCalls, 1);

  // When a saved disk clip exists, disk reuse takes priority
  const diskBytes = new Uint8Array(128).fill(9);
  diskClip = { file: Object.assign(new Blob([diskBytes]), { name: 'saved.mp4', lastModified: 5555 }), name: 'saved.mp4', measuredDuration: 5 };
  const third = await stager.stage({ batch, clip, source: { file: sourceFile, origin: 0 } });
  assert.equal(third.reused, 'disk');
  assert.equal(third.file.size, 128);
  assert.equal(convertCalls, 1);

  await stager.dispose();
});

test('createRoomUploadQueue runs encode and upload in parallel pipeline, supports cancel/delete and unclaimed room guard', async () => {
  const events = [];
  let releaseUpload1;
  const upload1Started = new Promise((resolve) => {
    events.push('init');
    releaseUpload1 = resolve;
  });
  let finishUpload1;
  const upload1Gate = new Promise((resolve) => { finishUpload1 = resolve; });
  const deletedRemoteIds = [];

  const stager = {
    async stage({ clip }) {
      events.push(`encode-start:${clip.id}`);
      await new Promise((r) => setTimeout(r, 15));
      events.push(`encode-end:${clip.id}`);
      const bytes = new Uint8Array(32).fill(1);
      return {
        file: new Blob([bytes]),
        name: `${clip.id}.mp4`,
        metadata: { name: `${clip.id}.mp4`, size: 32, duration: 4, width: 1280, height: 720 },
        fingerprint: 'a'.repeat(64),
        reused: false,
      };
    },
    async dispose() {},
  };

  let clipCounter = 0;
  const queue = createRoomUploadQueue({
    stager,
    createRoom: async () => ({
      room: 'room12345678',
      invite: '/?room=room12345678',
      pass: 'PASS1234',
      token: 'tok',
      member: 'ing1',
      handoff: 'hcode',
      handoffUrl: '/?room=room12345678#handoff=hcode',
    }),
    connectIngest: () => ({
      isClosed: false,
      ensureConnected: async () => {},
      registerClip: async (meta) => ({ id: `remote-${++clipCounter}`, ready: [false], chunkSize: 4 * 1024 * 1024, ...meta }),
      uploadClipFile: async ({ clip, signal, onProgress }) => {
        events.push(`upload-start:${clip.id}`);
        onProgress(0.5);
        if (clip.id === 'remote-1') {
          releaseUpload1();
          await upload1Gate;
        } else {
          await new Promise((_, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        }
        onProgress(1);
        events.push(`upload-end:${clip.id}`);
      },
      deleteClip: (id) => deletedRemoteIds.push(id),
      close: async () => {},
    }),
  });

  await queue.bindRoom({ mode: 'create', origin: 'http://127.0.0.1:18811', nickname: 'Alice' });
  assert.equal(queue.hasActiveWork(), true, 'unclaimed created room must trigger beforeunload guard');

  const batch = { sourceId: 's1', output: { format: 'mp4' } };
  const [id1, id2] = queue.enqueue({
    batch,
    clips: [{ id: 'c1', start: 0, end: 4 }, { id: 'c2', start: 5, end: 9 }],
    source: { file: { name: 'match.mp4' }, origin: 0 },
  });

  await upload1Started;
  // Wait briefly for Clip 2 to finish encoding while Clip 1 is still uploading!
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(events.includes('encode-end:c2'), 'clip 2 must finish encoding while clip 1 is still uploading');
  assert.ok(!events.includes('upload-end:remote-1'), 'clip 1 should still be uploading');

  // Finish Clip 1; Clip 2 starts uploading, then cancel Clip 2 -> must delete partial remote-2
  finishUpload1();
  await new Promise((r) => setTimeout(r, 30));
  queue.cancel(id2);
  await new Promise((r) => setTimeout(r, 20));

  const snap = queue.snapshot();
  assert.equal(snap.tasks.find((t) => t.id === id1).status, 'completed');
  assert.equal(snap.tasks.find((t) => t.id === id2).status, 'cancelled');
  assert.deepEqual(deletedRemoteIds, ['remote-2']);

  // Completed clip cannot be cancelled
  queue.cancel(id1);
  assert.equal(queue.snapshot().tasks.find((t) => t.id === id1).status, 'completed');

  queue.markHandoffOpened();
  assert.equal(queue.hasActiveWork(), false);
  await queue.dispose();
});

test('review-room rate-control normalizes, persists, and formats badges', () => {
  const store = makeMemoryStorage();
  assert.equal(normalizeRateMBps(-5), 0);
  assert.equal(normalizeRateMBps(0.1), 0.25);
  assert.equal(normalizeRateMBps(500), 200);

  saveRateControl({ downloadRateMBps: 5, pauseAutoDownload: false, uploadRateMBps: 2, pauseUpload: false }, store);
  const loaded = loadRateControl(store);
  assert.deepEqual(loaded, { downloadRateMBps: 5, pauseAutoDownload: false, uploadRateMBps: 2, pauseUpload: false });
  assert.equal(rateControlBadge(loaded), '↓5MB/s · ↑2MB/s');
  assert.equal(rateControlBadge({ ...loaded, pauseAutoDownload: true, pauseUpload: true }), '暂停自动下载 · 暂停上传');
});

test('paused jobs, repeated retries and restore stay bound to the original ingest', async () => {
  const calls = [];
  const q = createRoomUploadQueue({
    stager: {stage: async () => ({metadata:{}, fingerprint:'a'.repeat(64)})},
    joinIngest: async (_,room) => ({room,invite:'/',token:room}),
    connectIngest: ({token}) => ({
      ensureConnected: async () => {}, close: async () => {},
      registerClip: async ({operationId}) => { calls.push([token,operationId]); return {id:'original'}; },
      restoreClip: async () => { throw Object.assign(new Error('deleted'), {status:404}); },
      uploadClipFile: async () => { if(calls.length===1) throw new Error('offline'); },
    }),
  });
  const bind = room => q.bindRoom({room,origin:'http://localhost',nickname:'sender'});
  const tick = () => new Promise(resolve => setImmediate(resolve));
  await bind('A');
  q.setPaused(true);
  const [id] = q.enqueue({batch:{},clips:[{id:'1',start:0,end:1}]});
  await bind('B');
  q.setPaused(false);
  await tick();
  q.retry(id);
  q.retry(id);
  await tick();
  assert.ok(calls[0][1]);
  assert.deepEqual(calls,[['A',calls[0][1]],['A',calls[0][1]]]);
  q.reupload(id);
  await tick();
  assert.equal(q.snapshot().tasks[0].status,'failed');
  assert.equal(calls.length,2);
  await q.dispose();
});

test('OPFS staging pins readers and removes a failed fingerprint artifact', async () => {
  const dir=makeFakeDir();
  let fail=false;
  const stager=createUploadStager({
    getStagingDirectory:async()=>({directoryHandle:dir}),
    convert:async({index})=>{
      const name=index+'.mp4';
      dir.files.set(name,{bytes:new Uint8Array(10),lastModified:index});
      return {name,artifact:{fileHandle:await dir.getFileHandle(name)}};
    },
    probe:async()=>({}),
    fingerprint:async()=>{if(fail)throw Error('digest');return 'f'.repeat(64);},
  });
  const run=index=>stager.stage({index,clip:{start:index,end:index+1},source:{},batch:{}});
  const first=await run(0);
  for(let i=1;i<=16;i++) (await run(i)).release?.();
  assert.ok(dir.files.has('0.mp4'));
  first.release();
  fail=true;
  await assert.rejects(run(18),/digest/);
  assert.ok(!dir.files.has('18.mp4'));
});

test('one already-staged task survives cancel and immediate repeated retry exactly once', async () => {
  const gate=Promise.withResolvers();
  const uploads=[];
  const registrations=[];
  const queue=createRoomUploadQueue({
    stager:{stage:async({clip})=>({metadata:{name:clip.id}})},
    joinIngest:async()=>({invite:'/',room:'A'}),
    connectIngest:()=>({
      ensureConnected:async()=>{},
      registerClip:async metadata=>{
        registrations.push(metadata);
        return {id:metadata.name};
      },
      uploadClipFile:async({clip})=>{uploads.push(clip.id);if(clip.id==='one')await gate.promise;},
      close:async()=>{},
    }),
  });
  await queue.bindRoom({origin:'http://localhost',room:'A',nickname:'sender'});
  const [,second]=queue.enqueue({batch:{},clips:['one','two'].map(id=>({id,start:0,end:2}))});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(queue.snapshot().tasks[1].encodeProgress,1);
  queue.cancel(second);
  queue.retry(second);
  queue.retry(second);
  gate.resolve();
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(uploads,['one','two']);
  queue.enqueue({batch:{},clips:[{id:'three',start:0,end:2}]});
  await new Promise(resolve=>setImmediate(resolve));
  const [first,secondFile,anotherSelection] = registrations;
  assert.ok(first.uploadBatch);
  assert.equal(first.uploadBatch,secondFile.uploadBatch);
  assert.notEqual(first.operationId,secondFile.operationId);
  assert.notEqual(first.uploadBatch,anotherSelection.uploadBatch);
  await queue.dispose();
});

test('grant wait exits on deletion, eviction, generation change or terminal socket close', async () => {
  const {createIngestConnection}=await import('../room-upload-client.mjs');
  for(const cause of ['delete','purge','replace',4000,4001,4004]){
    let socket;
    class Socket {
      constructor(){socket=this;}
      close(){}
      send(){}
      readyState=1;
    }
    const conn=createIngestConnection({origin:'http://localhost',room:'A',WebSocketImpl:Socket});
    const clip={id:'original',ready:[false],cloudGen:1};
    const publish=clips=>socket.onmessage({data:JSON.stringify({members:[],clips})});
    publish([clip]);
    const work=conn.uploadClipFile({clip,file:new Blob(['x']),signal:AbortSignal.timeout(1000)});
    if(typeof cause==='number') socket.onclose({code:cause});
    else publish(cause==='delete'?[]:[{...clip,cloudPurged:cause==='purge',cloudGen:cause==='replace'?2:1}]);
    await assert.rejects(work,/销毁|失效|已删除|已变更/);
    await conn.close();
  }
});

test('room-upload-queue preserves /review/ on single-origin invite and handoff URLs without double prefixing', async () => {
  const mkQueue = (invite, handoffUrl) => createRoomUploadQueue({
    stager: { stage: async () => ({}), dispose: async () => {} },
    createRoom: async () => ({
      room: 'room12345678',
      invite,
      pass: 'PASS1234',
      token: 'tok',
      member: 'ing1',
      handoffUrl,
    }),
    connectIngest: () => ({ isClosed: false, close: async () => {} }),
  });

  const q1 = mkQueue('/?room=room12345678', '/?room=room12345678#handoff=hcode');
  const t1 = await q1.bindRoom({ mode: 'create', origin: 'https://112.126.89.38', nickname: 'Alice' });
  assert.equal(t1.inviteUrl, 'https://112.126.89.38/review/?room=room12345678');
  assert.match(t1.openUrl, /^https:\/\/112\.126\.89\.38\/review\/\?room=room12345678#handoff=hcode&attempt=/);
  await q1.dispose();

  const q2 = mkQueue('/review/?room=room12345678', '/review/?room=room12345678#handoff=hcode');
  const t2 = await q2.bindRoom({ mode: 'create', origin: 'https://112.126.89.38', nickname: 'Alice' });
  assert.equal(t2.inviteUrl, 'https://112.126.89.38/review/?room=room12345678');
  assert.doesNotMatch(t2.inviteUrl, /\/review\/review\//);
  assert.match(t2.openUrl, /^https:\/\/112\.126\.89\.38\/review\/\?room=room12345678#handoff=hcode&attempt=/);
  assert.doesNotMatch(t2.openUrl, /\/review\/review\//);
  await q2.dispose();
});

test('room-upload-queue stores create-key in sessionStorage only, clears legacy localStorage, and keeps rate in localStorage', async (context) => {
  const prevLocal = globalThis.localStorage;
  const prevSession = globalThis.sessionStorage;
  const local = makeMemoryStorage();
  const session = makeMemoryStorage();
  globalThis.localStorage = local;
  globalThis.sessionStorage = session;
  context.after(() => {
    if (prevLocal !== undefined) globalThis.localStorage = prevLocal;
    else delete globalThis.localStorage;
    if (prevSession !== undefined) globalThis.sessionStorage = prevSession;
    else delete globalThis.sessionStorage;
  });

  local.setItem('review-room.create-key', 'legacy-plain-secret');
  const queue = createRoomUploadQueue({
    stager: { stage: async () => ({}), dispose: async () => {} },
    createRoom: async () => ({
      room: 'room12345678',
      invite: '/?room=room12345678',
      pass: 'PASS1234',
      token: 'tok',
      member: 'ing1',
    }),
    connectIngest: () => ({ isClosed: false, close: async () => {} }),
  });

  // Reading savedCreateKey must wipe legacy localStorage secret and never expose it
  assert.equal(queue.savedCreateKey, '');
  assert.equal(local.getItem('review-room.create-key'), null);

  // Writing a create key persists only to sessionStorage and clears any legacy localStorage key
  local.setItem('review-room.create-key', 'stale-local-secret');
  await queue.bindRoom({ mode: 'create', origin: 'http://127.0.0.1:18811', nickname: 'Alice', key: 'fresh-session-key' });
  assert.equal(session.getItem('review-room.create-key'), 'fresh-session-key');
  assert.equal(local.getItem('review-room.create-key'), null);
  assert.equal(queue.savedCreateKey, 'fresh-session-key');

  // Upload rate remains persisted in localStorage
  queue.setRateMBps(5);
  assert.equal(local.getItem('apex-local-cut.room-upload-rate'), '5');
  assert.equal(session.getItem('apex-local-cut.room-upload-rate'), null);
  await queue.dispose();
});

test('WS reconnect replacing clipReady during waitUntil still updates live bitmap and advances progress', async (context) => {
  const { createIngestConnection } = await import('../room-upload-client.mjs');
  let socket;
  class Socket {
    constructor() { socket = this; }
    close() {}
    send() {}
    readyState = 1;
  }
  context.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));
  const conn = createIngestConnection({ origin: 'http://localhost', room: 'A', token: 't', WebSocketImpl: Socket });
  const clip = { id: 'c1', ready: [false, false], chunkSize: 4, cloudGen: 1 };
  const publish = (uploadFocus, ready) => socket.onmessage({
    data: JSON.stringify({ members: [], uploadFocus, clips: [{ ...clip, ready }] }),
  });

  // Initial snapshot with no grant so uploadClipFile enters waitUntil for chunk 0
  publish(null, [false, false]);
  const progress = [];
  const upload = conn.uploadClipFile({
    clip,
    file: new Blob([new Uint8Array(8)]),
    signal: AbortSignal.timeout(2000),
    onProgress: (p) => progress.push(p),
  });

  await new Promise((r) => setImmediate(r));
  // Simulate WS reconnect delivering a fresh full snapshot (replaces clipReady array!) with upload grant
  publish('c1', [false, false]);

  await upload;
  assert.equal(progress.at(-1), 1, `expected final progress 1, got ${JSON.stringify(progress)}`);
  assert.ok(progress.includes(0.5), `expected 0.5 after chunk 0, got ${JSON.stringify(progress)}`);
  await conn.close();
});

test('pausing longer than waitTimeoutMs during waitUntil does not throw TimeoutError and completes after resume', async (context) => {
  const { createIngestConnection } = await import('../room-upload-client.mjs');
  let socket;
  class Socket {
    constructor() { socket = this; }
    close() {}
    send() {}
    readyState = 1;
  }
  context.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));
  const conn = createIngestConnection({
    origin: 'http://localhost',
    room: 'A',
    token: 't',
    WebSocketImpl: Socket,
    waitTimeoutMs: 40,
  });
  const clip = { id: 'c1', ready: [false], chunkSize: 4, cloudGen: 1 };
  const publish = (uploadFocus) => socket.onmessage({
    data: JSON.stringify({ members: [], uploadFocus, clips: [clip] }),
  });
  publish(null);

  let paused = false;
  let resumeResolver = null;
  const waitUnpaused = (signal) => {
    if (!paused) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(signal.reason || new DOMException('aborted', 'AbortError'));
      resumeResolver = () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  };

  let lastProgress = 0;
  const upload = conn.uploadClipFile({
    clip,
    file: new Blob([new Uint8Array(4)]),
    signal: AbortSignal.timeout(2000),
    isPaused: () => paused,
    waitUnpaused,
    onProgress: (p) => { lastProgress = p; },
  });

  // Pause while waitUntil is actively awaiting the upload grant
  await new Promise((r) => setTimeout(r, 10));
  paused = true;
  // Stay paused well beyond waitTimeoutMs (40ms)
  await new Promise((r) => setTimeout(r, 85));
  paused = false;
  resumeResolver?.();

  // Grant arrives after resume
  await new Promise((r) => setTimeout(r, 10));
  publish('c1');
  await upload;
  assert.equal(lastProgress, 1);

  // Without pause, waiting beyond waitTimeoutMs still rejects with TimeoutError
  const clip2 = { id: 'c2', ready: [false], chunkSize: 4, cloudGen: 1 };
  socket.onmessage({ data: JSON.stringify({ members: [], uploadFocus: null, clips: [clip2] }) });
  await assert.rejects(
    conn.uploadClipFile({
      clip: clip2,
      file: new Blob([new Uint8Array(4)]),
      signal: AbortSignal.timeout(2000),
    }),
    (err) => err?.name === 'TimeoutError',
  );
  await conn.close();
});
