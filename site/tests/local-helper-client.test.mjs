import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  DEFAULT_STORAGE_KEY,
  normalizeHelperOrigin,
  parseHelperFragment,
  createLocalHelperClient,
  helperDownload,
  usePreviewDownload,
} from '../local-helper-client.mjs';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
  };
}

test('only local previews offer a matching build, only when the installer is present', async () => {
  const link = {href: helperDownload().url};
  const preview = {protocol: 'http:', hostname: '127.0.0.1'};
  let request;
  const fetchBuild = async (url, options) => {
    request = {url, options};
    return new Response(null, {headers: {'Content-Type': 'application/octet-stream', 'Content-Length': '721'}});
  };
  await usePreviewDownload(link, {protocol: 'https:', hostname: 'www.fpslocalcut.top'}, fetchBuild);
  assert.equal(request, undefined);
  await usePreviewDownload(link, preview, fetchBuild);
  assert.equal(request.options.method, 'HEAD');
  assert.equal(request.options.redirect, 'error');
  assert.equal(request.options.credentials, 'omit');
  assert.equal(link.href, request.url);
  assert.match(link.href, /^http:\/\/127\.0\.0\.1:8793\/_preview\/local-helper-v0\.7\.2\/Apex-Local-Helper-/);
  await usePreviewDownload(link, preview, async () => new Response(null, {status: 204}));
  assert.equal(link.href, helperDownload().url);
});

test('normalizeHelperOrigin allows loopback host:port only', () => {
  assert.equal(normalizeHelperOrigin('127.0.0.1:18794'), 'http://127.0.0.1:18794');
  assert.equal(normalizeHelperOrigin('http://localhost:18794'), 'http://localhost:18794');
  assert.equal(normalizeHelperOrigin('https://127.0.0.1:8443'), 'https://127.0.0.1:8443');

  for (const bad of [
    '',
    '127.0.0.1',
    'https://www.fpslocalcut.top',
    'http://192.168.1.8:18794',
    'http://user:pass@127.0.0.1:18794',
    'http://127.0.0.1:18794/path',
    'http://127.0.0.1:18794?x=1',
    'http://127.0.0.1:99999',
  ]) {
    assert.equal(normalizeHelperOrigin(bad), null, `should reject ${bad}`);
  }
});

test('parseHelperFragment extracts pairing info and preserves other hash params', () => {
  const parsed = parseHelperFragment('#handoff=abc123&helper_addr=127.0.0.1:18794&helper_token=tok_xyz&attempt=2');
  assert.equal(parsed.found, true);
  assert.equal(parsed.origin, 'http://127.0.0.1:18794');
  assert.equal(parsed.addr, '127.0.0.1:18794');
  assert.equal(parsed.token, 'tok_xyz');
  assert.equal(parsed.remainingHash, '#handoff=abc123&attempt=2');

  const evilAddr = parseHelperFragment('#helper_addr=https://evil.example:443&helper_token=tok');
  assert.equal(evilAddr.origin, null);
  assert.equal(evilAddr.token, 'tok');
  assert.equal(evilAddr.remainingHash, '');
});

test('client stays passive on init, scrubs fragment, and connects only on explicit call', async () => {
  const storage = createMemoryStorage();
  const replaced = [];
  let fetchCalls = 0;
  const locationObj = {
    protocol: 'https:',
    pathname: '/',
    search: '?room=AbCdEfGh12345678',
    hash: '#handoff=h1&helper_addr=127.0.0.1:18794&helper_token=secret1',
  };
  const historyObj = {
    replaceState: (_s, _t, url) => {
      replaced.push(url);
      const idx = url.indexOf('#');
      locationObj.hash = idx >= 0 ? url.slice(idx) : '';
    },
  };

  const client = createLocalHelperClient({
    storage,
    locationObj,
    historyObj,
    fetchImpl: async () => {
      fetchCalls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          scheme: 'A',
          version: '0.1.0',
          platform: 'windows',
          authenticated: true,
          capabilities: ['pair-health'],
          scopes: { watch: { configured: false } },
        }),
      };
    },
  });

  // Zero network calls on construction
  assert.equal(fetchCalls, 0);
  assert.equal(client.getState().status, 'paired_pending');
  assert.equal(client.getState().token, 'secret1');
  assert.deepEqual(replaced, ['/?room=AbCdEfGh12345678#handoff=h1']);
  assert.equal(locationObj.hash, '#handoff=h1');

  const connected = await client.connect();
  assert.equal(fetchCalls, 1);
  assert.equal(connected.status, 'connected');
  assert.equal(connected.version, '0.1.0');
  assert.equal(client.isConnected(), true);

  const afterDisconnect = client.disconnect();
  assert.equal(afterDisconnect.status, 'disconnected');
  assert.equal(afterDisconnect.token, '');
  assert.equal(client.isConnected(), false);
});

