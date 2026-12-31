const RETRY_DELAYS_MS = [500, 1000, 2000, 4000];

function sleep(ms, signal) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new DOMException('已取消', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function apiRequest(origin, path, options = {}) {
  const url = new URL(path, origin).href;
  const response = await fetch(url, { mode: 'cors', ...options });
  let data = null;
  if (response.status !== 204) {
    try { data = await response.json(); } catch {}
  }
  if (!response.ok) {
    const error = new Error(data?.error || `请求失败 (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return data;
}

export async function fetchRoomConfig(origin, signal) {
  return apiRequest(origin, '/api/config', { method: 'GET', signal });
}

export async function createWorkspaceRoom(origin, { name, key = '' }, signal) {
  return apiRequest(origin, '/api/rooms/workspace', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, key }),
    signal,
  });
}

export async function joinWorkspaceIngest(origin, roomId, { name, pass }, signal) {
  return apiRequest(origin, `/api/rooms/${encodeURIComponent(roomId)}/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, pass }),
    signal,
  });
}

export async function leaveWorkspaceIngest(origin, roomId, token) {
  try {
    await apiRequest(origin, `/api/rooms/${encodeURIComponent(roomId)}/leave`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
  } catch {
    // Best-effort leave; room may already be expired or session already ended.
  }
}

export async function uploadChunkCrossOrigin(url, { token, generation, body, signal, onBytes = () => {}, rateBytesPerSec = 0 }) {
  signal?.throwIfAborted();
  if (rateBytesPerSec > 0) url += "?rate=" + rateBytesPerSec;
  if (typeof XMLHttpRequest === 'function') {
    await new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const abort = () => xhr.abort();
      xhr.open('PUT', url);
      xhr.responseType = 'json';
      xhr.timeout = 120000;
      if (generation) xhr.setRequestHeader('X-Clip-Generation', String(generation));
      xhr.setRequestHeader('Authorization', `Bearer ${token}`);
      let sent = 0;
      xhr.upload.onprogress = (event) => {
        if (event.loaded > sent) onBytes(event.loaded - sent);
        sent = event.loaded;
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) resolve();
        else {
          const err = new Error(xhr.response?.error || `分片上传失败 (${xhr.status})`);
          err.status = xhr.status;
          reject(err);
        }
      };
      xhr.onerror = xhr.ontimeout = () => {
        const err = new Error('网络传输中断，正在重试');
        err.transient = true;
        reject(err);
      };
      xhr.onabort = () => reject(signal?.reason || new DOMException('已取消', 'AbortError'));
      signal?.addEventListener('abort', abort, { once: true });
      xhr.onloadend = () => signal?.removeEventListener('abort', abort);
      try { xhr.send(body); }
      catch (error) { signal?.removeEventListener('abort', abort); reject(error); }
    });
  } else {
    const response = await fetch(url, {
      method: 'PUT',
      mode: 'cors',
      headers: { Authorization: `Bearer ${token}`, ...(generation && {'X-Clip-Generation': String(generation)}) },
      body,
      signal,
    });
    if (!response.ok) {
      let data = null;
      try { data = await response.json(); } catch {}
      const err = new Error(data?.error || `分片上传失败 (${response.status})`);
      err.status = response.status;
      throw err;
    }
    onBytes(body.size || body.byteLength || 0);
  }
}

