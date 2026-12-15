const DEFAULT_CLOSE_TIMEOUT_MS = 1500;

export function createUploadClient({
  session,
  createWorker = () => new Worker(new URL("./upload-worker.mjs", import.meta.url), {type: "module"}),
  onBytes = () => {},
  onUploaded = () => {},
  onError = () => {},
  closeTimeoutMs = DEFAULT_CLOSE_TIMEOUT_MS,
}) {
  const sources = new Set();
  let worker = null;
  let paused = false;
  let closed = false;
  let lastPlan = "";
  let lastState = null;
  let lastConnected = false;
  let resolveClose = null;

  function ensureWorker() {
    if (worker || closed) return worker;
    try {
      worker = createWorker();
    } catch {
      onError("无法启动后台上传线程");
      return null;
    }
    worker.onmessage = ({data}) => {
      if (data.type === "closed") {
        resolveClose?.();
        return;
      }
      if (closed) return;
      switch (data.type) {
        case "upload_bytes":
          onBytes(data.bytes);
          break;
        case "uploaded":
          onUploaded(data.id, data.index);
          break;
        case "error":
          onError(data.error, data.id);
          break;
      }
    };
    worker.onerror = () => {
      if (!closed) onError("无法启动后台上传线程");
    };
    worker.postMessage({type: "init", session: {room: session.room, token: session.token}});
    if (paused) worker.postMessage({type: "pause"});
    return worker;
  }

  function postPlan() {
    if (!worker || closed) return;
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
    const update = {type: "state", clips, focus, parallel, drain};
    const signature = JSON.stringify(update);
    if (signature === lastPlan) return;
    lastPlan = signature;
    worker.postMessage(update);
  }

  return {
    attachSource(id, file) {
      if (closed) return;
      sources.add(id);
      const active = ensureWorker();
      active?.postMessage({type: "attach_source", id, file});
      postPlan();
    },
    removeSource(id) {
      if (!sources.delete(id) || closed) return;
      worker?.postMessage({type: "remove_source", id});
      postPlan();
    },
    sync(state, connected) {
      lastState = state;
      lastConnected = !!connected;
      postPlan();
    },
    pause() {
      if (paused || closed) return;
      paused = true;
      worker?.postMessage({type: "pause"});
    },
    resume() {
      if (closed || !paused) return;
      paused = false;
      postPlan();
      worker?.postMessage({type: "resume"});
    },
    async close() {
      if (closed) return;
      closed = true;
      paused = true;
      sources.clear();
      if (!worker) return;
      const active = worker;
      worker = null;
      active.onerror = null;
      await new Promise(resolve => {
        const timer = setTimeout(resolve, closeTimeoutMs);
        resolveClose = () => { clearTimeout(timer); resolve(); };
        active.postMessage({type: "close"});
      });
      resolveClose = null;
      active.terminate();
    },
  };
}