test('v0.7 keeps the loopback token in memory and pairs again at the remembered address', async () => {
  const storage = createMemoryStorage();
  const origin = 'http://127.0.0.1:18795';
  const address = '127.0.0.1:18795';
  const requests = [];
  const fetchImpl = async url => {
    requests.push(url);
    return Response.json({
      ok: true, authenticated: true, token: 'new-session', version: '0.7.0',
      capabilities: ['recording-watch', 'auto-upload'],
    });
  };
  const first = createLocalHelperClient({
    storage, fetchImpl,
    locationObj: { hash: '#helper_addr=' + address + '&helper_token=first-session' },
    historyObj: { replaceState() {} },
  });
  assert.equal(first.getState().token, 'first-session');
  assert.doesNotMatch(storage.getItem(DEFAULT_STORAGE_KEY) || '', /first-session/);
  assert.equal((await first.connect()).status, 'connected');
  assert.deepEqual(JSON.parse(storage.getItem(DEFAULT_STORAGE_KEY)), {origin, everConnected: true});
  const next = createLocalHelperClient({ storage, fetchImpl });
  assert.equal(next.hasPreviousConnection(), true);
  assert.equal(next.getState().token, '');
  assert.deepEqual(requests, [origin + '/local-api/health']);
  assert.equal((await next.autoConnect()).token, 'new-session');
  assert.equal(requests[1], origin + '/local-api/pair/auto');
  assert.deepEqual(JSON.parse(storage.getItem(DEFAULT_STORAGE_KEY)), {origin, everConnected: true});
});

test('client classifies HTTPS LNA failure, HTTP unreachable, auth_required, and origin rejection', async () => {
  const storage = createMemoryStorage();

  // HTTPS fetch failure -> lna_blocked_or_not_running
  const httpsClient = createLocalHelperClient({
    storage,
    locationObj: { protocol: 'https:', hash: '' },
    historyObj: { replaceState() {} },
    fetchImpl: async () => { throw new TypeError('Failed to fetch'); },
  });
  const lnaState = await httpsClient.connect({ addr: '127.0.0.1:18794', token: 'tok' });
  assert.equal(lnaState.status, 'error');
  assert.equal(lnaState.errorCode, 'lna_blocked_or_not_running');

  // HTTP fetch failure -> unreachable
  const httpClient = createLocalHelperClient({
    storage,
    locationObj: { protocol: 'http:', hash: '' },
    historyObj: { replaceState() {} },
    fetchImpl: async () => { throw new TypeError('Failed to fetch'); },
  });
  const unreachState = await httpClient.connect({ addr: '127.0.0.1:18794', token: 'tok' });
  assert.equal(unreachState.status, 'error');
  assert.equal(unreachState.errorCode, 'unreachable');

  // Reachable but unauthenticated -> auth_required
  const authClient = createLocalHelperClient({
    storage,
    locationObj: { protocol: 'https:', hash: '' },
    historyObj: { replaceState() {} },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, authenticated: false, version: '0.1.0', platform: 'windows' }),
    }),
  });
  const authState = await authClient.connect({ addr: '127.0.0.1:18794', token: '' });
  assert.equal(authState.status, 'auth_required');
  assert.equal(authState.errorCode, 'token_required');

  // Origin rejected -> origin_rejected
  const rejectClient = createLocalHelperClient({
    storage,
    locationObj: { protocol: 'https:', hash: '' },
    historyObj: { replaceState() {} },
    fetchImpl: async () => ({
      ok: false,
      status: 403,
      json: async () => ({ error: 'origin not allowed' }),
    }),
  });
  const rejState = await rejectClient.connect({ addr: '127.0.0.1:18794', token: 'tok' });
  assert.equal(rejState.status, 'error');
  assert.equal(rejState.errorCode, 'origin_rejected');

  // Non-loopback address rejected before calling fetch
  let called = false;
  const badAddrClient = createLocalHelperClient({
    storage,
    locationObj: { protocol: 'https:', hash: '' },
    historyObj: { replaceState() {} },
    fetchImpl: async () => { called = true; throw new Error('should not be called'); },
  });
  const badState = await badAddrClient.connect({ addr: 'https://evil.example', token: 'tok' });
  assert.equal(called, false);
  assert.equal(badState.status, 'error');
  assert.equal(badState.errorCode, 'invalid_origin');
});

