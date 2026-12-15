import {chunkRange, createChunkQueue} from "./transfer.mjs";

const DEFAULT_CONCURRENCY = 3;
const DEFAULT_BYTE_FLUSH_MS = 120;
const MAX_UPLOAD_WORKERS = 4;
const ROOM_UPLOAD_STREAM_BUDGET = 6;

export function computeUploadConcurrency({
  onlineMembers = 1,
  activeUploaders = 1,
  hasActiveDownload = false,
  hardwareConcurrency = globalThis.navigator?.hardwareConcurrency ?? MAX_UPLOAD_WORKERS,
} = {}) {
  const members = Math.max(1, Math.floor(onlineMembers) || 1);
  const uploaders = Math.max(1, Math.floor(activeUploaders) || 1);
  const cpuCap = Math.max(1, Math.min(MAX_UPLOAD_WORKERS, Math.floor(hardwareConcurrency) || MAX_UPLOAD_WORKERS));

  let target;
  if (uploaders === 1) {
    target = Math.min(MAX_UPLOAD_WORKERS, Math.max(2, members + 1));
  } else {
    target = Math.max(2, Math.floor(ROOM_UPLOAD_STREAM_BUDGET / uploaders));
  }

  if (hasActiveDownload) {
    // Keep relay uploads at <= 2 while downloading (paired with 3 relay downloads)
    // so total in-flight chunk requests stay at 5 < Chrome's 6-connection HTTP/1.1 cap.
    target = Math.min(target, 2);
  }

  return Math.max(1, Math.min(target, cpuCap));
}

function createByteBatcher(onBytes, byteFlushMs, now) {
  let pendingBytes = 0;
  let lastFlush = now();

  function flush() {
    if (!pendingBytes) return;
    const bytes = pendingBytes;
    pendingBytes = 0;
    lastFlush = now();
    onBytes(bytes);
  }

  function record(bytes) {
    if (!(bytes > 0)) return;
    pendingBytes += bytes;
    if (now() - lastFlush >= byteFlushMs) flush();
  }

  return {record, flush};
}

export function createUploadPipeline({
  uploadChunk,
  dispatchChunk,
  onBytes = () => {},
  onUploaded = () => {},
  onError = () => {},
  concurrency = DEFAULT_CONCURRENCY,
  byteFlushMs = DEFAULT_BYTE_FLUSH_MS,
  now = () => performance.now(),
}) {
  const sources = new Map();
  const uploaded = new Map();
  const uploadedGen = new Map();
  let state = {clips: [], focus: "", parallel: [], drain: false};
  let paused = false;
  let closed = false;
  const bytes = createByteBatcher(onBytes, byteFlushMs, now);

  const queue = createChunkQueue(concurrency, async ({clip, index, file}, signal) => {
    if (dispatchChunk) {
      await dispatchChunk({clip, index, signal});
    } else {
      const [start, end] = chunkRange(clip, index);
      const body = file.slice(start, end);
      try {
        await uploadChunk({clip, index, body, signal, onBytes: bytes.record});
      } finally {
        bytes.flush();
      }
    }
    if (!signal.aborted && sources.get(clip.id) === file && uploadedGen.get(clip.id) === (clip.cloudGen || 0)) {
      uploaded.get(clip.id)?.add(index);
      onUploaded(clip.id, index);
    }
  }, ({clip}, error, attempt) => onError(clip.id, error, attempt));

  function plan() {
    if (paused || closed) {
      queue.update([]);
      return;
    }
    const jobs = [];
    const byId = new Map((state.clips ?? []).map(clip => [clip.id, clip]));
    const allowed = new Set([state.focus, ...(state.parallel ?? [])].filter(Boolean));
    for (const id of allowed) {
      const clip = byId.get(id);
      const file = clip && sources.get(id);
      if (!file) continue;
      const gen = clip.cloudGen || 0;
      if (uploadedGen.get(id) !== gen) {
        uploadedGen.set(id, gen);
        uploaded.set(id, new Set());
      }
      const done = uploaded.get(id);
      clip.ready.forEach((ready, index) => {
        if (clip.preferDirect && !clip.relayNeeded?.[index]) return;
        if (!ready && !done?.has(index)) {
          jobs.push([`${id}:${gen}:${index}`, {clip, index, file}]);
        }
      });
    }
    const next = state.drain
      ? jobs.filter(([key, job]) => job.clip.id !== state.focus || queue.hasRunning(key))
      : jobs;
    // Server broadcasts chunk_ready (and revokes uploadFocus on the final chunk)
    // before HTTP 204 reaches the client. Once the server bitmap commits a chunk,
    // let its finishing PUT complete instead of tearing down the socket.
    queue.update(next, job => {
      const current = byId.get(job.clip.id);
      return Boolean(
        current &&
        sources.get(job.clip.id) === job.file &&
        (current.cloudGen || 0) === (job.clip.cloudGen || 0) &&
        current.ready[job.index]
      );
    });
  }

  return {
    attachSource(id, file) {
      if (closed) return;
      if (sources.get(id) !== file) {
        sources.set(id, file);
        uploaded.set(id, new Set());
        uploadedGen.delete(id);
      }
      plan();
    },
    removeSource(id) {
      sources.delete(id);
      uploaded.delete(id);
      uploadedGen.delete(id);
      plan();
    },
    update(nextState = {}) {
      if (closed) return;
      state = {
        clips: nextState.clips ?? [],
        focus: nextState.focus ?? "",
        parallel: nextState.parallel ?? [],
        drain: !!nextState.drain,
      };
      plan();
    },
    setConcurrency(limit) {
      if (closed) return;
      queue.setLimit(limit);
    },
    pause() {
      if (paused) return;
      paused = true;
      plan();
      bytes.flush();
    },
    resume() {
      if (closed || !paused) return;
      paused = false;
      plan();
    },
    async close() {
      closed = paused = true;
      await queue.close();
      bytes.flush();
      sources.clear();
      uploaded.clear();
      uploadedGen.clear();
    },
  };
}

