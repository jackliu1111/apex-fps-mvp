import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  normalizeHelperOrigin,
  parseHelperFragment,
  createLocalHelperClient,
} from '../local-helper-client.mjs';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
  };
}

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
