export const DEFAULT_HELPER_ADDR = '127.0.0.1:18794';
export const DEFAULT_STORAGE_KEY = 'apex-local-cut.local-helper.v1';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);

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
    if (!origin && !token) return null;
    return {
      origin: origin || `http://${DEFAULT_HELPER_ADDR}`,
      addr: formatHelperAddr(origin || DEFAULT_HELPER_ADDR),
      token,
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
    }));
  } catch {}
}

/**
 * Create a passive-by-default local helper client.
 * Never issues network requests on construction; connections happen only when
 * `connect()` is invoked from an explicit user gesture.
 */
export function createLocalHelperClient({
  storage = globalThis.sessionStorage,
  storageKey = DEFAULT_STORAGE_KEY,
  fetchImpl = globalThis.fetch?.bind(globalThis),
  locationObj = globalThis.location,
  historyObj = globalThis.history,
  timeoutMs = 3500,
} = {}) {
  const listeners = new Set();
  const stored = readStoredPairing(storage, storageKey);
  let state = {
    status: 'disconnected', // 'disconnected' | 'paired_pending' | 'connecting' | 'connected' | 'auth_required' | 'error'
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

      writeStoredPairing(storage, storageKey, { origin, token: targetToken });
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

  function disconnect() {
    writeStoredPairing(storage, storageKey, null);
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
    disconnect,
    consumeLocationFragment,
    isConnected: () => state.status === 'connected',
  };
}