test('client completes live loopback HTTP health handshake', async () => {
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    const authed = req.headers['x-helper-token'] === 'live-tok';
    res.end(JSON.stringify({
      ok: true,
      scheme: 'A',
      version: '0.1.0',
      platform: process.platform,
      authRequired: true,
      authenticated: authed,
      capabilities: ['pair-health'],
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const client = createLocalHelperClient({
      storage: createMemoryStorage(),
      locationObj: { protocol: 'http:', hash: '' },
      historyObj: { replaceState() {} },
    });
    const wrong = await client.connect({ addr: `127.0.0.1:${port}`, token: 'wrong' });
    assert.equal(wrong.status, 'auth_required');
    assert.equal(wrong.errorCode, 'invalid_token');

    const ok = await client.connect({ addr: `127.0.0.1:${port}`, token: 'live-tok' });
    assert.equal(ok.status, 'connected');
    assert.equal(ok.version, '0.1.0');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('export directory handle supports pickDirectory, random-offset write/commit, abort, and structured errors', async () => {
  const files = new Map();
  const sessions = new Map();
  let nextWriteId = 1;
  let cancelNextPick = false;
  let failNextCommitCode = null;

  const server = http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.headers['x-helper-token'] !== 'exp-tok') {
      res.statusCode = 401;
      return res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyBuf = Buffer.concat(chunks);

    if (req.method === 'GET' && url.pathname === '/local-api/health') {
      return res.end(JSON.stringify({
        ok: true, scheme: 'A', version: '0.2.0', platform: 'windows',
        authRequired: true, authenticated: true, capabilities: ['pair-health', 'pick-dir', 'export-write'],
        scopes: { export: { configured: false } },
      }));
    }
    if (req.method === 'POST' && url.pathname === '/local-api/pick-dir') {
      if (cancelNextPick) {
        return res.end(JSON.stringify({ ok: false, cancelled: true, scope: 'export' }));
      }
      return res.end(JSON.stringify({
        ok: true, scope: 'export', name: 'ApexExports',
        scopes: { export: { configured: true, name: 'ApexExports' } },
      }));
    }
    if (req.method === 'GET' && url.pathname === '/local-api/export/exists') {
      const name = url.searchParams.get('name');
      if (!files.has(name)) return res.end(JSON.stringify({ ok: true, exists: false, name }));
      const buf = files.get(name);
      const token = Buffer.from(name).toString('base64url');
      return res.end(JSON.stringify({ ok: true, exists: true, name, size: buf.length, modTimeMs: 123456, token }));
    }
    if (req.method === 'POST' && url.pathname === '/local-api/writes') {
      const { name } = JSON.parse(bodyBuf.toString('utf8'));
      const id = `w${nextWriteId++}`;
      sessions.set(id, { name, parts: [] });
      res.statusCode = 201;
      return res.end(JSON.stringify({ ok: true, id, scope: 'export', name }));
    }
    if (req.method === 'PUT' && url.pathname.startsWith('/local-api/writes/')) {
      const id = url.pathname.split('/').pop();
      const offset = Number(url.searchParams.get('offset'));
      const s = sessions.get(id);
      s.parts.push({ offset, data: bodyBuf });
      return res.end(JSON.stringify({ ok: true, id, offset, written: bodyBuf.length, maxEnd: offset + bodyBuf.length }));
    }
    if (req.method === 'POST' && url.pathname.endsWith('/commit')) {
      const id = url.pathname.split('/')[3];
      const s = sessions.get(id);
      sessions.delete(id);
      if (failNextCommitCode) {
        const code = failNextCommitCode;
        failNextCommitCode = null;
        res.statusCode = code === 'file_locked' ? 423 : 403;
        return res.end(JSON.stringify({ ok: false, code, error: code }));
      }
      const total = Math.max(...s.parts.map((p) => p.offset + p.data.length));
      const out = Buffer.alloc(total);
      for (const p of s.parts) p.data.copy(out, p.offset);
      files.set(s.name, out);
      const token = Buffer.from(s.name).toString('base64url');
      return res.end(JSON.stringify({ ok: true, scope: 'export', name: s.name, size: out.length, token, modTimeMs: 123456 }));
    }
    if (req.method === 'DELETE' && url.pathname.startsWith('/local-api/writes/')) {
      const id = url.pathname.split('/').pop();
      sessions.delete(id);
      return res.end(JSON.stringify({ ok: true, id }));
    }
    if (req.method === 'GET' && url.pathname.startsWith('/local-api/files/')) {
      const token = url.pathname.split('/').pop();
      const name = Buffer.from(token, 'base64url').toString('utf8');
      const buf = files.get(name);
      res.setHeader('Content-Type', 'video/mp4');
      return res.end(buf);
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, error: 'not found' }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const client = createLocalHelperClient({
      storage: createMemoryStorage(),
      locationObj: { protocol: 'http:', hash: '' },
      historyObj: { replaceState() {} },
    });
    await client.connect({ addr: `127.0.0.1:${port}`, token: 'exp-tok' });

    // Cancelled picker throws AbortError
    cancelNextPick = true;
    await assert.rejects(() => client.pickDirectory('export'), (err) => err.name === 'AbortError');

    // Successful picker updates scope name
    cancelNextPick = false;
    const picked = await client.pickDirectory('export');
    assert.equal(picked.name, 'ApexExports');

    const dir = client.createExportDirectoryHandle();
    assert.equal(dir.name, 'ApexExports');
    assert.equal(await dir.queryPermission({ mode: 'readwrite' }), 'granted');

    // Non-existent check throws NotFoundError (matches FileSystemDirectoryHandle)
    await assert.rejects(() => dir.getFileHandle('clip-01.mp4'), (err) => err.name === 'NotFoundError');

    // Random-offset write: body at offset 4, then header at offset 0 -> commit -> readback real File
    const fh = await dir.getFileHandle('clip-01.mp4', { create: true });
    const writer = await fh.createWritable();
    await writer.write({ type: 'write', position: 4, data: new Uint8Array([5, 6, 7, 8]) });
    await writer.write({ type: 'write', position: 0, data: new Uint8Array([1, 2, 3, 4]) });
    await writer.close();

    const committedFile = await fh.getFile();
    assert.equal(committedFile.name, 'clip-01.mp4');
    assert.deepEqual(Array.from(new Uint8Array(await committedFile.arrayBuffer())), [1, 2, 3, 4, 5, 6, 7, 8]);

    // Abort cleans up session without committing
    const fhAbort = await dir.getFileHandle('aborted.mp4', { create: true });
    const wAbort = await fhAbort.createWritable();
    await wAbort.write({ type: 'write', position: 0, data: new Uint8Array([9, 9]) });
    await wAbort.abort();
    assert.equal(sessions.size, 0);
    assert.equal(files.has('aborted.mp4'), false);

    // Locked error maps cleanly with status 423 and code file_locked
    failNextCommitCode = 'file_locked';
    const fhLock = await dir.getFileHandle('locked.mp4', { create: true });
    const wLock = await fhLock.createWritable();
    await wLock.write({ type: 'write', position: 0, data: new Uint8Array([1]) });
    await assert.rejects(() => wLock.close(), (err) => err.status === 423 && err.code === 'file_locked');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('watch directory handle enforces read-only permissions, serves Range slices, and accelerates directory-watcher', async () => {
  const { createDirectoryWatcher } = await import('../directory-watcher.mjs');
  const payload = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');
  const token = Buffer.from('2026-12/match-01.mp4').toString('base64url');
  let listedFiles = [];

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.headers['x-helper-token'] !== 'watch-tok') {
      res.statusCode = 401;
      return res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
    }
    if (req.method === 'GET' && url.pathname === '/local-api/health') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({
        ok: true, scheme: 'A', version: '0.2.0', platform: 'windows',
        authRequired: true, authenticated: true, capabilities: ['watch-sse', 'range-read'],
        scopes: { watch: { configured: true, name: 'EvoVideos' } },
      }));
    }
    if (req.method === 'GET' && url.pathname === '/local-api/files') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ ok: true, scope: 'watch', name: 'EvoVideos', files: listedFiles }));
    }
    if (req.method === 'GET' && url.pathname === `/local-api/files/${token}`) {
      const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
      if (m) {
        const s = Number(m[1]), e = Number(m[2]);
        res.statusCode = 206;
        res.setHeader('Content-Range', `bytes ${s}-${e}/${payload.length}`);
        return res.end(payload.subarray(s, e + 1));
      }
      return res.end(payload);
    }
    res.statusCode = 404;
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const client = createLocalHelperClient({
      storage: createMemoryStorage(),
      locationObj: { protocol: 'http:', hash: '' },
      historyObj: { replaceState() {} },
    });
    await client.connect({ addr: `127.0.0.1:${port}`, token: 'watch-tok' });

    const watchDir = client.createWatchDirectoryHandle();
    assert.equal(watchDir.name, 'EvoVideos');
    assert.equal(await watchDir.queryPermission({ mode: 'read' }), 'granted');
    assert.equal(await watchDir.queryPermission({ mode: 'readwrite' }), 'denied');

    const readyItems = [];
    const watcher = createDirectoryWatcher({
      pollIntervalMs: 60_000,
      probeFile: async (file) => {
        const head = Buffer.from(await file.slice(0, 10).arrayBuffer()).toString('utf8');
        assert.equal(head, '0123456789');
        return { duration: 12.5 };
      },
      onReady: (item) => readyItems.push(item),
    });

    await watcher.start(watchDir);
    assert.equal(readyItems.length, 0);

    // New nested file appears already write-lock-verified by helper -> single pollNow() ingests immediately!
    listedFiles = [{
      token,
      relPath: '2026-12/match-01.mp4',
      name: 'match-01.mp4',
      size: payload.length,
      modTimeMs: Date.now(),
      ready: true,
    }];
    await watcher.pollNow();
    watcher.stop();

    assert.equal(readyItems.length, 1);
    assert.equal(readyItems[0].name, '2026-12/match-01.mp4');
    assert.equal(readyItems[0].file.name, 'match-01.mp4');
    const tail = Buffer.from(await readyItems[0].file.slice(10, 20).arrayBuffer()).toString('utf8');
    assert.equal(tail, 'ABCDEFGHIJ');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('room-cache helper client supports Range slice, toFile restore, stats, config, and cleanup', async () => {
  const payload = Buffer.from('APEX-CACHE-STREAM-PAYLOAD-0123456789');
  let maxBytes = 8 * 1024 ** 3;
  let clearedRoom = '';
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.headers['x-helper-token'] !== 'cache-tok' && url.searchParams.get('token') !== 'cache-tok') {
      res.statusCode = 401;
      return res.end(JSON.stringify({ ok: false }));
    }
    if (req.method === 'GET' && url.pathname === '/local-api/health') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({
        ok: true,
        authenticated: true,
        version: '0.2.0',
        platform: 'windows',
        capabilities: ['pair-health', 'pick-dir', 'room-cache'],
        scopes: { roomCache: { configured: true, name: 'ApexCache' } },
      }));
    }
    if (req.method === 'GET' && url.pathname === '/local-api/cache/stats') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ ok: true, configured: true, dirName: 'ApexCache', maxBytes, usedBytes: payload.length, clipCount: 1, inFlightReads: 0, pendingDeletes: 0 }));
    }
    if (req.method === 'POST' && url.pathname === '/local-api/cache/config') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        maxBytes = JSON.parse(raw).maxBytes;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: true, configured: true, dirName: 'ApexCache', maxBytes, usedBytes: payload.length, clipCount: 1, inFlightReads: 0, pendingDeletes: 0 }));
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/local-api/cache/rooms/r1/clips/c1') {
      const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
      if (m) {
        const s = Number(m[1]), e = Number(m[2]);
        res.statusCode = 206;
        res.setHeader('Content-Range', `bytes ${s}-${e}/${payload.length}`);
        return res.end(payload.subarray(s, e + 1));
      }
      return res.end(payload);
    }
    if (req.method === 'DELETE' && url.pathname === '/local-api/cache/rooms/r1') {
      clearedRoom = 'r1';
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ ok: true, removed: 1, deferred: 0 }));
    }
    res.statusCode = 404;
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const client = createLocalHelperClient({
      storage: createMemoryStorage(),
      locationObj: { protocol: 'http:', hash: '' },
      historyObj: { replaceState() {} },
    });
    await client.connect({ addr: `127.0.0.1:${port}`, token: 'cache-tok' });

    const cfg = client.getRoomCacheConfig();
    assert.deepEqual(cfg, { origin: `http://127.0.0.1:${port}`, token: 'cache-tok', dirName: 'ApexCache' });

    const media = client.createCachedClipMedia({ roomId: 'r1', clipId: 'c1', name: 'fight.mp4', size: payload.length });
    assert.equal(media.__isLocalHelperCache, true);
    assert.match(media.url, /\/local-api\/cache\/rooms\/r1\/clips\/c1\?token=cache-tok$/);

    const sliced = Buffer.from(await media.slice(5, 17).arrayBuffer()).toString('utf8');
    assert.equal(sliced, 'CACHE-STREAM');

    const restoredFile = await media.toFile();
    assert.equal(restoredFile.name, 'fight.mp4');
    assert.equal(restoredFile.size, payload.length);
    assert.equal(Buffer.from(await restoredFile.arrayBuffer()).toString('utf8'), payload.toString('utf8'));

    const updated = await client.setRoomCacheMaxBytes(4 * 1024 ** 3);
    assert.equal(updated.maxBytes, 4 * 1024 ** 3);

    await client.clearRoomCache('r1');
    assert.equal(clearedRoom, 'r1');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('cross-tab pairing reuses shared storage passively and syncs already-open tabs', async () => {
  const sharedStorage = createMemoryStorage();
  let fetchCalls = 0;
  const mockFetch = async () => {
    fetchCalls += 1;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        scheme: 'A',
        version: '0.2.0',
        platform: 'windows',
        authenticated: true,
        capabilities: ['pair-health', 'room-auto-cut', 'room-cache'],
        scopes: { roomAutoCut: { configured: false }, roomCache: { configured: false } },
      }),
    };
  };

  // Tab B opened before pairing
  const openTab = createLocalHelperClient({
    storage: sharedStorage,
    locationObj: { protocol: 'https:', hash: '' },
    historyObj: { replaceState() {} },
    fetchImpl: mockFetch,
  });
  assert.equal(openTab.getState().status, 'disconnected');

  // Tab A pairs
  const tabA = createLocalHelperClient({
    storage: sharedStorage,
    locationObj: { protocol: 'https:', hash: '' },
    historyObj: { replaceState() {} },
    fetchImpl: mockFetch,
  });
  const resA = await tabA.connect({ addr: '127.0.0.1:18794', token: 'shared-tok-42' });
  assert.equal(resA.status, 'connected');
  assert.equal(fetchCalls, 1);

  // Tab C opened later via friend invite link immediately sees stored pairing with zero silent fetches
  const tabC = createLocalHelperClient({
    storage: sharedStorage,
    locationObj: { protocol: 'https:', search: '?room=AbCdEfGh12345678', hash: '' },
    historyObj: { replaceState() {} },
    fetchImpl: mockFetch,
  });
  assert.equal(fetchCalls, 1);
  assert.equal(tabC.getState().status, 'paired_pending');
  assert.equal(tabC.getState().token, 'shared-tok-42');
  assert.equal(tabC.getState().fromFragment, false);

  // Already-open Tab B picks up shared pairing when user opens the dialog
  assert.equal(openTab.syncStoredPairing(), true);
  assert.equal(openTab.getState().status, 'paired_pending');
  assert.equal(openTab.getState().token, 'shared-tok-42');

  const resC = await tabC.connect();
  assert.equal(resC.status, 'connected');
  assert.equal(fetchCalls, 2);

  tabC.disconnect();
  assert.equal(sharedStorage.getItem('apex-local-cut.local-helper.v1'), null);
});