export function bindUploadWorker(scope, {
  uploadChunk,
  byteFlushMs = DEFAULT_BYTE_FLUSH_MS,
  now = () => performance.now(),
} = {}) {
  const sources = new Map();
  const active = new Map();
  let base = "";
  let headers = {};
  let closed = false;
  const bytes = createByteBatcher(
    count => scope.postMessage({type: "upload_bytes", bytes: count}),
    byteFlushMs,
    now,
  );

  scope.onmessage = async ({data}) => {
    try {
      switch (data.type) {
        case "init": {
          const {room, token} = data.session;
          base = `/api/rooms/${room}/clips`;
          headers = {Authorization: "Bearer " + token};
          break;
        }
        case "attach_source":
          if (!closed) sources.set(data.id, data.file);
          break;
        case "remove_source":
          sources.delete(data.id);
          for (const task of active.values()) {
            if (task.clipId === data.id) task.controller.abort();
          }
          break;
        case "upload": {
          const {taskId, clip, index, rateBytesPerSec = 0} = data;
          const file = sources.get(clip.id);
          if (closed || !file) {
            scope.postMessage({type: "failed", taskId, id: clip.id, index, error: "原文件不可用"});
            break;
          }
          const controller = new AbortController();
          const [start, end] = chunkRange(clip, index);
          const body = file.slice(start, end);
          const reqHeaders = clip.cloudGen ? {...headers, "X-Clip-Generation": String(clip.cloudGen)} : headers;
          const done = (async () => {
            try {
              await uploadChunk(`${base}/${clip.id}/chunks/${index}`, {
                headers: reqHeaders,
                body,
                signal: controller.signal,
                onBytes: bytes.record,
                ...(rateBytesPerSec > 0 ? {rateBytesPerSec} : {}),
              });
              bytes.flush();
              if (!controller.signal.aborted) {
                scope.postMessage({type: "done", taskId, id: clip.id, index});
              }
            } catch (error) {
              bytes.flush();
              if (!controller.signal.aborted) {
                scope.postMessage({
                  type: "failed",
                  taskId,
                  id: clip.id,
                  index,
                  error: error?.message || "中转上传失败",
                  ...(error?.status !== undefined ? {status: error.status} : {}),
                });
              }
            } finally {
              active.delete(taskId);
            }
          })();
          active.set(taskId, {controller, clipId: clip.id, done});
          break;
        }
        case "cancel":
          active.get(data.taskId)?.controller.abort();
          break;
        case "close":
          closed = true;
          for (const task of active.values()) task.controller.abort();
          await Promise.allSettled([...active.values()].map(task => task.done));
          bytes.flush();
          sources.clear();
          break;
      }
    } catch (error) {
      if (data.type !== "close") {
        scope.postMessage({type: "error", id: data.id, error: error?.message || "中转上传失败"});
      }
    } finally {
      if (data.type === "close") scope.postMessage({type: "closed"});
    }
  };
}
