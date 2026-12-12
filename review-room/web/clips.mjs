import {createClipLibrary} from "./clip-library.mjs";
import {fingerprintVideo} from "./file-fingerprint.mjs";
import {inspectVideo, mediaType} from "./media-preflight.mjs";
import {chunkRange, createChunkQueue} from "./transfer.mjs";

const byId = id => document.getElementById(id);

export function mountClips({session, player, request, send, showNotice}) {
  const base = `/api/rooms/${session.room}/clips`;
  const headers = {Authorization: "Bearer " + session.token};
  const localFiles = new Map();
  const cachedFiles = new Map();
  const uploaded = new Map();
  const mediaProgress = new Map();
  const reportedProgress = new Map();
  const picker = byId("clipPicker");
  const add = byId("addClips");
  const choose = byId("chooseVideo");
  const drop = byId("room");
  let state, worker, workerPlan, source, sourceUrl, readyClip, resolveClose;
  let connected = false;
  let disposed = false;
  let adding = false;

  const library = createClipLibrary({
    session, localFiles, cachedFiles, mediaProgress, send,
    async resumeUpload(id, file) {
      try {
        await restoreSource(id, file);
      } catch (error) {
        if (!disposed) showNotice(error.message);
      }
    },
    removeClip(id) {
      localFiles.delete(id);
      cachedFiles.delete(id);
      mediaProgress.delete(id);
      reportedProgress.delete(id);
      uploaded.delete(id);
    },
  });

  const uploadQueue = createChunkQueue(3, async ({clip, index, file}, signal) => {
    const [start, end] = chunkRange(clip, index);
    await request(`${base}/${clip.id}/chunks/${index}`, {
      method: "PUT", headers, signal, body: file.slice(start, end),
    });
    uploaded.get(clip.id)?.add(index);
  }, (_job, error) => showNotice(error.message));

  function planUploads() {
    const jobs = [];
    if (connected) for (const clip of state?.clips ?? []) {
      const file = localFiles.get(clip.id);
      if (!file || clip.id !== state.uploadFocus) continue;
      clip.ready.forEach((ready, index) => {
        if (!ready && !uploaded.get(clip.id)?.has(index)) {
          jobs.push([clip.id + ":" + index, {clip, index, file}]);
        }
      });
    }
    uploadQueue.update(jobs);
  }

  function postProgress(id, progress, deferred = false) {
    mediaProgress.set(id, {progress, deferred});
    const signature = progress + ":" + deferred;
    if (connected && reportedProgress.get(id) !== signature) {
      send({type: "media_progress", clipId: id, progress, deferred});
      reportedProgress.set(id, signature);
    }
  }

  function setPlayer() {
    const id = state?.activeClip;
    const file = localFiles.get(id) || cachedFiles.get(id);
    const active = state?.clips.find(clip => clip.id === id);
    const empty = byId("emptyStage");
    const status = byId("mediaStatus");
    if (empty.hidden !== Boolean(active)) empty.hidden = Boolean(active);
    const hideStatus = !active || Boolean(file);
    if (status.hidden !== hideStatus) status.hidden = hideStatus;
    if (active && !file) {
      const message = active.interrupted ? "上传中断，等待上传者重选原文件" :
        mediaProgress.get(id)?.deferred ? "本地缓存空间不足" :
        id === state.downloadFocus ? "当前复盘片段正在传输…" : "等待传输…";
      if (status.textContent !== message) status.textContent = message;
    }
    if (file === source && (!file || readyClip === id)) return;
    source = file;
    readyClip = file ? id : null;
    player.pause();
    if (sourceUrl) URL.revokeObjectURL(sourceUrl);
    if (file) {
      sourceUrl = URL.createObjectURL(file.slice(0, file.size, mediaType(active?.name ?? file.name) || ""));
      player.src = sourceUrl;
      player.hidden = false;
    } else {
      sourceUrl = null;
      player.src = "/silence.wav";
      player.hidden = true;
    }
    player.dispatchEvent(new Event("clipchange"));
  }

  function startWorker() {
    if (worker || !navigator.storage?.getDirectory || !navigator.locks) return;
    worker = new Worker(new URL("./opfs-worker.mjs", import.meta.url), {type: "module"});
    worker.onmessage = ({data}) => {
      if (data.type === "closed") {
        resolveClose?.();
      } else if (!disposed) {
        switch (data.type) {
          case "file":
            if (!state.clips.some(clip => clip.id === data.id)) break;
            cachedFiles.set(data.id, data.file);
            setPlayer();
            library.render(state, connected);
            break;
          case "progress":
            if (state.clips.some(clip => clip.id === data.id)) postProgress(data.id, data.progress, data.deferred);
            break;
          case "evicted":
            library.cancelPreview(data.id);
            cachedFiles.delete(data.id);
            setPlayer();
            break;
          case "error":
            showNotice(data.error);
            break;
        }
      }
    };
    worker.onerror = () => showNotice("无法启动本地视频缓存");
    worker.postMessage({type: "init", session});
  }

  function planDownloads() {
    const clips = state.clips.map(({id, name, size, chunkSize, ready}) => ({id, name, size, chunkSize, ready}));
    // A completed clip stays playable through OPFS if its uploader reloads.
    const localIds = state.clips.filter(clip =>
      localFiles.has(clip.id) || (clip.uploader === session.member && !clip.ready.every(Boolean))
    ).map(clip => clip.id);
    const update = {
      type: "state", clips, localIds, focus: state.downloadFocus, active: state.activeClip,
    };
    const signature = JSON.stringify(update);
    if (signature === workerPlan) return;
    workerPlan = signature;
    worker?.postMessage(update);
  }

  function attachSource(id, file) {
    localFiles.set(id, file);
    uploaded.set(id, new Set());
    if (connected) send({type: "upload_sources", clipIds: [...localFiles.keys()]});
    postProgress(id, 1);
    if (state.clips.some(clip => clip.id === id)) library.render(state, connected);
    planUploads();
    setPlayer();
  }

  async function restoreSource(id, file) {
    if (disposed || !connected) return;
    const clip = state.clips.find(item => item.id === id);
    if (!clip || clip.size !== file.size) throw new Error("所选文件与原文件不一致，请重新选择");
    const fingerprint = await fingerprintVideo(file);
    if (disposed || !connected) return;
    await request(`${base}/${id}/source`, {
      method: "POST", headers: {...headers, "Content-Type": "application/json"},
      body: JSON.stringify({fingerprint}),
    });
    if (!disposed) attachSource(id, file);
  }

  async function addFiles(files) {
    if (!connected || adding || disposed) return;
    adding = choose.disabled = add.disabled = true;
    const messages = [];
    try {
      for (const file of files) {
        if (disposed || !connected) break;
        byId("clipMessages").textContent = "正在校验 " + file.name;
        byId("clipMessages").hidden = false;
        try {
          const {metadata, warning} = await inspectVideo(file);
          let lastPercent = -1;
          const fingerprint = await fingerprintVideo(file, bytes => {
            if (disposed) throw new Error("已退出复盘房");
            const percent = Math.floor(bytes * 100 / file.size);
            if (lastPercent === percent) return;
            byId("clipMessages").textContent = "正在校验 " + percent + "% · " + file.name;
            lastPercent = percent;
          });
          if (disposed || !connected) break;
          const clip = await request(base, {
            method: "POST", headers: {...headers, "Content-Type": "application/json"},
            body: JSON.stringify({...metadata, fingerprint}),
          });
          if (disposed) break;
          attachSource(clip.id, file);
          if (warning) messages.push(`${file.name}：此视频可能需要软件解码，部分设备播放会卡顿`);
        } catch (error) {
          messages.push(`${file.name}：${error.message}`);
        }
      }
      if (disposed) return;
      byId("clipMessages").textContent = messages.join("\n");
      byId("clipMessages").hidden = messages.length === 0;
    } finally {
      adding = false;
      if (!disposed) choose.disabled = add.disabled = !connected;
    }
  }

  add.onclick = () => picker.click();
  picker.onchange = () => {
    addFiles([...picker.files]);
    picker.value = "";
  };
  drop.ondragover = event => {
    if (event.dataTransfer.types.includes("Files")) {
      event.preventDefault();
      event.dataTransfer.dropEffect = connected ? "copy" : "none";
    }
  };
  drop.ondrop = event => {
    if (!event.dataTransfer.files.length) return;
    event.preventDefault();
    addFiles([...event.dataTransfer.files]);
  };

  if (!navigator.storage?.getDirectory || !navigator.locks) {
    byId("clipMessages").textContent = "此浏览器不支持本地视频缓存，请在 HTTPS 下使用 Chrome 或 Edge";
    byId("clipMessages").hidden = false;
  }

  return {
    get readyClip() { return readyClip; },
    get sourceClipIds() { return [...localFiles.keys()]; },
    update(snapshot) {
      state = snapshot;
      if (!connected) {
        connected = true;
        reportedProgress.clear();
        startWorker();
        worker?.postMessage({type: "resume"});
      }
      choose.disabled = add.disabled = adding;
      library.render(state, connected);
      for (const clip of state.clips) {
        const update = mediaProgress.get(clip.id);
        if (update) postProgress(clip.id, update.progress, update.deferred);
      }
      planUploads();
      planDownloads();
      setPlayer();
    },
    stop() {
      connected = false;
      choose.disabled = add.disabled = true;
      if (state) library.render(state, connected);
      planUploads();
      worker?.postMessage({type: "pause"});
    },
    async dispose(remove = true) {
      disposed = true;
      connected = false;
      add.onclick = picker.onchange = drop.ondragover = drop.ondrop = null;
      // A replaced seat can rejoin this page before its old worker shuts down.
      // Release shared controls synchronously to keep the new session intact.
      library.close();
      localFiles.clear();
      cachedFiles.clear();
      state = null;
      setPlayer();
      byId("clipMessages").textContent = "";
      byId("clipMessages").hidden = true;
      if (worker) worker.onerror = null;
      await uploadQueue.close();
      if (worker) {
        await new Promise(resolve => {
          const timer = setTimeout(resolve, 1500);
          resolveClose = () => { clearTimeout(timer); resolve(); };
          worker.postMessage({type: "close", remove});
        });
        worker.terminate();
      }
    },
  };
}
