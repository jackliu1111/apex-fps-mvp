import {arrival, formatBytes, percent, rateLabel} from "./clip-status.mjs";
import {createPeerTransport} from "./peer-transport.mjs";
import {downloadFocus, downloadRoute, mountNetwork} from "./transfer-network.mjs";
import {createUploadClient} from "./upload-client.mjs";
import {createClipLibrary} from "./clip-library.mjs";
import {fingerprintVideo} from "./file-fingerprint.mjs";
import {inspectVideo, mediaType} from "./media-preflight.mjs";
import {updateFlow} from "./flow.js";
import {chunkRange} from "./transfer.mjs";

const byId = id => document.getElementById(id);

export function mountClips({session, memberRows, player, request, send, showNotice, setMode: changeMode, saveSession}) {
  const base = `/api/rooms/${session.room}/clips`;
  const headers = {Authorization: "Bearer " + session.token};
  const localFiles = new Map();
  const cachedFiles = new Map();
  const arrivals = new Map();
  const validating = new Map();
  const mediaProgress = new Map();
  const reportedProgress = new Map();
  const picker = byId("clipPicker");
  const add = byId("addClips");
  const choose = byId("chooseVideo");
  const example = byId("addExample");
  const drop = byId("room");
  let state, worker, workerPlan, source, sourceUrl, readyClip, resolveClose;
  let receiving = "";
  let connected = false;
  let disposed = false;
  let loadingExample = false;
  const pendingFiles = [];
  const addStatus = byId("addStatus");
  const uploadTitle = add.title;
  const emptyTitle = byId("emptyTitle"), emptyHint = byId("emptyHint");
  const emptyCopy = {title: emptyTitle.textContent, hint: emptyHint.textContent};
  let checking;
  let etaTimer;
  let lastNotice = "", noticeAt = -Infinity;

  let peers;
  const reads = new Map();
  const statusFor = id => peers?.status(id) || "relay";
  const routeFor = clip => downloadRoute(clip, session.member, statusFor);
  const network = mountNetwork({
    memberRows,
    memberId: session.member, status: statusFor,
    details: id => peers?.details(id) || {},
    retry: id => peers?.retry(id),
    sample: () => peers?.sample(),
    localTiming: () => arrivals.get(state?.activeClip)?.timing,
    setMode(value) {
      changeMode(value);
      // Stop sharing immediately on opt-out. Enabling waits for the
      // server to announce the capability to the room before negotiating.
      if (!value) stopPeers();
      if (connected) refreshRoutes();
    },
  });

  function stopPeers() {
    peers?.close();
    peers = undefined;
    for (const [token, controller] of reads) {
      controller.abort();
      worker?.postMessage({type: "direct_result", token});
    }
    reads.clear();
  }

  function updatePeers() {
    const self = state.members.find(m => m.id === session.member);
    if (!session.p2p || !self?.p2p) {
      if (peers) stopPeers();
      return;
    }
    peers ??= createPeerTransport({
      memberId: session.member, send,
      getSource(id) {
        const file = localFiles.get(id);
        const clip = file && state?.clips.find(c => c.id === id);
        if (!connected || !clip?.preferDirect || clip.uploader !== session.member) return;
        return {file, size: clip.size, chunkSize: clip.chunkSize};
      },
      onBytes: network.record,
      onChange() {
        if (connected && !disposed) refreshRoutes();
      },
    });
    peers.update(state);
  }

  async function readDirect({id, index, token}) {
    const link = peers;
    const clip = state.clips.find(c => c.id === id);
    const controller = new AbortController();
    reads.set(token, controller);
    try {
      if (!connected || !clip || !link || routeFor(clip) !== "direct") throw new Error();
      const [start, end] = chunkRange(clip, index);
      let last = -Infinity;
      const bytes = await link.request(clip.uploader, id, index, controller.signal, (received, length) => {
        const now = performance.now();
        if (received !== length && now - last < 120) return;
        last = now;
        worker.postMessage({type: "direct_progress", token, received});
      }, end - start);
      if (!controller.signal.aborted) worker.postMessage({type: "direct_result", token, bytes}, [bytes]);
    } catch {
      if (!controller.signal.aborted && !disposed) {
        worker.postMessage({type: "direct_result", token});
      }
    } finally {
      reads.delete(token);
    }
  }

  const library = createClipLibrary({
    session, memberRows, localFiles, cachedFiles, mediaProgress, arrivals, send, routeFor, showNotice,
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
      arrivals.delete(id);
      validating.delete(id);
      mediaProgress.delete(id);
      reportedProgress.delete(id);
      upload.removeSource(id);
    },
  });

  const upload = createUploadClient({
    session,
    onBytes: bytes => network.record({bytes, direction: "upload"}),
    onError: message => showNotice(message),
  });

  function planUploads() {
    upload.sync(state, connected);
  }

  function postProgress(id, progress, deferred = false) {
    mediaProgress.set(id, {progress, deferred});
    const clip = state.clips.find(c => c.id === id);
    const route = clip && !localFiles.has(id) ? routeFor(clip) : "";
    const signature = progress + ":" + deferred + ":" + route;
    if (connected && reportedProgress.get(id) !== signature) {
      send({type: "media_progress", clipId: id, progress, deferred, route: route === "connecting" ? "" : route});
      reportedProgress.set(id, signature);
    }
  }

  // Check decoding even for background items. The worker's 100% is only
  // a storage acknowledgement, never a room-wide playback acknowledgement.
  async function validate(id, file) {
    const check = {file};
    const started = performance.now();
    validating.set(id, check);
    try {
      await inspectVideo(file);
      if (disposed || validating.get(id) !== check) return;
      const timing = arrivals.get(id)?.timing;
      if (timing) timing.decodeMs = performance.now() - started;
      cachedFiles.set(id, file);
      validating.delete(id);
      postProgress(id, 1);
    } catch {
      if (disposed || validating.get(id) !== check) return;
      check.failed = true;
      postProgress(id, mediaProgress.get(id)?.progress || 0, true);
    }
    setPlayer();
    library.render(state, connected);
    if (connected) {
      planUploads();
      planDownloads();
    }
  }

  function renderWaiting(clip, status) {
    const {id, size} = clip;
    const route = routeFor(clip);
    const check = validating.get(id);
    const blocked = mediaProgress.get(id)?.deferred;
    const {received = 0, cached = 0, stable, sample} = arrivals.get(id) || {};
    const complete = received === size;
    const peer = state.members.find(m => m.id === clip.uploader);
    const recent = sample && performance.now() - sample.at < 3000;
    const stage = !connected ? "等待重连" : loadingExample && id === session.exampleClip ? "正在载入示例片段" :
      check?.failed ? "无法解码视频，请重试或更换浏览器" :
      blocked ? "本地空间不足，请清理后重试" : complete ? "正在完成缓存" :
      clip.interrupted && !recent ? "上传中断，等待分享者重选原文件" :
      route === "connecting" ? "正在尝试 P2P 直连" :
      route === "direct" ? "正在通过 P2P 直连接收" :
      (id === state.downloadFocus || state.parallelDownloads?.includes(id)) ? "正在通过腾讯云中转接收" : "等待传输";
    status.dataset.received = received;
    if (byId("receiveStage").textContent !== stage) byId("receiveStage").textContent = stage;
    byId("receiveSource").textContent = (peer?.name || "已离房") + " · " + (clip.displayName || clip.name);
    byId("receiveMeter").value = received / size;
    updateFlow(connected && !blocked && !check?.failed ? id : "", received, cached, size);
    byId("receivePercent").textContent = percent(received, size);
    byId("receiveBytes").textContent = "已接收 " + formatBytes(received) + " / " + formatBytes(size);
    byId("receiveCache").textContent = "已缓存 " + formatBytes(cached) + " · 断线后保留完整分片";
    byId("receiveETA").textContent = blocked || complete || !connected ? "" :
      "剩余 " + (recent && stable ? rateLabel(sample.rate, size - received).split(" · ")[1] : "正在计算");
    clearTimeout(etaTimer);
    if (recent && stable && connected && !complete) {
      etaTimer = setTimeout(() => {
        if (!disposed && state?.activeClip === id && !cachedFiles.has(id)) setPlayer();
      }, Math.max(1, sample.at + 3001 - performance.now()));
    }
    const retry = byId("retryCache");
    retry.hidden = !connected || !blocked || !!(check && !check.failed);
    retry.onclick = () => {
      if (check?.failed) validate(id, check.file);
      else worker?.postMessage({type: "retry", id});
      retry.hidden = true;
    };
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
    if (active && !file) renderWaiting(active, status);
    else updateFlow("");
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
          case "read_direct":
            readDirect(data);
            break;
          case "cancel_direct":
            reads.get(data.token)?.abort();
            break;
          case "relay_need":
            if (connected && state.clips.some(c => c.id === data.id)) {
              send({type: "relay_need", clipId: data.id, indices: data.indices});
            }
            break;
          case "relay_bytes":
            network.record({direction: "download", bytes: data.bytes});
            break;
          case "received":
            if (state.clips.some(c => c.id === data.id)) {
              const next = arrival(arrivals.get(data.id), data.received, data.cached, performance.now());
              arrivals.set(data.id, {...next, timing: data.timing});
              setPlayer();
              library.render(state, connected);
            }
            break;
          case "file":
            if (state.clips.some(clip => clip.id === data.id)) validate(data.id, data.file);
            break;
          case "progress":
            if (data.progress === 1) break;
            if (state.clips.some(clip => clip.id === data.id)) {
              postProgress(data.id, data.progress, data.deferred);
              setPlayer();
              if (connected && (data.deferred || data.id === receiving)) {
                receiving = "";
                planDownloads();
              }
            }
            break;
          case "evicted":
            validating.delete(data.id);
            arrivals.delete(data.id);
            library.cancelPreview(data.id);
            cachedFiles.delete(data.id);
            setPlayer();
            break;
          case "error":
            if (data.error !== lastNotice || performance.now() - noticeAt > 10000) {
              lastNotice = data.error;
              noticeAt = performance.now();
              showNotice(data.error);
            }
            break;
        }
      }
    };
    worker.onerror = () => showNotice("无法启动本地视频缓存");
    worker.postMessage({type: "init", session});
  }

  function hasActiveRelayUpload() {
    if (!connected || !state) return false;
    const laneIds = new Set([state.uploadFocus, ...(state.parallelUploads ?? [])].filter(Boolean));
    return state.clips.some(clip =>
      laneIds.has(clip.id) &&
      localFiles.has(clip.id) &&
      clip.ready.some((ready, index) => !ready && (!clip.preferDirect || clip.relayNeeded?.[index]))
    );
  }

  function planDownloads() {
    const clips = state.clips.map(clip => {
      const {id, name, size, chunkSize, ready, preferDirect} = clip;
      return {id, name, size, chunkSize, ready, preferDirect, route: routeFor(clip)};
    });
    // A completed clip stays playable through OPFS if its uploader reloads.
    const localIds = state.clips.filter(clip =>
      localFiles.has(clip.id) || (clip.uploader === session.member && !clip.ready.every(Boolean))
    ).map(clip => clip.id);
    receiving = downloadFocus(state, clips, mediaProgress, receiving);
    const parallel = (state.parallelDownloads ?? []).filter(id => !localIds.includes(id) &&
      clips.some(c => c.id === id && c.route === "relay"));
    const relayDownloadActive = parallel.length > 0 ||
      clips.some(c => c.id === receiving && c.route === "relay");
    const update = {
      type: "state", clips, localIds, focus: receiving, active: state.activeClip,
      parallel,
      drain: !!state.drainDownload && receiving === state.downloadFocus &&
        clips.some(clip => clip.id === receiving && clip.route === "relay"),
      limit: hasActiveRelayUpload() && relayDownloadActive ? 3 : 4,
    };
    const signature = JSON.stringify(update);
    if (signature === workerPlan) return;
    workerPlan = signature;
    worker?.postMessage(update);
  }

  function attachSource(id, file) {
    localFiles.set(id, file);
    upload.attachSource(id, file);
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

  function showCheck(file, index, percent = 0) {
    checking = {file, index, percent};
    const total = index + pendingFiles.length;
    const position = total > 1 ? index + "/" + total + " · " : "";
    const label = "正在校验 " + position + percent + "% · " + file.name;
    byId("clipMessages").textContent = label;
    emptyTitle.textContent = "正在准备录像 " + index + "/" + total;
    emptyHint.textContent = file.name;
    add.title = label + " · 点击可继续添加";
    addStatus.textContent = total > 1 ? index + "/" + total : percent + "%";
    add.style.setProperty("--checked", percent + "%");
  }

  // The stage, top bar and drag target share one serial
  // preflight queue. Another selection during hashing joins the same batch.
  async function addFiles(files, isExample = false) {
    if (!connected || disposed || !files.length) return;
    pendingFiles.push(...files);
    if (checking) {
      showCheck(checking.file, checking.index, checking.percent);
      return;
    }
    choose.querySelector("span").textContent = "继续添加";
    const messages = [];
    const feedback = byId("clipMessages");
    let index = 0;
    addStatus.hidden = false;
    example.disabled = true;
    drop.classList.add("checking");
    try {
      while (pendingFiles.length && connected && !disposed) {
        const file = pendingFiles.shift();
        showCheck(file, ++index);
        feedback.hidden = false;
        try {
          const {metadata, warning} = await inspectVideo(file);
          let lastPercent = -1;
          const fingerprint = await fingerprintVideo(file, bytes => {
            if (disposed || !connected) throw new Error("复盘房连接已关闭");
            const percent = Math.floor(bytes * 100 / file.size);
            if (lastPercent === percent) return;
            showCheck(file, index, percent);
            lastPercent = percent;
          });
          if (disposed) return;
          if (!connected) throw new Error("等待重连，请重新添加");
          const clip = await request(base, {
            method: "POST", headers: {...headers, "Content-Type": "application/json"},
            body: JSON.stringify({...metadata, fingerprint, preferDirect: !!session.p2p}),
          });
          if (disposed) return;
          if (isExample && index === 1) {
            session.exampleClip = clip.id;
            saveSession();
          }
          attachSource(clip.id, file);
          if (warning) messages.push(file.name + " · 此视频可能需要软件解码，部分设备播放会卡顿");
        } catch (error) {
          messages.push(file.name + " · " + error.message);
        }
      }
      if (disposed) return;
      if (pendingFiles.length) messages.push("连接中断，还有 " + pendingFiles.length + " 段未添加，请重连后重新选择。");
      feedback.textContent = messages.join("\n");
      feedback.hidden = !messages.length;
    } finally {
      pendingFiles.length = 0;
      checking = null;
      if (!disposed) clearCheck();
    }
  }

  function clearCheck() {
    emptyTitle.textContent = emptyCopy.title;
    emptyHint.textContent = emptyCopy.hint;
    choose.querySelector("span").textContent = "上传录像";
    drop.classList.remove("checking", "file-drop");
    addStatus.hidden = true;
    addStatus.textContent = "";
    add.title = uploadTitle;
    add.style.removeProperty("--checked");
    example.disabled = !connected || loadingExample;
  }

  add.onclick = () => picker.click();
  // Restore only an explicitly added example from this seat. A direct-only
  // sender loses its File on reload. The server verifies the original digest
  // on resume, even if the clip has been renamed or the example has changed.
  async function loadExample(id) {
    if (!connected || disposed || loadingExample || (!id && checking)) return;
    loadingExample = true;
    example.disabled = true;
    try {
      const response = await fetch("/replay.mp4");
      if (!response.ok) throw new Error();
      const file = new File([await response.blob()], "复盘示例.mp4", {type: "video/mp4"});
      if (disposed || !connected) return;
      if (id) await restoreSource(id, file);
      else if (!state.activeClip && !checking) await addFiles([file], true);
    } catch {
      if (!disposed) showNotice("示例加载失败，请重试或选择本机录像");
    } finally {
      loadingExample = false;
      if (!disposed) {
        example.disabled = !connected || !!checking;
        setPlayer();
      }
    }
  }
  example.onclick = () => loadExample();
  picker.onchange = () => {
    addFiles([...picker.files]);
    picker.value = "";
  };
  drop.ondragover = event => {
    if (event.dataTransfer.types.includes("Files")) {
      event.preventDefault();
      event.dataTransfer.dropEffect = connected ? "copy" : "none";
      drop.classList.toggle("file-drop", connected);
    }
  };
  drop.ondragleave = event => {
    if (!drop.contains(event.relatedTarget)) drop.classList.remove("file-drop");
  };
  drop.ondrop = event => {
    drop.classList.remove("file-drop");
    if (!event.dataTransfer.files.length) return;
    event.preventDefault();
    addFiles([...event.dataTransfer.files]);
  };

  if (!navigator.storage?.getDirectory || !navigator.locks) {
    byId("clipMessages").textContent = "此浏览器不支持本地视频缓存，请在 HTTPS 下使用 Chrome 或 Edge";
    byId("clipMessages").hidden = false;
  }

  function refreshRoutes() {
    network.update(state, !!session.p2p);
    library.render(state, connected);
    for (const clip of state.clips) {
      const update = mediaProgress.get(clip.id);
      if (update) postProgress(clip.id, update.progress, update.deferred);
    }
    planUploads();
    planDownloads();
    setPlayer();
  }

  return {
    onMessage(message) {
      if (!connected || !state) return;
      if (message.type === "arrangement_result") return library.editResult(message);
      if (message.type === "media_progress") {
        let selfCompleted = false;
        for (const clip of state.clips) {
          if (message.progress[clip.id]) {
            const wasReady = clip.progress?.[session.member] === 1;
            clip.progress = message.progress[clip.id];
            if (!wasReady && clip.progress?.[session.member] === 1) selfCompleted = true;
          }
        }
        if (selfCompleted) planUploads();
      } else if (message.type === "chunk_ready") {
        const clip = state.clips.find(c => c.id === message.clipId);
        if (clip?.ready[message.index] !== false) return;
        clip.ready[message.index] = true;
        if (localFiles.has(clip.id)) {
          planUploads();
          if (clip.ready.every(Boolean)) planDownloads();
        } else {
          planDownloads();
        }
      } else return;
      library.render(state, connected);
    },
    signal(message) { peers?.signal(message); },
    get readyClip() { return readyClip; },
    get sourceClipIds() { return [...localFiles.keys()]; },
    update(snapshot) {
      state = snapshot;
      const restart = !connected;
      if (restart) {
        connected = true;
        workerPlan = undefined;
        reportedProgress.clear();
        startWorker();
        const sample = state.clips.find(clip => clip.id === session.exampleClip);
        if (sample?.uploader === session.member && !localFiles.has(sample.id) && !sample.ready.every(Boolean)) {
          loadExample(sample.id);
        }
      }
      choose.disabled = add.disabled = false;
      example.disabled = loadingExample || !!checking;
      updatePeers();
      refreshRoutes();
      if (restart) {
        upload.resume();
        worker?.postMessage({type: "resume"});
      }
    },
    stop() {
      connected = false;
      updateFlow("");
      receiving = "";
      stopPeers();
      network.stop();
      choose.disabled = add.disabled = example.disabled = true;
      if (state) library.render(state, connected);
      upload.pause();
      planUploads();
      worker?.postMessage({type: "pause"});
    },
    async dispose(remove = true) {
      disposed = true;
      connected = false;
      pendingFiles.length = 0;
      clearCheck();
      example.disabled = false;
      add.onclick = example.onclick = picker.onchange = drop.ondragover = drop.ondragleave = drop.ondrop = null;
      // A replaced seat can rejoin this page before its old worker shuts down.
      // Release shared controls synchronously to keep the new session intact.
      stopPeers();
      clearTimeout(etaTimer);
      network.close();
      byId("retryCache").onclick = null;
      library.close();
      localFiles.clear();
      cachedFiles.clear();
      state = null;
      setPlayer();
      byId("clipMessages").textContent = "";
      byId("clipMessages").hidden = true;
      if (worker) worker.onerror = null;
      await Promise.all([
        upload.close(),
        worker ? new Promise(resolve => {
          const timer = setTimeout(resolve, 1500);
          resolveClose = () => { clearTimeout(timer); resolve(); };
          worker.postMessage({type: "close", remove});
        }).then(() => worker.terminate()) : Promise.resolve(),
      ]);
    },
  };
}
