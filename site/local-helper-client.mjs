export const DEFAULT_HELPER_ADDR = '127.0.0.1:18794';
export const DEFAULT_HELPER_CANDIDATES = ['127.0.0.1:18794', '127.0.0.1:18795', '127.0.0.1:18796'];
export const DEFAULT_STORAGE_KEY = 'apex-local-cut.local-helper.v1';
export const HELPER_RELEASES_URL = 'https://github.com/jackliu1111/apex-fps-mvp/releases';
export const HELPER_VERSION = '0.6.1';

export function hasLocalCutUpdate(state) {
  return state.status === 'connected' && state.version === '0.6.0' && state.capabilities.includes('offline-cut');
}

export function helperDownload(platform = globalThis.navigator?.userAgentData?.platform || globalThis.navigator?.platform) {
  const mac = /^mac/i.test(platform || '');
  const file = mac ? 'Apex-Local-Helper-macOS-arm64.zip' : 'Apex-Local-Helper-Windows-x64.exe';
  return {
    mac,
    url: `${HELPER_RELEASES_URL}/download/local-helper-v${HELPER_VERSION}/${file}`,
  };
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);

function withCutRevision(url, revision) {
  if (revision == null) return url;
  if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('请重新连接桌面助手并确认录像目录。');
  return url + (url.includes('?') ? '&' : '?') + 'cutRevision=' + revision;
}

function getDefaultStorage() {
  try {
    if (globalThis.localStorage) return globalThis.localStorage;
  } catch {}
  try {
    if (globalThis.sessionStorage) return globalThis.sessionStorage;
  } catch {}
  return null;
}

function getLegacySessionStorage(primary) {
  try {
    if (globalThis.sessionStorage && globalThis.sessionStorage !== primary) {
      return globalThis.sessionStorage;
    }
  } catch {}
  return null;
}

/**
 * Normalize a user-provided loopback address or origin into `http://<host>:<port>`.
 * Rejects non-loopback hosts, embedded credentials, paths, queries, or fragments.
 */
export function normalizeHelperOrigin(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  const candidate = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.pathname !== '/' && parsed.pathname !== '') return null;
  if (parsed.search || parsed.hash) return null;
  const host = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) return null;
  if (!parsed.port) return null;
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return `${parsed.protocol}//${host}:${port}`;
}

export function formatHelperAddr(origin) {
  const normalized = normalizeHelperOrigin(origin);
  if (!normalized) return DEFAULT_HELPER_ADDR;
  const parsed = new URL(normalized);
  return `${parsed.hostname}:${parsed.port}`;
}

/**
 * Extract `helper_addr` and `helper_token` from a URL fragment (`#...`),
 * preserving any unrelated fragment parameters (such as `#handoff=...`).
 */
