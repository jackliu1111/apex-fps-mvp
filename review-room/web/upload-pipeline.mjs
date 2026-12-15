import {chunkRange, createChunkQueue} from "./transfer.mjs";

const DEFAULT_CONCURRENCY = 3;
const DEFAULT_BYTE_FLUSH_MS = 120;

export function createUploadPipeline({
  uploadChunk,
  onBytes = () => {},
  onUploaded = () => {},
  onError = () => {},
  concurrency = DEFAULT_CONCURRENCY,
  byteFlushMs = DEFAULT_BYTE_FLUSH_MS,
  now = () => performance.now(),
}) {
  const sources = new Map();
  const uploaded = new Map();
  let state = {clips: [], focus: "", parallel: [], drain: false};
  let paused = false;
  let closed = false;
  let pendingBytes = 0;
  let lastFlush = now();

  function flushBytes() {
    if (!pendingBytes) return;
    const bytes = pendingBytes;
    pendingBytes = 0;
    lastFlush = now();
    onBytes(bytes);
  }

  function recordBytes(bytes) {
    if (!(bytes > 0)) return;
    pendingBytes += bytes;
    if (now() - lastFlush >= byteFlushMs) flushBytes();
  }

  const queue = createChunkQueue(concurrency, async ({clip, index, file}, signal) => {
    const [start, end] = chunkRange(clip, index);
    const body = file.slice(start, end);
    try {
      await uploadChunk({clip, index, body, signal, onBytes: recordBytes});
    } finally {
      flushBytes();
    }
    if (!signal.aborted && sources.get(clip.id) === file) {
      uploaded.get(clip.id)?.add(index);
      onUploaded(clip.id, index);
    }
  }, ({clip}, error) => onError(clip.id, error));

  function plan() {
    if (paused || closed) {
      queue.update([]);
      return;
    }
    const jobs = [];
    const byId = new Map((state.clips ?? []).map(clip => [clip.id, clip]));
    for (const id of new Set([state.focus, ...(state.parallel ?? [])])) {
      const clip = byId.get(id);
      const file = clip && sources.get(id);
      if (!file) continue;
      const done = uploaded.get(id);
      clip.ready.forEach((ready, index) => {
        if (clip.preferDirect && !clip.relayNeeded?.[index]) return;
        if (!ready && !done?.has(index)) {
          jobs.push([id + ":" + index, {clip, index, file}]);
        }
      });
    }
    const next = state.drain
      ? jobs.filter(([key, job]) => job.clip.id !== state.focus || queue.hasRunning(key))
      : jobs;
    queue.update(next);
  }

  return {
    attachSource(id, file) {
      if (closed) return;
      sources.set(id, file);
      uploaded.set(id, new Set());
      plan();
    },
    removeSource(id) {
      sources.delete(id);
      uploaded.delete(id);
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
    pause() {
      if (paused) return;
      paused = true;
      plan();
      flushBytes();
    },
    resume() {
      if (closed || !paused) return;
      paused = false;
      plan();
    },
    async close() {
      closed = paused = true;
      await queue.close();
      flushBytes();
      sources.clear();
      uploaded.clear();
    },
  };
}

export function bindUploadWorker(scope, {uploadChunk, concurrency, byteFlushMs, now} = {}) {
  let pipeline;
  scope.onmessage = async ({data}) => {
    try {
      switch (data.type) {
        case "init": {
          const {room, token} = data.session;
          const base = `/api/rooms/${room}/clips`;
          const headers = {Authorization: "Bearer " + token};
          pipeline = createUploadPipeline({
            concurrency,
            byteFlushMs,
            now,
            uploadChunk: ({clip, index, body, signal, onBytes}) =>
              uploadChunk(`${base}/${clip.id}/chunks/${index}`, {headers, body, signal, onBytes}),
            onBytes: bytes => scope.postMessage({type: "upload_bytes", bytes}),
            onUploaded: (id, index) => scope.postMessage({type: "uploaded", id, index}),
            onError: (id, error) => scope.postMessage({type: "error", id, error: error?.message || "中转上传失败"}),
          });
          break;
        }
        case "attach_source":
          pipeline?.attachSource(data.id, data.file);
          break;
        case "remove_source":
          pipeline?.removeSource(data.id);
          break;
        case "state":
          pipeline?.update(data);
          break;
        case "pause":
          pipeline?.pause();
          break;
        case "resume":
          pipeline?.resume();
          break;
        case "close":
          await pipeline?.close();
          pipeline = null;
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