export function createIngestConnection({
  origin,
  room,
  token,
  WebSocketImpl = globalThis.WebSocket,
  waitTimeoutMs = 60000,
  onClaim = () => {},
  onFatal = () => {},
} = {}) {
  let ws = null;
  let closed = false;
  let connected = false;
  let fatalError = null;
  let latestSnapshot = null;
  let reconnectTimer = null;
  let failures = 0;
  const observed = new Set();
  const clipReady = new Map();
  const activeSourceIds = new Set();
  const updateSource = clipId => send({ type: 'upload_sources', clipId, clipIds: [...activeSourceIds] });
  const waiters = new Set();

  function notifyWaiters() {
    for (const wake of [...waiters]) wake();
  }

  function hasUploadGrant(clipId) {
    if (!latestSnapshot) return false;
    return latestSnapshot.uploadFocus === clipId || (latestSnapshot.parallelUploads || []).includes(clipId);
  }

  function connect() {
    if (closed || fatalError) return;
    clearTimeout(reconnectTimer);
    const url = new URL(`/api/rooms/${encodeURIComponent(room)}/socket`, origin);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocketImpl(url.href);
    ws = socket;
    socket.onopen = () => {
      if (ws !== socket || closed) return;
      socket.send(JSON.stringify({
        token,
        mediaDeltas: true,
        sourceClipIds: [...activeSourceIds],
      }));
    };
    socket.onmessage = ({ data }) => {
      if (ws !== socket || closed) return;
      let msg;
      try { msg = JSON.parse(data); } catch { return; }
      if (Array.isArray(msg.members)) {
        failures = 0;
        connected = true;
        latestSnapshot = msg;
        clipReady.clear();
        for (const clip of msg.clips || []) {
          observed.add(clip.id);
          clipReady.set(clip.id, [...clip.ready]);
        }
        notifyWaiters();
      } else if (msg.type === 'handoff_claimed') {
        onClaim();
      } else if (msg.type === 'chunk_ready') {
        const bitmap = clipReady.get(msg.clipId);
        if (bitmap && msg.index >= 0 && msg.index < bitmap.length) {
          bitmap[msg.index] = true;
          notifyWaiters();
        }
      }
    };
    socket.onclose = ({ code }) => {
      if (ws !== socket || closed) return;
      connected = false;
      if (code === 4000 || code === 4001 || code === 4004 || ++failures >= 12) {
        fatalError = new Error(code === 4004 ? '复盘房已销毁或不存在' : '复盘房投递会话已失效，请重新连接原房间');
        fatalError.fatal = true;
        onFatal(fatalError);
        notifyWaiters();
        return;
      }
      reconnectTimer = setTimeout(connect, Math.min(4000, 600 * failures));
    };
  }

  function send(payload) {
    if (ws?.readyState === 1) {
      ws.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }

  async function waitUntil(predicate, signal, { isPaused = () => false, waitUnpaused = async () => {}, timeoutMs = waitTimeoutMs } = {}) {
    let deadlineAt = Date.now() + timeoutMs;
    while (true) {
      signal?.throwIfAborted();
      if (fatalError) throw fatalError;
      if (closed) throw new Error('投递连接已关闭');
      if (isPaused()) {
        await waitUnpaused(signal);
        signal?.throwIfAborted();
        if (fatalError) throw fatalError;
        if (closed) throw new Error('投递连接已关闭');
        deadlineAt = Date.now() + timeoutMs;
        continue;
      }
      if (predicate()) return;
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      }
      const outcome = await new Promise((resolve, reject) => {
        let timer = null;
        const wake = () => {
          cleanup();
          resolve('wake');
        };
        const onTimeout = () => {
          cleanup();
          resolve('timeout');
        };
        const onAbort = () => {
          cleanup();
          reject(signal.reason || new DOMException('已取消', 'AbortError'));
        };
        function cleanup() {
          clearTimeout(timer);
          waiters.delete(wake);
          signal?.removeEventListener('abort', onAbort);
        }
        waiters.add(wake);
        signal?.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(onTimeout, remaining);
      });
      if (outcome === 'timeout') {
        signal?.throwIfAborted();
        if (isPaused()) {
          await waitUnpaused(signal);
          deadlineAt = Date.now() + timeoutMs;
          continue;
        }
        if (fatalError) throw fatalError;
        if (closed) throw new Error('投递连接已关闭');
        if (predicate()) return;
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      }
    }
  }

  connect();

  return {
    get isClosed() { return closed || Boolean(fatalError); },
    async ensureConnected(signal) {
      await waitUntil(() => connected, signal);
    },
    async registerClip(metadata, fingerprint, signal = new AbortController().signal) {
      await waitUntil(() => connected, signal);
      const clip = await apiRequest(origin, `/api/rooms/${encodeURIComponent(room)}/clips`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ...metadata, fingerprint, preferDirect: false }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
      });
      if (clip.cloudPurged || clip.recoverable) return this.restoreClip(clip.id, fingerprint, signal);
      clipReady.set(clip.id, [...clip.ready]);
      activeSourceIds.add(clip.id);
      updateSource(clip.id);
      return clip;
    },
    async restoreClip(clipId, fingerprint, signal = new AbortController().signal) {
      try {
        await waitUntil(() => connected, signal);
        const clip = await apiRequest(origin, `/api/rooms/${encodeURIComponent(room)}/clips/${encodeURIComponent(clipId)}/restore`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ fingerprint }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
        });
        clipReady.set(clip.id, [...clip.ready]);
        activeSourceIds.add(clip.id);
        updateSource(clip.id);
        return clip;
      } catch (error) {
        updateSource(clipId);
        throw error;
      }
    },
    async uploadClipFile({ clip, file, signal, reserveUpload = async () => {}, getRateBytesPerSec = () => 0, isPaused = () => false, waitUnpaused = async () => {}, waitTimeoutMs: uploadWaitTimeoutMs = waitTimeoutMs, onProgress = () => {} }) {
      try {
        const chunkSize = clip.chunkSize || 4 * 1024 * 1024;
        const totalChunks = clip.ready.length;
        if (!clipReady.has(clip.id)) clipReady.set(clip.id, [...clip.ready]);
        const inFlightBytes = new Map();

        function emitProgress() {
          const bitmap = clipReady.get(clip.id) || [];
          let uploaded = 0;
          for (let i = 0; i < totalChunks; i++) {
            const start = i * chunkSize;
            const len = Math.min(chunkSize, file.size - start);
            if (bitmap[i]) uploaded += len;
            else uploaded += Math.min(len, inFlightBytes.get(i) || 0);
          }
          onProgress(file.size > 0 ? Math.min(1, uploaded / file.size) : 1);
        }

        for (let index = 0; index < totalChunks; index++) {
          let attempt = 0;
          while (true) {
            signal?.throwIfAborted();
            if (isPaused()) await waitUnpaused(signal);
            if (clipReady.get(clip.id)?.[index]) break;
            await waitUntil(() => {
              if (!connected) return false;
              const current = latestSnapshot.clips.find(c => c.id === clip.id);
              if (!current && !observed.has(clip.id)) return false;
              if (current && (current.cloudGen || 0) < (clip.cloudGen || 0)) return false;
              if (!current || current.cloudPurged || current.cloudGen !== clip.cloudGen) {
                throw new Error('片段已删除或中转缓存已变更，请检查原房间');
              }
              return hasUploadGrant(clip.id) || clipReady.get(clip.id)?.[index];
            }, signal, { isPaused, waitUnpaused, timeoutMs: uploadWaitTimeoutMs });
            if (clipReady.get(clip.id)?.[index]) break;
            if (isPaused()) await waitUnpaused(signal);
            const start = index * chunkSize;
            const end = Math.min(start + chunkSize, file.size);
            const chunkBlob = file.slice(start, end);
            const url = new URL(`/api/rooms/${encodeURIComponent(room)}/clips/${encodeURIComponent(clip.id)}/chunks/${index}`, origin).href;
            inFlightBytes.set(index, 0);
            try {
              await reserveUpload(chunkBlob.size, signal);
              if (isPaused()) await waitUnpaused(signal);
              await uploadChunkCrossOrigin(url, {
                token,
                generation: clip.cloudGen, body: chunkBlob,
                signal,
                rateBytesPerSec: getRateBytesPerSec(),
                onBytes: (delta) => {
                  inFlightBytes.set(index, (inFlightBytes.get(index) || 0) + delta);
                  emitProgress();
                },
              });
              inFlightBytes.delete(index);
              const latest = clipReady.get(clip.id);
              if (latest) latest[index] = true;
              emitProgress();
              break;
            } catch (error) {
              inFlightBytes.delete(index);
              emitProgress();
              if (signal?.aborted) throw error;
              if (error.status === 404 || error.status === 401 || error.status === 403 || fatalError) {
                throw error;
              }
              if (attempt >= RETRY_DELAYS_MS.length) throw error;
              await sleep(RETRY_DELAYS_MS[attempt++], signal);
            }
          }
        }
      } finally {
        activeSourceIds.delete(clip.id);
        updateSource(clip.id);
      }
    },
    async cancelOperation(operationId) {
      for (let attempt = 0; ; attempt++) {
        try {
          return await apiRequest(origin, '/api/rooms/' + encodeURIComponent(room) + '/cancel-upload', {
            method: 'POST', headers: {Authorization: 'Bearer ' + token, 'Content-Type':'application/json'},
            body: JSON.stringify({operationId}), signal: AbortSignal.timeout(5000),
          });
        } catch (error) {
          if (attempt >= RETRY_DELAYS_MS.length || [401,403,404].includes(error.status)) throw error;
          await sleep(RETRY_DELAYS_MS[attempt]);
        }
      }
    },
    deleteClip(clipId) {
      activeSourceIds.delete(clipId);
      send({ type: 'delete_clip', clipId });
    },
    async close({ leave = false } = {}) {
      if (closed) return;
      closed = true;
      clearTimeout(reconnectTimer);
      try { ws?.close(); } catch {}
      ws = null;
      notifyWaiters();
      if (leave) await leaveWorkspaceIngest(origin, room, token);
    },
  };
}
