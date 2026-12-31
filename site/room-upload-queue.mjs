import { roomBasePath } from './review-room-links.mjs';
import { createIngestConnection, createWorkspaceRoom, joinWorkspaceIngest } from './room-upload-client.mjs';

const RATE_STORAGE_KEY = 'apex-local-cut.room-upload-rate';
const CREATE_KEY_STORAGE = 'review-room.create-key';
const BYTES_PER_MB = 1024 * 1024;

function normalizeRateMBps(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(Math.min(200, Math.max(0.25, n)) * 100) / 100;
}

function readStorage(key) {
  try { return globalThis.localStorage?.getItem(key) || ''; } catch { return ''; }
}

function writeStorage(key, value) {
  try { globalThis.localStorage?.setItem(key, value); } catch {}
}

function clearLegacyCreateKey() {
  try { globalThis.localStorage?.removeItem(CREATE_KEY_STORAGE); } catch {}
}

function readCreateKey() {
  clearLegacyCreateKey();
  try { return globalThis.sessionStorage?.getItem(CREATE_KEY_STORAGE) || ''; } catch { return ''; }
}

function writeCreateKey(value) {
  clearLegacyCreateKey();
  try { globalThis.sessionStorage?.setItem(CREATE_KEY_STORAGE, value); } catch {}
}

function resolveRoomHref(pathOrUrl, origin) {
  const url = new URL(pathOrUrl, origin);
  const basePath = roomBasePath(url.origin);
  if (basePath !== '/' && (url.pathname === '/' || url.pathname === basePath.slice(0, -1))) {
    url.pathname = basePath;
  }
  return url.href;
}

