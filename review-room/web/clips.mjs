import {fingerprintVideo} from "./file-fingerprint.mjs";
import {inspectVideo, mediaType} from "./media-preflight.mjs";
import {chunkRange, createChunkQueue} from "./transfer.mjs";

const byId = id => document.getElementById(id);
const percent = value => Math.floor(value * 100) + "%";

export function mountClips({session, player, request, send, showNotice}) {
  const base = `/api/rooms/${session.room}/clips`;
  const headers = {Authorization: "Bearer " + session.token};
  const localFiles = new Map();
  const cachedFiles = new Map();
  const uploaded = new Map();
  const mediaProgress = new Map();
  const reportedProgress = new Map();
  const rows = new Map();
  const list = byId("clipList");
  const picker = byId("clipPicker");
  const add = byId("addClips");
  const drop = byId("room");
  let state, worker, workerPlan, source, sourceUrl, readyClip, dragged, resolveClose;
  let connected = false;
  let disposed = false;
  let adding = false;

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
    byId("mediaStatus").hidden = Boolean(file);
    const active = state?.clips.find(clip => clip.id === id);
    byId("mediaStatus").textContent = active?.interrupted ? "当前复盘片段上传中断，等待上传者重选原文件" :
      id ? "当前复盘片段正在传输…" : "添加视频开始联机复盘";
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
            break;
          case "progress":
            if (state.clips.some(clip => clip.id === data.id)) postProgress(data.id, data.progress, data.deferred);
            break;
          case "evicted":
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

  function createRow(id) {
    const row = document.createElement("li");
    row.className = "clip-row";
    row.draggable = true;
    row.dataset.clipId = id;

    const select = document.createElement("button");
    select.type = "button";
    select.className = "clip-select secondary";
    select.onclick = () => send({type: "select_clip", clipId: id});
    const name = document.createElement("strong");
    const info = document.createElement("small");
    select.append(name, info);

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "secondary";
    remove.textContent = "删除";
    remove.onclick = () => send({type: "delete_clip", clipId: id});

    const resume = document.createElement("button");
    resume.type = "button";
    resume.className = "secondary";
    resume.textContent = "重选原文件";
    const resumePicker = document.createElement("input");
    resumePicker.type = "file";
    resumePicker.accept = ".mp4,.webm,.mkv";
    resumePicker.className = "resume-picker";
    resumePicker.hidden = true;
    const elements = {row, select, name, info, remove, resume, checkingSource: false};
    resume.onclick = () => resumePicker.click();
    resumePicker.onchange = async () => {
      const [file] = resumePicker.files;
      resumePicker.value = "";
      if (!file || !connected || disposed || resume.disabled) return;
      elements.checkingSource = true;
      resume.disabled = true;
      try {
        await resumeUpload(id, file);
      } catch (error) {
        showNotice(error.message);
      } finally {
        elements.checkingSource = false;
        resume.disabled = !connected;
      }
    };

    row.ondragstart = event => {
      dragged = id;
      event.dataTransfer.setData("text/plain", id);
      event.dataTransfer.effectAllowed = "move";
    };
    row.ondragover = event => {
      if (!dragged || dragged === id) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
    };
    row.ondragend = () => { dragged = null; };
    row.ondrop = event => {
      if (!dragged || dragged === id) return;
      event.preventDefault();
      const ids = state.clips.map(clip => clip.id);
      const from = ids.indexOf(dragged);
      const to = ids.indexOf(id);
      if (from >= 0 && to >= 0) {
        ids.splice(from, 1);
        ids.splice(to, 0, dragged);
        send({type: "reorder_clips", clipIds: ids});
      }
      dragged = null;
    };
    row.append(select, resume, resumePicker, remove);
    return elements;
  }

  function renderList() {
    const ids = new Set(state.clips.map(clip => clip.id));
    for (const [id, {row}] of rows) {
      if (!ids.has(id)) {
        row.remove();
        rows.delete(id);
        localFiles.delete(id);
        cachedFiles.delete(id);
        mediaProgress.delete(id);
        reportedProgress.delete(id);
        uploaded.delete(id);
      }
    }
    state.clips.forEach((clip, index) => {
      let elements = rows.get(clip.id);
      if (!elements) {
        elements = createRow(clip.id);
        rows.set(clip.id, elements);
      }
      const {row, name, info, select, remove, resume} = elements;
      const active = clip.id === state.activeClip;
      name.textContent = clip.name;
      const count = clip.ready.filter(Boolean).length;
      const progress = percent(count / clip.ready.length);
      info.textContent = count === clip.ready.length ? "已上传" :
        (clip.interrupted ? "上传中断 · " : "上传 ") + progress;
      resume.hidden = !clip.interrupted || clip.uploader !== session.member || localFiles.has(clip.id);
      select.setAttribute("aria-pressed", String(active));
      select.disabled = !connected;
      remove.disabled = !connected;
      remove.hidden = session.member !== state.host && session.member !== clip.uploader;
      resume.disabled = !connected || elements.checkingSource;
      row.draggable = connected;
      const previous = list.children[index];
      if (previous !== row) list.insertBefore(row, previous || null);
    });

    const active = state.clips.find(clip => clip.id === state.activeClip);
    const readiness = byId("clipReadiness");
    readiness.hidden = !active;
    if (!active) return;
    const members = state.members.filter(member => member.online);
    const count = members.filter(member => active.progress[member.id] === 1).length;
    byId("readinessSummary").textContent = `${count}/${members.length} 媒体就绪`;
    byId("readinessMembers").replaceChildren(...members.map(member => {
      const li = document.createElement("li");
      li.style.setProperty("--member-color", member.color);
      const progress = active.progress[member.id] ?? 0;
      const name = document.createElement("span");
      name.textContent = member.name + (member.id === session.member ? "（我）" : "");
      const label = document.createElement("small");
      label.textContent = progress === 1 ? "已就绪" : percent(progress);
      li.append(name, label);
      return li;
    }));
  }

  function attachSource(id, file) {
    localFiles.set(id, file);
    uploaded.set(id, new Set());
    if (connected) send({type: "upload_sources", clipIds: [...localFiles.keys()]});
    postProgress(id, 1);
    planUploads();
    setPlayer();
  }

  async function resumeUpload(id, file) {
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
    adding = add.disabled = true;
    const messages = [];
    try {
      for (const file of files) {
        try {
          const {metadata, warning} = await inspectVideo(file);
          const fingerprint = await fingerprintVideo(file);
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
      byId("clipMessages").textContent = messages.join("\n");
      byId("clipMessages").hidden = messages.length === 0;
    } finally {
      adding = false;
      add.disabled = !connected;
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
      add.disabled = adding;
      renderList();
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
      add.disabled = true;
      if (state) renderList();
      planUploads();
      worker?.postMessage({type: "pause"});
    },
    async dispose(remove = true) {
      disposed = true;
      connected = false;
      add.onclick = picker.onchange = drop.ondragover = drop.ondrop = null;
      await uploadQueue.close();
      if (worker) {
        await new Promise(resolve => {
          const timer = setTimeout(resolve, 1500);
          resolveClose = () => { clearTimeout(timer); resolve(); };
          worker.postMessage({type: "close", remove});
        });
        worker.terminate();
      }
      state = null;
      setPlayer();
    },
  };
}
