import {computeUploadConcurrency, createUploadPipeline} from "./upload-pipeline.mjs";

const DEFAULT_CLOSE_TIMEOUT_MS = 1500;
const WORKER_ERROR_MESSAGE = "无法启动后台上传线程";

export function createUploadClient({
  session,
  createWorker = () => new Worker(new URL("./upload-worker.mjs", import.meta.url), {type: "module"}),
  onBytes = () => {},
  onUploaded = () => {},
  onError = () => {},
  hardwareConcurrency,
  closeTimeoutMs = DEFAULT_CLOSE_TIMEOUT_MS,
}) {
  const sources = new Map();
  const workers = [];
  const retiring = new Set();
  let targetWorkers = computeUploadConcurrency({hardwareConcurrency});
  let workerCap = targetWorkers;
  let nextTaskId = 0;
  let closed = false;
  let lastState = null;
  let lastConnected = false;
  let lastPlanSignature = "";

  function closeSlot(slot) {
    if (slot.closed) return Promise.resolve();
    slot.closed = true;
    const index = workers.indexOf(slot);
    if (index >= 0) workers.splice(index, 1);
    slot.worker.onerror = null;
    const closing = new Promise(resolve => {
      const timer = setTimeout(resolve, closeTimeoutMs);
      slot.resolveClose = () => { clearTimeout(timer); resolve(); };
      slot.worker.postMessage({type: "close"});
    }).finally(() => {
      slot.resolveClose = null;
      slot.worker.terminate();
      retiring.delete(closing);
    });
    retiring.add(closing);
    return closing;
  }

  function retireExcessWorkers() {
    while (workers.length > workerCap) {
      const idleIndex = workers.findLastIndex(slot => slot.pending.size === 0);
      if (idleIndex < 0) return;
      closeSlot(workers[idleIndex]);
    }
  }

  function spawnWorker() {
    if (closed) return null;
    let worker;
    try {
      worker = createWorker();
    } catch {
      return null;
    }
    const slot = {worker, pending: new Map(), closed: false, resolveClose: null};
    worker.onmessage = ({data}) => {
      if (data.type === "closed") {
        slot.resolveClose?.();
        return;
      }
      if (closed || slot.closed) return;
      switch (data.type) {
        case "upload_bytes":
          onBytes(data.bytes);
          break;
        case "done": {
          const task = slot.pending.get(data.taskId);
          if (!task) break;
          slot.pending.delete(data.taskId);
          task.resolve();
          retireExcessWorkers();
          break;
        }
        case "failed": {
          const task = slot.pending.get(data.taskId);
          if (!task) break;
          slot.pending.delete(data.taskId);
          task.reject(new Error(data.error || "中转上传失败"));
          retireExcessWorkers();
          break;
        }
        case "error":
          onError(data.error, data.id);
          break;
      }
    };
    worker.onerror = () => {
      if (slot.closed) return;
      slot.closed = true;
      const index = workers.indexOf(slot);
      if (index >= 0) workers.splice(index, 1);
      worker.onerror = null;
      const hadPending = slot.pending.size > 0;
      const tasks = [...slot.pending.values()];
      slot.pending.clear();
      worker.terminate();
      for (const task of tasks) task.reject(new Error(WORKER_ERROR_MESSAGE));
      if (!closed && !hadPending) onError(WORKER_ERROR_MESSAGE);
    };
    worker.postMessage({type: "init", session: {room: session.room, token: session.token}});
    for (const [id, file] of sources) {
      worker.postMessage({type: "attach_source", id, file});
    }
    workers.push(slot);
    return slot;
  }

  function acquireWorker() {
    const idle = workers.find(slot => slot.pending.size === 0);
    if (idle) return idle;
    if (workers.length < targetWorkers) {
      const created = spawnWorker();
      if (created) return created;
    }
    if (!workers.length) return null;
    return workers.reduce((best, slot) => slot.pending.size < best.pending.size ? slot : best);
  }

  function dispatchChunk({clip, index, signal}) {
    signal.throwIfAborted();
    const slot = acquireWorker();
    if (!slot) return Promise.reject(new Error(WORKER_ERROR_MESSAGE));
    const taskId = ++nextTaskId;
    return new Promise((resolve, reject) => {
      const abort = () => {
        if (!slot.pending.delete(taskId)) return;
        if (!slot.closed) slot.worker.postMessage({type: "cancel", taskId});
        retireExcessWorkers();
        reject(signal.reason);
      };
      const finish = fn => value => {
        signal.removeEventListener("abort", abort);
        fn(value);
      };
      slot.pending.set(taskId, {resolve: finish(resolve), reject: finish(reject)});
      signal.addEventListener("abort", abort, {once: true});
      slot.worker.postMessage({
        type: "upload",
        taskId,
        clip: {id: clip.id, size: clip.size, chunkSize: clip.chunkSize},
        index,
      });
    });
  }

  const pipeline = createUploadPipeline({
    concurrency: targetWorkers,
    dispatchChunk,
    onUploaded,
    onError: (id, error) => onError(error?.message || "中转上传失败", id),
  });

  function computeAdaptiveTarget(state, connected) {
    if (!connected || !state) return targetWorkers;
    const members = Array.isArray(state.members) ? state.members : [];
    const onlineMembers = members.filter(member => member.online).length || 1;
    const uploadLaneIds = new Set([state.uploadFocus, ...(state.parallelUploads ?? [])].filter(Boolean));
    const uploaders = new Set();
    for (const clip of state.clips ?? []) {
      if (uploadLaneIds.has(clip.id)) uploaders.add(clip.uploader || clip.id);
    }
    const activeUploaders = Math.max(1, uploaders.size);
    const downloadLaneIds = new Set([state.downloadFocus, ...(state.parallelDownloads ?? [])].filter(Boolean));
    const hasActiveDownload = (state.clips ?? []).some(clip =>
      downloadLaneIds.has(clip.id) &&
      !sources.has(clip.id) &&
      clip.progress?.[session.member] !== 1
    );
    return computeUploadConcurrency({
      onlineMembers,
      activeUploaders,
      hasActiveDownload,
      hardwareConcurrency,
    });
  }

  function applySync() {
    if (closed) return;
    const nextTarget = computeAdaptiveTarget(lastState, lastConnected);
    if (nextTarget !== targetWorkers) {
      targetWorkers = nextTarget;
      pipeline.setConcurrency(targetWorkers);
    }
    const clips = lastConnected && lastState
      ? lastState.clips.filter(clip => sources.has(clip.id)).map(clip => ({
        id: clip.id,
        size: clip.size,
        chunkSize: clip.chunkSize,
        ready: clip.ready,
        preferDirect: !!clip.preferDirect,
        relayNeeded: clip.preferDirect ? clip.relayNeeded : undefined,
      }))
      : [];
    const focus = lastConnected && lastState?.uploadFocus && sources.has(lastState.uploadFocus)
      ? lastState.uploadFocus : "";
    const parallel = lastConnected && Array.isArray(lastState?.parallelUploads)
      ? lastState.parallelUploads.filter(id => sources.has(id)) : [];
    const drain = !!(lastConnected && lastState?.drainUpload && focus);
    const hasRemainingWork = clips.some(clip =>
      clip.ready.some((ready, index) => !ready && (!clip.preferDirect || clip.relayNeeded?.[index]))
    );
    // Keep workers warm during temporary focus rotations while chunks remain,
    // but retire all idle workers once local uploads are 100% committed on server.
    workerCap = !lastConnected || !lastState || focus || parallel.length || hasRemainingWork
      ? targetWorkers : 0;
    retireExcessWorkers();
    const plan = {clips, focus, parallel, drain};
    const signature = JSON.stringify(plan);
    if (signature === lastPlanSignature) return;
    lastPlanSignature = signature;
    pipeline.update(plan);
  }

  return {
    attachSource(id, file) {
      if (closed) return;
      sources.set(id, file);
      for (const slot of workers) {
        slot.worker.postMessage({type: "attach_source", id, file});
      }
      pipeline.attachSource(id, file);
      applySync();
    },
    removeSource(id) {
      if (!sources.delete(id) || closed) return;
      pipeline.removeSource(id);
      for (const slot of workers) {
        slot.worker.postMessage({type: "remove_source", id});
      }
      applySync();
    },
    sync(state, connected) {
      lastState = state;
      lastConnected = !!connected;
      applySync();
    },
    pause() {
      if (closed) return;
      pipeline.pause();
    },
    resume() {
      if (closed) return;
      applySync();
      pipeline.resume();
    },
    async close() {
      if (closed) return;
      closed = true;
      sources.clear();
      await pipeline.close();
      const slots = [...workers];
      await Promise.all([...slots.map(closeSlot), ...retiring]);
    },
  };
}