test('autoConnect pairs automatically via POST /local-api/pair/auto without manual token entry', async () => {
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    if (req.method === 'POST' && req.url === '/local-api/pair/auto') {
      if (req.headers['x-apex-helper-pair'] !== '1') {
        res.statusCode = 403;
        return res.end(JSON.stringify({ error: 'pair header required' }));
      }
      return res.end(JSON.stringify({
        ok: true,
        scheme: 'A',
        version: '0.2.0',
        platform: process.platform,
        authenticated: true,
        token: 'auto-issued-token-99',
        capabilities: ['pair-health', 'auto-pair', 'room-auto-cut', 'room-cache'],
        scopes: { roomAutoCut: { configured: false }, roomCache: { configured: false } },
      }));
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const storage = createMemoryStorage();
    const client = createLocalHelperClient({
      storage,
      locationObj: { protocol: 'http:', hash: '' },
      historyObj: { replaceState() {} },
    });
    assert.equal(client.hasPreviousConnection(), false);
    const connected = await client.autoConnect({ candidates: [`127.0.0.1:${port}`] });
    assert.equal(connected.status, 'connected');
    assert.equal(connected.token, 'auto-issued-token-99');
    assert.equal(client.hasPreviousConnection(), true);

    // Next session remembers everConnected without issuing any network call on init
    const nextTab = createLocalHelperClient({
      storage,
      locationObj: { protocol: 'http:', hash: '' },
      historyObj: { replaceState() {} },
    });
    assert.equal(nextTab.hasPreviousConnection(), true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

const rememberedOrigin = 'http://127.0.0.1:27981';
const otherOrigin = 'http://localhost:18795';

function delayedPairing(t, { listeningAt, delayMs, timeoutMs, rememberedPairTimeoutMs, delayBody = false }) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const storage = createMemoryStorage();
  storage.setItem(DEFAULT_STORAGE_KEY, JSON.stringify({ origin: rememberedOrigin, everConnected: true }));
  const attempts = [];
  const client = createLocalHelperClient({
    storage,
    timeoutMs,
    rememberedPairTimeoutMs,
    fetchImpl: async (url, { signal }) => {
      const origin = new URL(url).origin;
      attempts.push(origin);
      if (origin !== listeningAt) throw new TypeError('Failed to fetch');
      const reply = () => {
        t.mock.timers.tick(delayMs);
        signal.throwIfAborted();
        return { ok: true, authenticated: true, token: 'renewed' };
      };
      return delayBody ? { ok: true, status: 200, json: reply } : Response.json(reply());
    },
  });
  return { client, attempts };
}

test('joining and opening desktop controls wait for the same pairing result, then allow a retry', async () => {
  const storage = createMemoryStorage();
  storage.setItem(DEFAULT_STORAGE_KEY, JSON.stringify({ origin: rememberedOrigin, everConnected: true }));
  const attempts = [];
  let allowed = false;
  const client = createLocalHelperClient({ storage, fetchImpl: async url => {
    attempts.push(url);
    return allowed
      ? Response.json({ ok: true, authenticated: true, token: 'renewed' })
      : Response.json({ error: 'origin rejected' }, { status: 403 });
  } });
  const [join, panel] = await Promise.all([client.autoConnect(), client.autoConnect()]);
  assert.equal(join.errorCode, 'origin_rejected');
  assert.deepEqual(panel, join);
  assert.deepEqual(attempts, [rememberedOrigin + '/local-api/pair/auto']);
  allowed = true;
  const [retry, cut] = await Promise.all([client.autoConnect(), client.autoConnect()]);
  assert.equal(retry.status, 'connected');
  assert.deepEqual(cut, retry);
  assert.equal(attempts.length, 2);
});

test('opening desktop controls while restoring a paired seat waits for health without probing other ports', async () => {
  const storage = createMemoryStorage();
  storage.setItem(DEFAULT_STORAGE_KEY, JSON.stringify({ origin: rememberedOrigin, everConnected: true, token: 'saved' }));
  const attempts = [];
  const client = createLocalHelperClient({ storage, fetchImpl: async url => {
    attempts.push(url);
    return Response.json({ ok: true, authenticated: true });
  } });
  const [restore, panel] = await Promise.all([client.connect(), client.autoConnect()]);
  assert.equal(restore.status, 'connected');
  assert.deepEqual(attempts, [rememberedOrigin + '/local-api/health']);
  assert.deepEqual(panel, restore);
});

test('a room can wait through a slow response from a remembered helper', async (t) => {
  const { client, attempts } = delayedPairing(t, {
    listeningAt: rememberedOrigin, delayMs: 13100, rememberedPairTimeoutMs: 15000,
  });
  assert.equal((await client.autoConnect()).status, 'connected');
  assert.deepEqual(attempts, [rememberedOrigin]);
});

test('the longer pairing deadline still covers reading the response body', async (t) => {
  const { client } = delayedPairing(t, {
    listeningAt: rememberedOrigin, delayMs: 15000, rememberedPairTimeoutMs: 15000, delayBody: true,
  });
  assert.equal((await client.autoConnect({ candidates: [rememberedOrigin] })).errorCode, 'timeout');
});

test('the remembered pairing deadline does not extend checks when restoring a seat', async (t) => {
  const { client } = delayedPairing(t, {
    listeningAt: rememberedOrigin, delayMs: 3500, rememberedPairTimeoutMs: 15000,
  });
  assert.equal((await client.connect({ token: 'saved' })).errorCode, 'timeout');
});

test('autoConnect waits for a slow remembered helper before trying other ports', async (t) => {
  const { client, attempts } = delayedPairing(t, { listeningAt: rememberedOrigin, delayMs: 2000 });
  const result = await client.autoConnect();
  assert.equal(result.status, 'connected');
  assert.equal(result.token, 'renewed');
  assert.deepEqual(attempts, [rememberedOrigin]);
});

test('autoConnect keeps a remembered helper timeout when later ports are closed', async (t) => {
  const { client, attempts } = delayedPairing(t, { listeningAt: rememberedOrigin, delayMs: 900, timeoutMs: 900 });
  const result = await client.autoConnect({ candidates: [rememberedOrigin, otherOrigin] });
  assert.equal(result.errorCode, 'timeout');
  assert.deepEqual(attempts, [rememberedOrigin, otherOrigin]);
});

test('autoConnect reports a timeout when the remembered helper sends only the response headers in time', async (t) => {
  const { client } = delayedPairing(t, { listeningAt: rememberedOrigin, delayMs: 3500, delayBody: true });
  const result = await client.autoConnect({ candidates: [rememberedOrigin] });
  assert.equal(result.errorCode, 'timeout');
});

test('autoConnect limits discovery to explicit loopback candidates and 1.5 seconds per new port', async (t) => {
  const { client, attempts } = delayedPairing(t, {
    listeningAt: otherOrigin, delayMs: 1500, rememberedPairTimeoutMs: 15000,
  });
  const result = await client.autoConnect({ candidates: ['https://example.org:8443', otherOrigin] });
  assert.equal(result.errorCode, 'timeout');
  assert.deepEqual(attempts, [otherOrigin]);
});

test('cache lifetime uses distinct viewers, authenticated cleanup and preserves legacy helpers', async () => {
  const paths = [];
  const streams = [];
  class Connection {
    constructor(url) { this.url = new URL(url); streams.push(this); }
    close() { this.closed = true; }
  }
  const caps = ['room-cache'];
  const client = createLocalHelperClient({
    storage: createMemoryStorage(),
    locationObj: { protocol: 'http:', hash: '' },
    historyObj: { replaceState() {} },
    fetchImpl: async (url, init) => {
      const path = new URL(url);
      if (path.pathname === '/local-api/health') {
        return Response.json({
          ok: true, authenticated: true, capabilities: [...caps],
          scopes: { roomCache: { configured: true, name: 'folder' } },
        });
      }
      assert.equal(init.method, 'DELETE');
      assert.equal(new Headers(init.headers).get('X-Helper-Token'), 'test-token');
      paths.push(path.pathname + path.search);
      return Response.json({ ok: true, removed: 2, activeClips: 1 });
    },
  });
  const connect = () => client.connect({ addr: '127.0.0.1:18794', token: 'test-token' });
  await connect();
  assert.equal(client.watchRoomCache('r', Connection), null);
  await assert.rejects(client.clearIdleCache(), /新版/);
  assert.equal(paths.length, 0);
  caps.push('room-cache-lifetime');
  await connect();
  const first = client.watchRoomCache('room', Connection);
  const second = client.watchRoomCache('room', Connection);
  assert.notEqual(first.viewer, second.viewer);
  assert.equal(streams[0].url.pathname, '/local-api/cache/rooms/room/presence/' + first.viewer);
  assert.equal(streams[0].url.searchParams.get('token'), 'test-token');
  first.close();
  assert.equal(streams[0].closed, true);
  assert.equal(streams[1].closed, undefined);
  await client.clearRoomCache('room', first.viewer);
  assert.equal((await client.clearIdleCache()).removed, 2);
  assert.deepEqual(paths, ['/local-api/cache/rooms/room?viewer=' + first.viewer, '/local-api/cache/idle']);
  second.close();
});

test('a single tray target can finish pairing after the short port discovery window', async t => {
  const {client, attempts} = delayedPairing(t, {
    listeningAt: otherOrigin, delayMs: 4500, rememberedPairTimeoutMs: 15000,
  });
  const result = await client.autoConnect({candidates: [otherOrigin]});
  assert.equal(result.status, 'connected');
  assert.deepEqual(attempts, [otherOrigin]);
});

test('invalid explicit targets never pair to a different local helper', async () => {
  let requests = 0;
  const client = createLocalHelperClient({storage:null, fetchImpl: async () => {
    requests++;
    return Response.json({ok:true,authenticated:true,token:'local'});
  }});
  const result = await client.autoConnect({candidates:['https://example.org:1234']});
  assert.equal(requests,0);
  assert.equal(result.errorCode, 'invalid_origin');
});

test('a staging helper can retain room sources and clear idle clips while receiving through OPFS', async () => {
  const paths = [];
  let cache = {configured: false};
  const client = createLocalHelperClient({
    storage: createMemoryStorage(), locationObj: {protocol:'http:',hash:''}, historyObj: {replaceState() {}},
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/health')) return Response.json({ok:true, authenticated:true,
        capabilities: ['room-cache','room-cache-lifetime','staging'], scopes:{roomCache:{...cache}}});
      assert.equal(new Headers(init.headers).get('X-Helper-Token'), 'test-token');
      if (path.endsWith('/cache/stats')) return Response.json({ok:true,...cache});
      paths.push([init.method,path]);
      return Response.json({ok:true,removed:1});
    },
  });
  await client.connect({addr:'127.0.0.1:18794',token:'test-token'});
  let alive = false;
  class Presence {
    constructor(target) {
      assert.match(new URL(target).pathname,/^\/local-api\/cache\/rooms\/room\/presence\//);
      alive = true;
    }
    close() {alive = false;}
  }
  assert.equal(client.getRoomCacheConfig(),null);
  const presence = client.watchRoomCache('room',Presence);
  assert(alive);
  assert.equal((await client.clearIdleCache()).removed,1);
  assert.deepEqual(paths,[['DELETE','/local-api/cache/idle']]);
  assert.equal(client.getRoomCacheConfig(),null);
  const changes=[];
  client.subscribe(next => changes.push(next.scopes.roomCache));
  cache={configured:true,dirName:'New Folder'};
  await client.getRoomCacheStats();
  await client.getRoomCacheStats();
  assert.equal(client.getRoomCacheConfig().dirName,'New Folder');
  cache={configured:false};
  await client.getRoomCacheStats();
  assert.equal(client.getRoomCacheConfig(),null);
  assert.deepEqual(changes,[{configured:true,name:'New Folder'}, {configured:false}]);
  presence.close();
  assert(!alive);
});

test('client exposes validated optional workspaceUrl from health and clears it on disconnect', async () => {
  let workspaceUrl = 'http://127.0.0.1:8793/';
  let authenticated = false;
  const client = createLocalHelperClient({
    storage: createMemoryStorage(),
    locationObj: {protocol: 'http:', hash: ''},
    historyObj: {replaceState() {}},
    fetchImpl: async () => Response.json({
      ok: true,
      authenticated,
      version: '0.7.0',
      capabilities: ['recording-watch'],
      workspaceUrl,
    }),
  });
  assert.equal((await client.connect({addr: '127.0.0.1:18794', token: ''})).workspaceUrl, 'http://127.0.0.1:8793/');
  authenticated = true;
  workspaceUrl = 'https://www.fpslocalcut.top/';
  assert.equal((await client.connect({addr: '127.0.0.1:18794', token: 'tok'})).workspaceUrl, 'https://www.fpslocalcut.top/');
  workspaceUrl = 'javascript:alert(1)';
  assert.equal((await client.connect({addr: '127.0.0.1:18794', token: 'tok'})).workspaceUrl, '');
  workspaceUrl = 'https://user:pass@www.fpslocalcut.top/';
  assert.equal((await client.connect({addr: '127.0.0.1:18794', token: 'tok'})).workspaceUrl, '');
  workspaceUrl = 'https://www.fpslocalcut.top/';
  assert.equal((await client.connect({addr: '127.0.0.1:18794', token: 'tok'})).workspaceUrl, 'https://www.fpslocalcut.top/');
  assert.equal(client.disconnect().workspaceUrl, '');
});