export function parseHelperFragment(hash) {
  const raw = String(hash || '').replace(/^#/, '');
  if (!raw) {
    return { found: false, origin: null, addr: '', token: '', remainingHash: '' };
  }
  const params = new URLSearchParams(raw);
  const hasAddr = params.has('helper_addr');
  const hasToken = params.has('helper_token');
  if (!hasAddr && !hasToken) {
    return { found: false, origin: null, addr: '', token: '', remainingHash: `#${raw}` };
  }
  const rawAddr = (params.get('helper_addr') || '').trim();
  const token = (params.get('helper_token') || '').trim();
  const origin = rawAddr ? normalizeHelperOrigin(rawAddr) : null;
  params.delete('helper_addr');
  params.delete('helper_token');
  const rest = params.toString();
  return {
    found: Boolean(origin || token),
    origin,
    addr: origin ? formatHelperAddr(origin) : '',
    token,
    remainingHash: rest ? `#${rest}` : '',
  };
}

function readStoredPairing(storage, storageKey) {
  if (!storage) return null;
  try {
    const raw = storage.getItem(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const origin = normalizeHelperOrigin(parsed?.origin || parsed?.addr);
    const token = typeof parsed?.token === 'string' ? parsed.token.trim() : '';
    const everConnected = Boolean(parsed?.everConnected);
    if (!origin && !token && !everConnected) return null;
    return {
      origin: origin || `http://${DEFAULT_HELPER_ADDR}`,
      addr: formatHelperAddr(origin || DEFAULT_HELPER_ADDR),
      token,
      everConnected,
    };
  } catch {
    return null;
  }
}

function writeStoredPairing(storage, storageKey, value) {
  if (!storage) return;
  try {
    if (!value) {
      storage.removeItem(storageKey);
      return;
    }
    storage.setItem(storageKey, JSON.stringify({
      origin: value.origin,
      token: value.token,
      everConnected: Boolean(value.everConnected),
    }));
  } catch {}
}

/**
 * Create a passive-by-default local helper client.
 * Never issues network requests on construction; connections happen only when
 * `connect()` is invoked from an explicit user gesture.
 */
export function createLocalHelperClient({
  storage = getDefaultStorage(),
  storageKey = DEFAULT_STORAGE_KEY,
  fetchImpl = globalThis.fetch?.bind(globalThis),
  locationObj = globalThis.location,
  historyObj = globalThis.history,
  timeoutMs = 3500,
  rememberedPairTimeoutMs = timeoutMs,
} = {}) {
  const listeners = new Set();
  const legacyStorage = storage === getDefaultStorage() ? getLegacySessionStorage(storage) : null;
  let stored = readStoredPairing(storage, storageKey);
  if (!stored && legacyStorage) {
    stored = readStoredPairing(legacyStorage, storageKey);
    if (stored) {
      writeStoredPairing(storage, storageKey, stored);
      writeStoredPairing(legacyStorage, storageKey, null);
    }
  }
  let everConnected = Boolean(stored?.everConnected);
  let state = {
    status: stored?.token ? 'paired_pending' : 'disconnected', // 'disconnected' | 'paired_pending' | 'connecting' | 'connected' | 'auth_required' | 'error'
    origin: stored?.origin || `http://${DEFAULT_HELPER_ADDR}`,
    addr: stored?.addr || DEFAULT_HELPER_ADDR,
    token: stored?.token || '',
    version: '',
    platform: '',
    capabilities: [],
    scopes: null,
    errorCode: '',
    errorDetail: '',
    fromFragment: false,
  };

  function emit() {
    const snapshot = getState();
    for (const fn of listeners) {
      try { fn(snapshot); } catch {}
    }
  }

  function getState() {
    return {
      ...state,
      capabilities: [...state.capabilities],
      scopes: state.scopes ? { ...state.scopes } : null,
    };
  }

  function setState(patch) {
    state = { ...state, ...patch };
    emit();
  }

  function consumeLocationFragment() {
    if (!locationObj?.hash) return false;
    const parsed = parseHelperFragment(locationObj.hash);
    if (!parsed.found) return false;
    if (historyObj?.replaceState) {
      try {
        const cleanUrl = `${locationObj.pathname || '/'}${locationObj.search || ''}${parsed.remainingHash}`;
        historyObj.replaceState(null, '', cleanUrl);
      } catch {}
    }
    const nextOrigin = parsed.origin || state.origin;
    const nextToken = parsed.token || state.token;
    writeStoredPairing(storage, storageKey, { origin: nextOrigin, token: nextToken });
    setState({
      status: 'paired_pending',
      origin: nextOrigin,
      addr: formatHelperAddr(nextOrigin),
      token: nextToken,
      errorCode: '',
      errorDetail: '',
      fromFragment: true,
    });
    return true;
  }

  async function connect({ addr, token } = {}) {
    const targetAddr = addr !== undefined ? String(addr).trim() : state.addr;
    const targetToken = token !== undefined ? String(token).trim() : state.token;
    const origin = normalizeHelperOrigin(targetAddr || DEFAULT_HELPER_ADDR);
    if (!origin) {
      setState({
        status: 'error',
        errorCode: 'invalid_origin',
        errorDetail: 'Only 127.0.0.1:<port> or localhost:<port> is allowed.',
      });
      return getState();
    }
    if (typeof fetchImpl !== 'function') {
      setState({
        status: 'error',
        errorCode: 'unsupported',
        errorDetail: 'fetch is unavailable.',
      });
      return getState();
    }

    const formattedAddr = formatHelperAddr(origin);
    setState({
      status: 'connecting',
      origin,
      addr: formattedAddr,
      token: targetToken,
      errorCode: '',
      errorDetail: '',
    });

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const headers = targetToken ? { 'X-Helper-Token': targetToken } : {};
      const res = await fetchImpl(`${origin}/local-api/health`, {
        method: 'GET',
        mode: 'cors',
        cache: 'no-store',
        headers,
        signal: controller?.signal,
      });

      let body = null;
      try { body = await res.json(); } catch {}

      if (res.status === 403) {
        setState({
          status: 'error',
          errorCode: 'origin_rejected',
          errorDetail: body?.error || 'Origin rejected by local helper.',
        });
        return getState();
      }
      if (!res.ok || !body?.ok) {
        setState({
          status: 'error',
          errorCode: 'http_error',
          errorDetail: body?.error || `HTTP ${res.status}`,
        });
        return getState();
      }

      if (!body.authenticated) {
        writeStoredPairing(storage, storageKey, { origin, token: targetToken });
        setState({
          status: 'auth_required',
          version: body.version || '',
          platform: body.platform || '',
          capabilities: Array.isArray(body.capabilities) ? body.capabilities : [],
          scopes: null,
          errorCode: targetToken ? 'invalid_token' : 'token_required',
          errorDetail: '',
        });
        return getState();
      }

      everConnected = true;
      writeStoredPairing(storage, storageKey, { origin, token: targetToken, everConnected: true });
      setState({
        status: 'connected',
        version: body.version || '',
        platform: body.platform || '',
        capabilities: Array.isArray(body.capabilities) ? body.capabilities : [],
        scopes: body.scopes || null,
        errorCode: '',
        errorDetail: '',
        fromFragment: false,
      });
      return getState();
    } catch (error) {
      const aborted = error?.name === 'AbortError' || controller?.signal?.aborted;
      const isHttpsPage = locationObj?.protocol === 'https:';
      const errorCode = aborted
        ? 'timeout'
        : isHttpsPage
          ? 'lna_blocked_or_not_running'
          : 'unreachable';
      setState({
        status: 'error',
        errorCode,
        errorDetail: error?.message || '',
      });
      return getState();
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Automatically discover a running local helper on the default loopback port pool
   * and perform origin-bound CORS-preflighted pairing with zero manual token entry.
   */
  async function autoConnect({ candidates } = {}) {
    if (!candidates?.length && state.status === 'connecting') {
      return new Promise(resolve => {
        const unsubscribe = subscribe(next => {
          if (next.status === 'connecting') return;
          unsubscribe();
          resolve(next);
        });
      });
    }
    if (typeof fetchImpl !== 'function') {
      setState({
        status: 'error',
        errorCode: 'unsupported',
        errorDetail: 'fetch is unavailable.',
      });
      return getState();
    }
    const rawList = Array.isArray(candidates) && candidates.length
      ? candidates
      : [state.origin, ...DEFAULT_HELPER_CANDIDATES];
    const origins = [];
    for (const item of rawList) {
      const norm = normalizeHelperOrigin(item);
      if (norm && !origins.includes(norm)) origins.push(norm);
    }
    if (!origins.length) origins.push(`http://${DEFAULT_HELPER_ADDR}`);

    setState({
      status: 'connecting',
      errorCode: '',
      errorDetail: '',
    });

    const pairing = readStoredPairing(storage, storageKey);
    const pairedOrigin = pairing?.everConnected ? pairing.origin : null;
    let pairedTimedOut = false;
    let lastErrCode = locationObj?.protocol === 'https:' ? 'lna_blocked_or_not_running' : 'unreachable';
    let lastErrDetail = '';

    for (const origin of origins) {
      const perAttemptTimeout = origin === pairedOrigin ? rememberedPairTimeoutMs : Math.min(timeoutMs, 1500);
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), perAttemptTimeout) : null;
      try {
        const res = await fetchImpl(`${origin}/local-api/pair/auto`, {
          method: 'POST',
          mode: 'cors',
          cache: 'no-store',
          headers: { 'X-Apex-Helper-Pair': '1' },
          signal: controller?.signal,
        });
        let body = null;
        try { body = await res.json(); } catch {}
        if (res.ok) controller?.signal.throwIfAborted();

        if (res.status === 403) {
          setState({
            status: 'error',
            origin,
            addr: formatHelperAddr(origin),
            errorCode: 'origin_rejected',
            errorDetail: body?.error || 'Origin rejected by local helper.',
          });
          return getState();
        }
        if (res.ok && body?.ok && body.authenticated && typeof body.token === 'string' && body.token.trim()) {
          const nextToken = body.token.trim();
          everConnected = true;
          writeStoredPairing(storage, storageKey, { origin, token: nextToken, everConnected: true });
          setState({
            status: 'connected',
            origin,
            addr: formatHelperAddr(origin),
            token: nextToken,
            version: body.version || '',
            platform: body.platform || '',
            capabilities: Array.isArray(body.capabilities) ? body.capabilities : [],
            scopes: body.scopes || null,
            errorCode: '',
            errorDetail: '',
            fromFragment: false,
          });
          return getState();
        }
        if (res.status === 404 || res.status === 405) {
          // Older helper build without /pair/auto; try next port or report upgrade needed.
          lastErrCode = 'upgrade_required';
          lastErrDetail = 'Running local helper build is outdated.';
          continue;
        }
        lastErrCode = 'http_error';
        lastErrDetail = body?.error || `HTTP ${res.status}`;
      } catch (error) {
        if (pairedTimedOut) continue;
        const aborted = error?.name === 'AbortError' || controller?.signal?.aborted;
        pairedTimedOut = aborted && origin === pairedOrigin;
        lastErrCode = aborted
          ? 'timeout'
          : locationObj?.protocol === 'https:'
            ? 'lna_blocked_or_not_running'
            : 'unreachable';
        lastErrDetail = error?.message || '';
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    setState({
      status: 'error',
      errorCode: lastErrCode,
      errorDetail: lastErrDetail,
    });
    return getState();
  }

  function syncStoredPairing() {
    if (state.status === 'connected' || state.status === 'connecting') return false;
    const next = readStoredPairing(storage, storageKey);
    if (!next?.token) return false;
    if (next.origin === state.origin && next.token === state.token && state.status === 'paired_pending') {
      return false;
    }
    setState({
      status: 'paired_pending',
      origin: next.origin,
      addr: next.addr,
      token: next.token,
      errorCode: '',
      errorDetail: '',
      fromFragment: false,
    });
    return true;
  }

  function disconnect() {
    everConnected = false;
    writeStoredPairing(storage, storageKey, null);
    if (legacyStorage) writeStoredPairing(legacyStorage, storageKey, null);
    setState({
      status: 'disconnected',
      token: '',
      version: '',
      platform: '',
      capabilities: [],
      scopes: null,
      errorCode: '',
      errorDetail: '',
      fromFragment: false,
    });
    return getState();
  }

  function authHeaders(extra = {}) {
    return state.token ? { 'X-Helper-Token': state.token, ...extra } : { ...extra };
  }

  function makeApiError(status, body, fallback) {
    const code = body?.code || '';
    const reason = code === 'room_folder_changed' ? '录像目录已更改，请点「选择目录并开启」重新确认。' :
      code === 'offline_watching' ? '要自动分享，请先在桌面助手里停止本机剪辑。' : body?.error;
    const err = new Error(reason || fallback || `HTTP ${status}`);
    err.status = status;
    err.code = code;
    if (code === 'dir_not_writable' || code === 'scope_not_configured' || code === 'scope_read_only') {
      err.needsDestination = true;
    }
    return err;
  }

  async function pickDirectory(scope = 'export', prompt = '') {
    if (state.status !== 'connected') {
      throw new Error('Local helper is not connected.');
    }
    const res = await fetchImpl(`${state.origin}/local-api/pick-dir`, {
      method: 'POST',
      mode: 'cors',
      cache: 'no-store',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ scope, prompt }),
    });
    let body = null;
    try { body = await res.json(); } catch {}
    if (body?.cancelled) {
      throw new DOMException('Directory selection cancelled', 'AbortError');
    }
    if (!res.ok || !body?.ok) {
      throw makeApiError(res.status, body, 'Failed to pick directory.');
    }
    if (body.scopes) {
      setState({ scopes: body.scopes });
    }
    return { scope: body.scope || scope, name: body.name || '' };
  }

  function createExportDirectoryHandle() {
    const scope = 'export';
    const committedTokens = new Map();

    function makeFileHandle(name, initialMeta = null) {
      let meta = initialMeta;
      return {
        kind: 'file',
        name,
        __isLocalHelper: true,
        async getFile() {
          const token = meta?.token || committedTokens.get(name)?.token;
          if (!token) {
            throw new DOMException('File not found', 'NotFoundError');
          }
          const res = await fetchImpl(`${state.origin}/local-api/files/${encodeURIComponent(token)}?scope=${scope}`, {
            method: 'GET',
            mode: 'cors',
            cache: 'no-store',
            headers: authHeaders(),
          });
          if (res.status === 404) {
            throw new DOMException('File not found', 'NotFoundError');
          }
          if (!res.ok) {
            let body = null;
            try { body = await res.json(); } catch {}
            throw makeApiError(res.status, body, 'Failed to read exported file.');
          }
          const blob = await res.blob();
          const mime = name.toLowerCase().endsWith('.webm') ? 'video/webm' : 'video/mp4';
          return new File([blob], name, {
            type: mime,
            lastModified: meta?.modTimeMs || committedTokens.get(name)?.modTimeMs || Date.now(),
          });
        },
        async createWritable() {
          if (state.status !== 'connected') {
            throw makeApiError(409, { code: 'scope_not_configured', error: 'Local helper is not connected.' });
          }
          const cr = await fetchImpl(`${state.origin}/local-api/writes`, {
            method: 'POST',
            mode: 'cors',
            cache: 'no-store',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ scope, name }),
          });
          let created = null;
          try { created = await cr.json(); } catch {}
          if (!cr.ok || !created?.id) {
            throw makeApiError(cr.status, created, 'Failed to create write session.');
          }
          const writeId = created.id;
          let closed = false;
          let cursor = 0;
          return {
            async write(chunk) {
              if (closed) throw new Error('Write session already closed.');
              let offset = cursor;
              let payload = chunk;
              if (chunk && typeof chunk === 'object' && chunk.type === 'write') {
                offset = chunk.position ?? cursor;
                payload = chunk.data;
              }
              if (typeof payload === 'string') {
                payload = new TextEncoder().encode(payload);
              }
              const wr = await fetchImpl(`${state.origin}/local-api/writes/${encodeURIComponent(writeId)}?offset=${offset}`, {
                method: 'PUT',
                mode: 'cors',
                cache: 'no-store',
                headers: authHeaders(),
                body: payload,
              });
              let wbody = null;
              try { wbody = await wr.json(); } catch {}
              if (!wr.ok || !wbody?.ok) {
                throw makeApiError(wr.status, wbody, 'Failed to write chunk.');
              }
              const len = payload?.byteLength ?? payload?.size ?? 0;
              cursor = offset + len;
            },
            async close() {
              if (closed) return;
              closed = true;
              const cm = await fetchImpl(`${state.origin}/local-api/writes/${encodeURIComponent(writeId)}/commit`, {
                method: 'POST',
                mode: 'cors',
                cache: 'no-store',
                headers: authHeaders(),
              });
              let cbody = null;
              try { cbody = await cm.json(); } catch {}
              if (!cm.ok || !cbody?.ok) {
                throw makeApiError(cm.status, cbody, 'Failed to commit exported file.');
              }
              meta = { token: cbody.token, size: cbody.size, modTimeMs: cbody.modTimeMs };
              committedTokens.set(name, meta);
            },
            async abort() {
              if (closed) return;
              closed = true;
              await fetchImpl(`${state.origin}/local-api/writes/${encodeURIComponent(writeId)}`, {
                method: 'DELETE',
                mode: 'cors',
                cache: 'no-store',
                headers: authHeaders(),
              }).catch(() => {});
            },
          };
        },
      };
    }

    return {
      kind: 'directory',
      __isLocalHelper: true,
      get name() {
        return state.scopes?.export?.name || 'Local Helper';
      },
      async queryPermission() {
        return state.status === 'connected' && state.scopes?.export?.configured ? 'granted' : 'prompt';
      },
      async requestPermission() {
        if (state.status === 'connected' && state.scopes?.export?.configured) return 'granted';
        return 'denied';
      },
      async getFileHandle(name, { create = false } = {}) {
        if (state.status !== 'connected') {
          throw makeApiError(409, { code: 'scope_not_configured', error: 'Local helper is not connected.' });
        }
        if (!create) {
          const res = await fetchImpl(`${state.origin}/local-api/export/exists?name=${encodeURIComponent(name)}`, {
            method: 'GET',
            mode: 'cors',
            cache: 'no-store',
            headers: authHeaders(),
          });
          let body = null;
          try { body = await res.json(); } catch {}
          if (!res.ok || !body?.ok) {
            throw makeApiError(res.status, body, 'Failed to check file existence.');
          }
          if (!body.exists) {
            throw new DOMException('File not found', 'NotFoundError');
          }
          const existingMeta = { token: body.token, size: body.size, modTimeMs: body.modTimeMs };
          committedTokens.set(name, existingMeta);
          return makeFileHandle(name, existingMeta);
        }
        return makeFileHandle(name, null);
      },
      async removeEntry(name) {
        const entry = committedTokens.get(name);
        if (!entry?.token) return;
        committedTokens.delete(name);
        await fetchImpl(`${state.origin}/local-api/files/${encodeURIComponent(entry.token)}?scope=${scope}`, {
          method: 'DELETE',
          mode: 'cors',
          cache: 'no-store',
          headers: authHeaders(),
        }).catch(() => {});
      },
    };
  }

  function makeRangeFile(entry, scope = 'watch', request = fetchImpl, verify) {
    const size = Number(entry.size) || 0;
    const name = entry.name || entry.relPath || 'recording.mp4';
    const lower = name.toLowerCase();
    const type = lower.endsWith('.mkv')
      ? 'video/x-matroska'
      : lower.endsWith('.webm')
        ? 'video/webm'
        : lower.endsWith('.mov')
          ? 'video/quicktime'
          : 'video/mp4';
    const token = entry.token;
    return {
      name,
      relPath: entry.relPath || name,
      size,
      lastModified: Number(entry.modTimeMs) || 0,
      type,
      __isLocalHelperFile: true,
      slice(start = 0, end = size) {
        const s = Math.max(0, Math.floor(start));
        const e = Math.min(size, Math.floor(end));
        return {
          size: Math.max(0, e - s),
          async arrayBuffer() {
            if (e <= s) return new ArrayBuffer(0);
            const res = await request(
              `${state.origin}/local-api/files/${encodeURIComponent(token)}?scope=${encodeURIComponent(scope)}`,
              {
                method: 'GET',
                mode: 'cors',
                cache: 'no-store',
                headers: authHeaders({ Range: `bytes=${s}-${e - 1}` }),
                signal: verify?.signal,
              },
            );
            if (res.status !== 206 && res.status !== 200) {
              let body = null;
              if (!res.ok) {
                try { body = await res.json(); } catch {}
              }
              throw makeApiError(res.status, body, `Range read failed (${res.status})`);
            }
            if (verify) {
              const expected = `bytes ${s}-${e - 1}/${size}`;
              if (res.status !== 206 || res.headers.get('Content-Range') !== expected ||
                  Number(res.headers.get('Content-Length')) !== e - s) {
                await res.body?.cancel().catch(() => {});
                throw new Error('无法核对成片，请检查文件是否完整。');
              }
              const data = await res.arrayBuffer();
              if (data.byteLength !== e - s) throw new Error('成片读取不完整。');
              return data;
            }
            return res.arrayBuffer();
          },
        };
      },
    };
  }

  async function listFiles(scope = 'watch', request = fetchImpl) {
    if (state.status !== 'connected') {
      throw makeApiError(409, { code: 'scope_not_configured', error: 'Local helper is not connected.' });
    }
    const res = await request(`${state.origin}/local-api/files?scope=${encodeURIComponent(scope)}`, {
      method: 'GET',
      mode: 'cors',
      cache: 'no-store',
      headers: authHeaders(),
    });
    let body = null;
    try { body = await res.json(); } catch {}
    if (!res.ok || !body?.ok) {
      throw makeApiError(res.status, body, 'Failed to list files.');
    }
    return Array.isArray(body.files) ? body.files : [];
  }

  function createWatchDirectoryHandle() {
    const scope = 'watch';
    return {
      kind: 'directory',
      __isLocalHelper: true,
      get name() {
        return state.scopes?.watch?.name || 'Local Helper';
      },
      async queryPermission({ mode = 'read' } = {}) {
        if (mode !== 'read') return 'denied';
        return state.status === 'connected' && state.scopes?.watch?.configured ? 'granted' : 'prompt';
      },
      async requestPermission({ mode = 'read' } = {}) {
        if (mode !== 'read') return 'denied';
        return state.status === 'connected' && state.scopes?.watch?.configured ? 'granted' : 'denied';
      },
      async *entries() {
        const items = await listFiles(scope);
        for (const item of items) {
          if (!item.ready) continue;
          const key = item.relPath || item.name;
          const fileObj = makeRangeFile(item, scope);
          yield [key, {
            kind: 'file',
            name: item.name,
            relPath: key,
            readyVerified: true,
            __isLocalHelper: true,
            async getFile() {
              return fileObj;
            },
          }];
        }
      },
    };
  }

  function createRoomAutoCutDirectoryHandle({ localOnly = false } = {}) {
    const scope = 'room-auto-cut';
    const committedTokens = new Map();
    const {origin, token} = state;
    const {name, revision} = state.scopes?.roomAutoCut || {};
    // Pin this live handle to the pairing and folder that the user confirmed.
    // Earlier helpers did not return a revision. Keep their URLs unchanged.
    function checkFolder() {
      if (state.status !== 'connected' || state.origin !== origin || state.token !== token ||
          state.scopes?.roomAutoCut?.revision !== revision) {
        throw makeApiError(409, {code: 'room_folder_changed'});
      }
    }
    function request(url, init) {
      checkFolder();
      return fetchImpl(withCutRevision(url, revision), init);
    }

    function makeOutputFileHandle(relPath, fileName, initialMeta = null) {
      let committed, checkedCopy;
      const metadata = () => committed || initialMeta || committedTokens.get(relPath);
      const isMarker = fileName === '.apex-local-cut-v1';
      const readWhole = (entry, signal) => readFileFromDescriptor({
        kind: 'local-helper', scope, token: entry.token, name: fileName, lastModified: entry.modTimeMs,
      }, request, signal);
      async function readCommittedVideo(read, signal) {
        const saved = committed;
        if (!saved?.token || !(saved.size > 0)) throw new Error('成片尚未写完。');
        const check = async () => {
          const current = await checkOutputExists(relPath, signal);
          checkFolder();
          if (committed !== saved || !current.exists || current.kind !== 'file' || current.token !== saved.token ||
              current.size !== saved.size || current.modTimeMs !== saved.modTimeMs ||
              (saved.roomUploadReady && !current.roomUploadReady)) {
            throw makeApiError(409, {code: 'saved_clip_changed', error: '成片已更改，请先检查文件。'});
          }
        };
        await check();
        const result = await read(saved);
        await check();
        return result;
      }
      return {
        kind: 'file',
        name: fileName,
        relPath,
        __isLocalHelper: true,
        toSerializableDescriptor() {
          const cur = metadata();
          if (!cur?.token) return null;
          return {
            kind: 'local-helper',
            scope,
            token: cur.token,
            ...(cur.roomUploadReady && { roomUploadReady: true }),
            relPath,
            name: fileName,
            size: cur.size,
            lastModified: cur.modTimeMs,
          };
        },
        async getFile(signal) {
          if (isMarker) {
            return new File([''], fileName, { type: 'text/plain', lastModified: Date.now() });
          }
          const cur = metadata();
          if (!cur?.token) {
            throw new DOMException('File not found', 'NotFoundError');
          }
          if (!committed || !/\.(mp4|webm)$/i.test(fileName)) return readWhole(cur, signal);
          return readCommittedVideo(saved => checkedCopy || readWhole(saved, signal), signal);
        },
        async verifySavedVideo(measure, signal) {
          return readCommittedVideo(async saved => {
            if (localOnly || saved.roomUploadReady) {
              return measure(makeRangeFile({ ...saved, name: fileName, relPath }, scope, request, { signal }));
            }
            const file = await readWhole(saved, signal);
            if (file.size !== saved.size) throw new Error('成片读取不完整。');
            const duration = await measure(file);
            checkedCopy = file;
            return duration;
          }, signal);
        },
        async createWritable() {
          if (isMarker) {
            return { async write() {}, async close() {}, async abort() {} };
          }
          if (state.status !== 'connected') {
            throw makeApiError(409, { code: 'scope_not_configured', error: 'Local helper is not connected.' });
          }
          const cr = await request(`${state.origin}/local-api/writes`, {
            method: 'POST',
            mode: 'cors',
            cache: 'no-store',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ scope, relPath, name: fileName }),
          });
          let created = null;
          try { created = await cr.json(); } catch {}
          if (!cr.ok || !created?.id) {
            throw makeApiError(cr.status, created, 'Failed to create room auto-cut write session.');
          }
          const writeId = created.id;
          let closed = false;
          let cursor = 0;
          return {
            async write(chunk) {
              if (closed) throw new Error('Write session already closed.');
              let offset = cursor;
              let payload = chunk;
              if (chunk && typeof chunk === 'object' && chunk.type === 'write') {
                offset = chunk.position ?? cursor;
                payload = chunk.data;
              }
              if (typeof payload === 'string') {
                payload = new TextEncoder().encode(payload);
              }
              const wr = await fetchImpl(`${state.origin}/local-api/writes/${encodeURIComponent(writeId)}?offset=${offset}`, {
                method: 'PUT',
                mode: 'cors',
                cache: 'no-store',
                headers: authHeaders(),
                body: payload,
              });
              let wbody = null;
              try { wbody = await wr.json(); } catch {}
              if (!wr.ok || !wbody?.ok) {
                throw makeApiError(wr.status, wbody, 'Failed to write chunk.');
              }
              const len = payload?.byteLength ?? payload?.size ?? 0;
              cursor = offset + len;
            },
            async close() {
              if (closed) return;
              closed = true;
              const cm = await fetchImpl(`${state.origin}/local-api/writes/${encodeURIComponent(writeId)}/commit`, {
                method: 'POST',
                mode: 'cors',
                cache: 'no-store',
                headers: authHeaders(),
              });
              let cbody = null;
              try { cbody = await cm.json(); } catch {}
              if (!cm.ok || !cbody?.ok) {
                throw makeApiError(cm.status, cbody, 'Failed to commit file.');
              }
              checkedCopy = null;
              committed = { token: cbody.token, size: cbody.size, modTimeMs: cbody.modTimeMs, roomUploadReady: cbody.roomUploadReady };
              committedTokens.set(relPath, committed);
            },
            async abort() {
              if (closed) return;
              closed = true;
              await fetchImpl(`${state.origin}/local-api/writes/${encodeURIComponent(writeId)}`, {
                method: 'DELETE',
                mode: 'cors',
                cache: 'no-store',
                headers: authHeaders(),
              }).catch(() => {});
            },
          };
        },
      };
    }

    async function checkOutputExists(relPath, signal) {
      const res = await request(
        `${state.origin}/local-api/room-auto-cut/exists?path=${encodeURIComponent(relPath)}`,
        {
          method: 'GET',
          mode: 'cors',
          cache: 'no-store',
          headers: authHeaders(),
          signal,
        },
      );
      let body = null;
      try { body = await res.json(); } catch {}
      if (!res.ok || !body?.ok) {
        throw makeApiError(res.status, body, 'Failed to inspect output path.');
      }
      return body;
    }

    function makeOutputSubdir(prefix) {
      const name = prefix.split('/').pop() || 'ApexLocalCut';
      return {
        kind: 'directory',
        name,
        __isLocalHelper: true,
        async getDirectoryHandle(childName, { create = false } = {}) {
          const childRel = `${prefix}/${childName}`;
          if (!create) {
            const info = await checkOutputExists(childRel);
            if (!info.exists || info.kind !== 'directory') {
              throw new DOMException('Directory not found', 'NotFoundError');
            }
          }
          return makeOutputSubdir(childRel);
        },
        async getFileHandle(fileName, { create = false } = {}) {
          const fileRel = `${prefix}/${fileName}`;
          if (fileName === '.apex-local-cut-v1') {
            return makeOutputFileHandle(fileRel, fileName, null);
          }
          if (!create) {
            const info = await checkOutputExists(fileRel);
            if (!info.exists || info.kind !== 'file') {
              throw new DOMException('File not found', 'NotFoundError');
            }
            const existingMeta = { token: info.token, size: info.size, modTimeMs: info.modTimeMs, roomUploadReady: info.roomUploadReady };
            committedTokens.set(fileRel, existingMeta);
            return makeOutputFileHandle(fileRel, fileName, existingMeta);
          }
          return makeOutputFileHandle(fileRel, fileName, null);
        },
        async removeEntry(fileName) {
          const fileRel = `${prefix}/${fileName}`;
          const entry = committedTokens.get(fileRel);
          if (!entry?.token) return;
          committedTokens.delete(fileRel);
          await request(`${state.origin}/local-api/files/${encodeURIComponent(entry.token)}?scope=${scope}`, {
            method: 'DELETE',
            mode: 'cors',
            cache: 'no-store',
            headers: authHeaders(),
          }).catch(() => {});
        },
      };
    }

    return {
      kind: 'directory',
      __isLocalHelper: true,
      name: name || 'Local Helper',
      cutRevision: revision,
      async queryPermission() {
        return state.status === 'connected' && state.scopes?.roomAutoCut?.configured ? 'granted' : 'prompt';
      },
      async requestPermission() {
        return state.status === 'connected' && state.scopes?.roomAutoCut?.configured ? 'granted' : 'denied';
      },
      async getDirectoryHandle(dirName) {
        if (dirName !== 'ApexLocalCut') {
          throw new DOMException('Directory not found', 'NotFoundError');
        }
        const res = await request(`${state.origin}/local-api/room-auto-cut/open`, {
          method: 'POST',
          mode: 'cors',
          cache: 'no-store',
          headers: authHeaders(),
        });
        let body = null;
        try { body = await res.json(); } catch {}
        if (!res.ok || !body?.ok) {
          if (body?.code === 'foreign_output_dir') {
            throw new Error('已有同名 ApexLocalCut 目录，未写入。请更换录像目录。');
          }
          throw makeApiError(res.status, body, 'Failed to initialize ApexLocalCut directory.');
        }
        return makeOutputSubdir('ApexLocalCut');
      },
      async *entries() {
        const items = await listFiles(scope, request);
        for (const item of items) {
          if (!item.ready) continue;
          const key = item.relPath || item.name;
          const fileObj = makeRangeFile(item, scope, request);
          yield [key, {
            kind: 'file',
            name: item.name,
            relPath: key,
            readyVerified: true,
            __isLocalHelper: true,
            async getFile() {
              return fileObj;
            },
          }];
        }
      },
    };
  }

  async function readFileFromDescriptor(descriptor, request = fetchImpl, signal) {
    if (!descriptor || descriptor.kind !== 'local-helper' || !descriptor.token) {
      throw new Error('Invalid local helper file descriptor.');
    }
    if (state.status !== 'connected') {
      throw makeApiError(409, { code: 'scope_not_configured', error: 'Local helper is not connected.' });
    }
    const scope = descriptor.scope || 'room-auto-cut';
    const res = await request(
      `${state.origin}/local-api/files/${encodeURIComponent(descriptor.token)}?scope=${encodeURIComponent(scope)}`,
      {
        method: 'GET',
        mode: 'cors',
        cache: 'no-store',
        headers: authHeaders(),
        signal,
      },
    );
    if (res.status === 404) {
      throw new DOMException('File not found', 'NotFoundError');
    }
    if (!res.ok) {
      let body = null;
      try { body = await res.json(); } catch {}
      throw makeApiError(res.status, body, 'Failed to read file from local helper.');
    }
    const blob = await res.blob();
    const fileName = descriptor.name || 'clip.mp4';
    const mime = fileName.toLowerCase().endsWith('.webm')
      ? 'video/webm'
      : fileName.toLowerCase().endsWith('.json')
        ? 'application/json'
        : 'video/mp4';
    return new File([blob], fileName, {
      type: mime,
      lastModified: Number(descriptor.lastModified) || Date.now(),
    });
  }

  function mediaMimeForName(fileName) {
    const lower = String(fileName || '').toLowerCase();
    if (lower.endsWith('.webm')) return 'video/webm';
    if (lower.endsWith('.mkv')) return 'video/x-matroska';
    if (lower.endsWith('.mov')) return 'video/quicktime';
    if (lower.endsWith('.json')) return 'application/json';
    return 'video/mp4';
  }

  function getRoomCacheConfig() {
    if (state.status !== 'connected') return null;
    if (!state.scopes?.roomCache?.configured) return null;
    if (!state.capabilities.includes('room-cache')) return null;
    return {
      origin: state.origin,
      token: state.token,
      dirName: state.scopes.roomCache.name || '',
    };
  }

  function buildRoomCacheClipUrl(roomId, clipId) {
    return `${state.origin}/local-api/cache/rooms/${encodeURIComponent(roomId)}/clips/${encodeURIComponent(clipId)}?token=${encodeURIComponent(state.token)}`;
  }

  async function getRoomCacheStats() {
    if (state.status !== 'connected') {
      throw makeApiError(409, { code: 'scope_not_configured', error: 'Local helper is not connected.' });
    }
    const res = await fetchImpl(`${state.origin}/local-api/cache/stats`, {
      method: 'GET',
      mode: 'cors',
      cache: 'no-store',
      headers: authHeaders(),
    });
    let body = null;
    try { body = await res.json(); } catch {}
    if (!res.ok || !body?.ok) {
      throw makeApiError(res.status, body, 'Failed to read cache stats.');
    }
    return body;
  }

  async function setRoomCacheMaxBytes(maxBytes) {
    if (state.status !== 'connected') {
      throw makeApiError(409, { code: 'scope_not_configured', error: 'Local helper is not connected.' });
    }
    const res = await fetchImpl(`${state.origin}/local-api/cache/config`, {
      method: 'POST',
      mode: 'cors',
      cache: 'no-store',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ maxBytes: Number(maxBytes) }),
    });
    let body = null;
    try { body = await res.json(); } catch {}
    if (!res.ok || !body?.ok) {
      throw makeApiError(res.status, body, 'Failed to update cache capacity limit.');
    }
    return body;
  }

  async function readCachedClipFile(roomId, clipId, name = 'clip.mp4') {
    if (state.status !== 'connected') return null;
    const res = await fetchImpl(
      `${state.origin}/local-api/cache/rooms/${encodeURIComponent(roomId)}/clips/${encodeURIComponent(clipId)}`,
      {
        method: 'GET',
        mode: 'cors',
        cache: 'no-store',
        headers: authHeaders(),
      },
    );
    if (res.status === 404 || res.status === 409) return null;
    if (!res.ok) {
      let body = null;
      try { body = await res.json(); } catch {}
      throw makeApiError(res.status, body, 'Failed to read cached clip from local helper.');
    }
    const blob = await res.blob();
    return new File([blob], name || 'clip.mp4', {
      type: mediaMimeForName(name),
      lastModified: Date.now(),
    });
  }

  function createCachedClipMedia({ roomId, clipId, name = 'clip.mp4', size = 0 }) {
    const mediaSize = Number(size) || 0;
    const mediaName = name || 'clip.mp4';
    const baseUrl = `${state.origin}/local-api/cache/rooms/${encodeURIComponent(roomId)}/clips/${encodeURIComponent(clipId)}`;
    return {
      __isLocalHelperCache: true,
      roomId,
      clipId,
      name: mediaName,
      size: mediaSize,
      type: mediaMimeForName(mediaName),
      url: buildRoomCacheClipUrl(roomId, clipId),
      slice(start = 0, end = mediaSize) {
        const s = Math.max(0, Math.floor(start));
        const e = Math.min(mediaSize, Math.floor(end));
        return {
          size: Math.max(0, e - s),
          async arrayBuffer() {
            if (e <= s) return new ArrayBuffer(0);
            const res = await fetchImpl(baseUrl, {
              method: 'GET',
              mode: 'cors',
              cache: 'no-store',
              headers: authHeaders({ Range: `bytes=${s}-${e - 1}` }),
            });
            if (res.status !== 206 && res.status !== 200) {
              let body = null;
              try { body = await res.json(); } catch {}
              throw makeApiError(res.status, body, `Range read failed (${res.status})`);
            }
            return res.arrayBuffer();
          },
        };
      },
      async toFile() {
        const file = await readCachedClipFile(roomId, clipId, mediaName);
        if (!file) {
          throw new DOMException('Cached clip not found', 'NotFoundError');
        }
        return file;
      },
    };
  }

  async function removeCachedClip(roomId, clipId) {
    if (state.status !== 'connected') return null;
    const res = await fetchImpl(
      `${state.origin}/local-api/cache/rooms/${encodeURIComponent(roomId)}/clips/${encodeURIComponent(clipId)}`,
      {
        method: 'DELETE',
        mode: 'cors',
        cache: 'no-store',
        headers: authHeaders(),
      },
    ).catch(() => null);
    if (!res?.ok) return null;
    try { return await res.json(); } catch { return { ok: true }; }
  }

  // One stream per viewing tab. Keeping it open also protects paused rooms
  // when a background browser throttles JavaScript timers.
  function watchRoomCache(roomId, EventSourceImpl = globalThis.EventSource) {
    if (!getRoomCacheConfig() || !state.capabilities.includes('room-cache-lifetime') ||
        typeof EventSourceImpl !== 'function') return null;
    const viewer = globalThis.crypto.randomUUID();
    const url = `${state.origin}/local-api/cache/rooms/${encodeURIComponent(roomId)}/presence/${viewer}`;
    const stream = new EventSourceImpl(`${url}?token=${encodeURIComponent(state.token)}`);
    return { viewer, close: () => stream.close() };
  }

  async function taskRequest(path, payload) {
    const offline = path === 'offline-cuts';
    if (state.status !== 'connected' || !state.capabilities.includes(offline ? 'offline-cut' : 'room-upload')) {
      throw new Error(offline ? '请先连接支持本机剪辑的桌面助手。' : '请先连接支持后台上传的桌面助手。');
    }
    const res = await fetchImpl(`${state.origin}/local-api/${path}`, {
      method: payload ? 'POST' : 'GET', mode: 'cors', cache: 'no-store', redirect: 'error',
      headers: authHeaders(payload ? { 'Content-Type': 'application/json' } : {}),
      signal: AbortSignal.timeout(12000),
      body: payload ? JSON.stringify(payload) : undefined,
    });
    const body = await res.json().catch(() => null);
    if (!res.ok || !body) throw makeApiError(res.status, body, offline ? '无法读取本机剪辑任务。' : '无法读取后台上传任务。');
    return body;
  }

  async function getRoomUploads() {
    const { jobs } = await taskRequest('room-uploads');
    if (!Array.isArray(jobs)) throw new Error('无法读取后台上传任务。');
    return jobs;
  }

  async function controlRoomUpload(id, action) {
    if (!/^[a-zA-Z0-9_-]+$/.test(id) || !['pause', 'resume', 'cancel'].includes(action)) {
      throw new Error('无法更改这个任务。');
    }
    return taskRequest('room-uploads/' + id, { action });
  }

  async function controlOfflineCuts(action, { id, revision } = {}) {
    if (action === 'start' && Number.isSafeInteger(revision) && revision >= 0) {
      return taskRequest('offline-cuts', { action, revision });
    }
    if (action === 'stop') return taskRequest('offline-cuts', { action });
    if (action === 'retry' && typeof id === 'string' && /^[a-f0-9]{32}$/.test(id)) {
      return taskRequest('offline-cuts', { action, id });
    }
    throw new Error('请重新打开桌面助手，确认剪辑任务。');
  }

  async function clearIdleCache() {
    if (!getRoomCacheConfig() || !state.capabilities.includes('room-cache-lifetime')) {
      throw new Error('请先连接新版桌面助手再清理缓存。');
    }
    const res = await fetchImpl(`${state.origin}/local-api/cache/idle`, {
      method: 'DELETE', mode: 'cors', cache: 'no-store', headers: authHeaders(),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok || !body?.ok) throw makeApiError(res.status, body, '无法清理缓存，请重新连接桌面助手。');
    return body;
  }

  async function clearRoomCache(roomId, viewer = '') {
    if (state.status !== 'connected') return null;
    const res = await fetchImpl(
      `${state.origin}/local-api/cache/rooms/${encodeURIComponent(roomId)}` + (viewer ? `?viewer=${encodeURIComponent(viewer)}` : ''),
      {
        method: 'DELETE',
        mode: 'cors',
        cache: 'no-store',
        headers: authHeaders(),
      },
    ).catch(() => null);
    if (!res?.ok) return null;
    try { return await res.json(); } catch { return { ok: true }; }
  }

  function subscribeWatch(onEvent, { scope = 'watch', cutRevision, EventSourceImpl = globalThis.EventSource } = {}) {
    if (state.status !== 'connected' || typeof EventSourceImpl !== 'function') {
      return () => {};
    }
    const url = `${state.origin}/local-api/watch?scope=${encodeURIComponent(scope)}&token=${encodeURIComponent(state.token)}`;
    const revision = scope === 'room-auto-cut' ? cutRevision ?? state.scopes?.roomAutoCut?.revision : undefined;
    const es = new EventSourceImpl(withCutRevision(url, revision));
    const forward = (eventName) => (ev) => {
      try {
        const data = JSON.parse(ev.data);
        onEvent?.({ event: eventName, data });
      } catch {}
    };
    const onSnap = forward('snapshot');
    const onFile = forward('file');
    es.addEventListener('snapshot', onSnap);
    es.addEventListener('file', onFile);
    return () => {
      try { es.removeEventListener('snapshot', onSnap); } catch {}
      try { es.removeEventListener('file', onFile); } catch {}
      try { es.close(); } catch {}
    };
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  // Safely consume pairing params from URL fragment on init without issuing any network call.
  consumeLocationFragment();

  return {
    getState,
    subscribe,
    connect,
    autoConnect,
    disconnect,
    syncStoredPairing,
    consumeLocationFragment,
    hasPreviousConnection: () => everConnected,
    pickDirectory,
    listFiles,
    createExportDirectoryHandle,
    createWatchDirectoryHandle,
    createRoomAutoCutDirectoryHandle,
    readFileFromDescriptor,
    getRoomCacheConfig,
    getRoomCacheStats,
    setRoomCacheMaxBytes,
    buildRoomCacheClipUrl,
    createCachedClipMedia,
    readCachedClipFile,
    removeCachedClip,
    watchRoomCache,
    startRoomUpload: payload => taskRequest('room-uploads', payload),
    getRoomUploads,
    controlRoomUpload,
    getOfflineCuts: () => taskRequest('offline-cuts'),
    controlOfflineCuts,
    clearIdleCache,
    clearRoomCache,
    subscribeWatch,
    isConnected: () => state.status === 'connected',
  };
}