export function createRoomUploadQueue({
  stager,
  createRoom = createWorkspaceRoom,
  joinIngest = joinWorkspaceIngest,
  connectIngest = createIngestConnection,
  onChange = () => {},
} = {}) {
  let seq = 0;
  const tasks = [];
  const encodeWaitQueue = [];
  const uploadWaitQueue = [];
  let encodeRunning = false;
  let uploadRunning = false;
  let disposed = false;

  let target = null; // { mode, origin, room, pass, nickname, inviteUrl, openUrl, token, member, handoffClaimed }
  const sessions = new Set();
  let rateMBps = normalizeRateMBps(readStorage(RATE_STORAGE_KEY));
  let paused = false;
  const unpauseWaiters = new Set();

  let available = 0;
  async function reserveUpload(bytes, signal) {
    while (rateMBps > 0) {
      signal.throwIfAborted();
      const delay = available - performance.now();
      if (delay <= 0) {
        available = performance.now() + bytes * 1000 / (rateMBps * BYTES_PER_MB);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, Math.min(delay, 150)));
    }
  }

  function emit() {
    onChange(snapshot());
  }

  function snapshot() {
    return {
      target: target ? {
        mode: target.mode, expired: target.connection?.isClosed,
        origin: target.origin,
        room: target.room,
        pass: target.pass,
        nickname: target.nickname,
        inviteUrl: target.inviteUrl,
        openUrl: target.openUrl,
        handoffClaimed: target.handoffClaimed,
      } : null,
      rateMBps,
      paused,
      tasks: tasks.map((t) => ({
        id: t.id, room: t.session.room,
        sourceId: t.sourceId,
        sourceName: t.sourceName,
        clipId: t.clipId,
        start: t.clip.start,
        end: t.clip.end,
        duration: t.clip.end - t.clip.start,
        format: t.batch.output?.format || 'mp4',
        status: t.status,
        encodeProgress: t.encodeProgress,
        uploadProgress: t.uploadProgress,
        reused: t.reused,
        remoteClipId: t.remoteClipId,
        error: t.error,
        canRetry: t.status === 'failed' || t.status === 'cancelled',
        canCancel: t.status === 'queued' || t.status === 'encoding' || t.status === 'uploading',
        canReupload: t.status === 'completed' && Boolean(t.staged),
      })),
    };
  }

  function waitUnpaused(signal) {
    if (!paused) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const wake = () => {
        cleanup();
        resolve();
      };
      const onAbort = () => {
        cleanup();
        reject(signal.reason || new DOMException('已取消', 'AbortError'));
      };
      function cleanup() {
        unpauseWaiters.delete(wake);
        signal?.removeEventListener('abort', onAbort);
      }
      unpauseWaiters.add(wake);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  async function bindRoom({ mode, origin, room, pass = '', nickname, key = '' }) {
    const cleanName = String(nickname || '').trim();
    if (!cleanName) throw new Error('请输入昵称');
    let res;
    if (mode === 'create') {
      res = await createRoom(origin, { name: cleanName, key });
      if (key) writeCreateKey(key);
    } else {
      res = await joinIngest(origin, room, { name: cleanName, pass });
    }
    const inviteUrl = resolveRoomHref(res.invite, origin);
    const openUrl = res.handoffUrl ? resolveRoomHref(res.handoffUrl, origin) : inviteUrl;
    const claim = new URL(openUrl);
    if (res.handoffUrl) claim.hash += "&attempt=" + crypto.randomUUID();
    target = {
      mode,
      origin,
      room: res.room,
      pass: res.pass,
      nickname: cleanName,
      inviteUrl,
      openUrl: claim.href,
      token: res.token,
      member: res.member,
      handoffClaimed: mode !== 'create',
    };
    // Eagerly open ingest socket so newly created rooms stay alive and ready.
    const session = target;
    sessions.add(session);
    // A viewing seat is independent of this ingest. Only offer the exact
    // registered Blob to another tab on the same origin and in this room.
    if (origin === globalThis.location?.origin && globalThis.BroadcastChannel) {
      try {
        const channel = session.localCopies = new BroadcastChannel('apex-upload/' + session.room);
        channel.onmessage = ({data}) => {
          if (data?.type !== 'lookup' || !data.id || disposed) return;
          const task = tasks.find(t => t.session === session && t.remoteClipId === data.id &&
            (t.status === 'uploading' || t.status === 'completed'));
          const file = task?.staged?.file;
          if (file && file.size === data.size) {
            channel.postMessage({type: 'copy', id: data.id, blob: file.slice()});
          }
        };
      } catch { /* Sharing is optional. The room can still use the relay. */ }
    }
    session.connection = connectIngest({
      origin, room: session.room, token: session.token,
      onFatal: emit,
      onClaim: () => markHandoffOpened(session),
    });
    emit();
    return snapshot().target;
  }

  function markHandoffOpened(session = target) {
    if (!session) return;
    session.handoffClaimed = true;
    session.openUrl = session.inviteUrl;
    emit();
  }

  function enqueue({ batch, clips, source }) {
    if (disposed) throw new Error('上传队列已关闭');
    if (!target) throw new Error('请先配置目标复盘房');
    const added = [];
    const uploadBatch = crypto.randomUUID();
    for (const [index, clip] of clips.entries()) {
      const task = {
        session: target, uploadBatch, operationId: crypto.randomUUID(),
        id: `room-upload-${++seq}`,
        sourceId: batch.sourceId,
        sourceName: source?.file?.name || 'recording.mp4',
        clipId: clip.id,
        clip: { id: clip.id, start: clip.start, end: clip.end },
        index,
        batch,
        source,
        status: 'queued',
        encodeProgress: 0,
        uploadProgress: 0,
        reused: false,
        remoteClipId: null,
        error: null,
        staged: null,
        controller: null,
      };
      tasks.push(task);
      encodeWaitQueue.push(task);
      added.push(task.id);
    }
    emit();
    pumpEncode();
    return added;
  }

  async function pumpEncode() {
    if (encodeRunning || disposed) return;
    encodeRunning = true;
    try {
      while (encodeWaitQueue.length && !disposed) {
        if (paused) break;
        const task = encodeWaitQueue.shift();
        if (!task || task.status !== 'queued') continue;
        if (task.staged) {
          task.encodeProgress = 1;
          uploadWaitQueue.push(task);
          emit();
          pumpUpload();
          continue;
        }
        task.status = 'encoding';
        task.error = null;
        const controller = task.controller = new AbortController();
        emit();
        try {
          const staged = await stager.stage({
            batch: task.batch,
            clip: task.clip,
            source: task.source,
            index: task.index,
            signal: task.controller.signal,
            onEncodeProgress: (p) => {
              if (controller !== task.controller || controller.signal.aborted) return;
              task.encodeProgress = Math.max(0, Math.min(1, Number(p) || 0));
              emit();
            },
          });
          if (task.controller.signal.aborted) staged.release?.();
          task.controller.signal.throwIfAborted();
          if (task.digest && task.digest !== staged.fingerprint) {
            staged.release?.();
            throw new Error('源文件已变化，请确认后重新分享');
          }
          task.digest = staged.fingerprint;
          task.status = 'queued';
          task.staged = staged;
          task.reused = staged.reused;
          task.encodeProgress = 1;
          task.controller = null;
          uploadWaitQueue.push(task);
          emit();
          // Immediately hand off to the upload pipeline while loop starts next clip encode!
          pumpUpload();
        } catch (error) {
          task.controller = null;
          if (controller.signal.aborted || task.status === 'cancelled' || error?.name === 'AbortError') {
            task.status = 'cancelled';
            task.error = '已取消';
          } else {
            task.status = 'failed';
            task.error = error?.message || String(error);
          }
          emit();
        }
      }
    } finally {
      encodeRunning = false;
      if (!disposed && !paused && encodeWaitQueue.length) pumpEncode();
    }
  }

  async function pumpUpload() {
    if (uploadRunning || disposed) return;
    uploadRunning = true;
    try {
      while (uploadWaitQueue.length && !disposed) {
        if (paused) break;
        const task = uploadWaitQueue.shift();
        if (!task || task.status !== 'queued' || !task.staged) continue;
        task.status = 'uploading';
        task.uploadProgress = 0;
        task.error = null;
        const controller = task.controller = new AbortController();
        emit();
        try {
          const conn = task.session.connection;
          const { signal } = task.controller;
          await conn.ensureConnected(signal);
          const remoteClip = task.restoreExistingId
            ? await conn.restoreClip(task.restoreExistingId, task.staged.fingerprint, signal)
            : await conn.registerClip({
                ...task.staged.metadata, uploadBatch: task.uploadBatch, operationId: task.operationId,
              }, task.staged.fingerprint, signal);
          task.remoteClipId = remoteClip.id;
          emit();
          await conn.uploadClipFile({
            clip: remoteClip,
            file: task.staged.file,
            signal: task.controller.signal,
            reserveUpload,
            getRateBytesPerSec: () => (rateMBps > 0 ? Math.round(rateMBps * BYTES_PER_MB) : 0),
            isPaused: () => paused,
            waitUnpaused,
            onProgress: (p) => {
              if (controller !== task.controller || controller.signal.aborted) return;
              task.uploadProgress = Math.max(0, Math.min(1, Number(p) || 0));
              emit();
            },
          });
          task.controller.signal.throwIfAborted();
          task.restoreExistingId = remoteClip.id;
          task.status = 'completed';
          task.uploadProgress = 1;
          task.controller = null;
          emit();
        } catch (error) {
          const wasAborted = task.status === 'cancelled' || task.controller?.signal.aborted || error?.name === 'AbortError';
          task.controller = null;
          if (wasAborted) {
            if (!task.restoreExistingId) {
              const conn = task.session.connection;
              try {
                const result = conn.cancelOperation
                  ? await conn.cancelOperation(task.operationId)
                  : conn.deleteClip(task.remoteClipId);
                if (result?.completed) {
                  task.remoteClipId = task.restoreExistingId = result.id;
                  task.status = 'completed';
                  task.uploadProgress = 1;
                  task.error = null;
                  emit();
                  continue;
                }
                task.remoteClipId = null;
                task.operationId = crypto.randomUUID();
              } catch (failure) {
                task.status = 'failed';
                task.error = '取消未确认，请检查原房间：' + failure.message;
                emit();
                continue;
              }
            }
            task.status = 'cancelled';
            task.error = '已取消';
          } else {
            task.status = 'failed';
            task.error = error?.message || String(error);
          }
          emit();
        } finally {
          task.staged?.release?.();
        }
      }
    } finally {
      uploadRunning = false;
      if (!disposed && !paused && uploadWaitQueue.length) pumpUpload();
    }
  }

  function cancel(taskId) {
    const task = tasks.find((t) => t.id === taskId);
    if (!task || !['queued', 'encoding', 'uploading'].includes(task.status)) return;
    if (!task.controller) task.staged?.release?.();
    task.status = task.controller ? 'cancelling' : 'cancelled';
    task.error = '已取消';
    for (const pending of [encodeWaitQueue, uploadWaitQueue]) {
      const index = pending.indexOf(task);
      if (index >= 0) pending.splice(index, 1);
    }
    task.controller?.abort(new DOMException('用户取消上传', 'AbortError'));
    emit();
  }

  function retry(taskId) {
    const task = tasks.find((t) => t.id === taskId);
    if (!task || !['failed', 'cancelled'].includes(task.status)) return;
    task.status = 'queued';
    task.error = null;
    task.uploadProgress = 0;
    if (task.staged?.release || task.staged?.reused === 'disk') task.staged = null;
    if (task.staged) {
      uploadWaitQueue.push(task);
      emit();
      pumpUpload();
    } else {
      task.encodeProgress = 0;
      encodeWaitQueue.push(task);
      emit();
      pumpEncode();
    }
  }

  function reupload(taskId) {
    const task = tasks.find((t) => t.id === taskId);
    if (!task || !task.staged || task.status !== 'completed') return;
    task.restoreExistingId = task.remoteClipId;
    task.status = 'queued';
    task.error = null;
    task.uploadProgress = 0;
    task.staged = null;
    encodeWaitQueue.push(task);
    emit();
    pumpEncode();
  }

  function setRateMBps(next) {
    rateMBps = normalizeRateMBps(next);
    writeStorage(RATE_STORAGE_KEY, String(rateMBps));
    emit();
  }

  function setPaused(next) {
    paused = Boolean(next);
    if (!paused) {
      for (const wake of [...unpauseWaiters]) wake();
      pumpEncode();
      pumpUpload();
    }
    emit();
  }

  function hasActiveWork() {
    const busy = tasks.some((t) => ['queued', 'encoding', 'uploading', 'cancelling'].includes(t.status));
    const unclaimedNewRoom = [...sessions].some(s => s.mode === 'create' && !s.handoffClaimed);
    return busy || unclaimedNewRoom;
  }

  async function dispose() {
    disposed = true;
    for (const session of sessions) session.localCopies?.close();
    for (const task of tasks) {
      if (['queued', 'encoding', 'uploading'].includes(task.status)) {
        task.controller?.abort(new DOMException('页面关闭', 'AbortError'));
      }
    }
    await Promise.all([...sessions].map(s => s.connection.close({ leave: false })));
    await stager?.dispose?.();
  }

  return {
    get target() { return snapshot().target; },
    get savedCreateKey() { return readCreateKey(); },
    snapshot,
    bindRoom,
    markHandoffOpened,
    enqueue,
    cancel,
    retry,
    reupload,
    setRateMBps,
    setPaused,
    hasActiveWork,
    dispose,
  };
}
