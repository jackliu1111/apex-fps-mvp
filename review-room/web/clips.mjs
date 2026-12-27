import {mountAutoCut} from "./auto-cut.mjs";
import {arrival, displayClipName, formatBytes, percent, rateLabel} from "./clip-status.mjs";
import {createPeerTransport} from "./peer-transport.mjs";
import {downloadFocus, downloadRoute, mountNetwork} from "./transfer-network.mjs";
import {createUploadClient} from "./upload-client.mjs";
import {mountRateControl} from "./rate-control.mjs";
import {saveFileHandle, loadFileHandle, loadRoomHandles, readSavedFile, removeFileHandle, clearRoomHandles} from "./handle-store.mjs";
import {confirmRecovery, localChecks, needsCopy, recoveryOrder} from "./recovery.mjs";
import {createClipLibrary} from "./clip-library.mjs";
import {fingerprintVideo} from "./file-fingerprint.mjs";
import {inspectVideo, mediaType} from "./media-preflight.mjs";
import {updateFlow} from "./flow.js";
import {chunkRange} from "./transfer.mjs";

const byId = id => document.getElementById(id);

export function mountClips({session, memberRows, player, request, send, showNotice, setMode: changeMode, saveSession, localHelper = null, uploads}) {
  const base = `/api/rooms/${session.room}/clips`;
  const headers = {Authorization: "Bearer " + session.token};
  const localFiles = new Map();
  const cachedFiles = new Map();
  const failedUploads = new Set();
  const assistantSources = new Map();
  const handingOff = new Set();
  const assisted = id => state?.clips.some(clip => clip.id === id && clip.assistantUploading);
  const sourceIds = () => [...localFiles.keys()].filter(id => !failedUploads.has(id) && !assisted(id));
  const updateSource = clipId => send({type: "upload_sources", clipId, clipIds: sourceIds()});
  const pendingHandles = new WeakMap();
  const arrivals = new Map();
  const validating = new Map();
  const checkLocal = localChecks(() => state?.activeClip);
  const checkingHandles = new Set();
  const restoredOriginals = new Set();
  const needsPermission = new Map();
  const waitingForHelper = new Set();
  const discarded = new Set();
  let handlesLoaded = false;
  const mediaProgress = new Map();
  const reportedProgress = new Map();
  const picker = byId("clipPicker");
  const add = byId("addClips");
  const choose = byId("chooseVideo");
  const example = byId("addExample");
  const drop = byId("room");
  let state, worker, workerPlan, source, sourceUrl, readyClip, resolveClose;
  let workerBackendKey = "";
  let cacheWatch;
  let switchingWorker = false;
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
  const manualPullIds = new Set();
  const rateControl = mountRateControl(() => {
    syncWorkerRateControl();
    if (connected) {
      refreshRoutes();
    }
  });
  function syncWorkerRateControl() {
    upload.setRateControl({
      bytesPerSec: rateControl.uploadBytesPerSec,
      paused: rateControl.state.pauseUpload,
    });
    worker?.postMessage({
      type: "rate_control",
      downloadBytesPerSec: rateControl.downloadBytesPerSec,
      pauseAutoDownload: rateControl.state.pauseAutoDownload,
      manualIds: [...manualPullIds],
    });
  }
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
      isUploadPaused: () => rateControl.state.pauseUpload,
      getUploadRate: () => rateControl.uploadBytesPerSec,
      getSource(id) {
        const file = localFiles.get(id);
        const clip = file && state?.clips.find(c => c.id === id);
        if (!connected || !clip?.preferDirect || clip.uploader !== session.member || handingOff.has(id) || clip.assistantUploading) return;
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
      }, end - start, rateControl.downloadBytesPerSec);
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
    needsPermission,
    async resumeUpload(id, file) {
      try {
        if (!file) {
          const handle = needsPermission.get(id);
          needsPermission.delete(id);
          file = await readHandle(handle, true);
          if (!file) return false;
        }
        await restoreSource(id, file);
        return true;
      } catch (error) {
        if (!disposed) showNotice(error.message);
        return false;
      }
    },
    async restoreCloud(id, fallbackFile) {
      try {
        return await restoreCloudClip(id, fallbackFile);
      } catch (error) {
        if (!disposed) showNotice(error.message);
        return null;
      }
    },
    removeClip(id) {
      localFiles.delete(id);
      cachedFiles.delete(id);
      arrivals.delete(id);
      validating.delete(id);
      restoredOriginals.delete(id);
      needsPermission.delete(id);
      checkingHandles.delete(id);
      waitingForHelper.delete(id);
      discarded.delete(id);
      mediaProgress.delete(id);
      reportedProgress.delete(id);
      failedUploads.delete(id);
      assistantSources.delete(id);
      handingOff.delete(id);
      upload.removeSource(id);
      void autoCut.removeClip(id).finally(() => removeFileHandle(session.room, id));
    },
  });

  const upload = createUploadClient({
    session,
    onBytes: bytes => network.record({bytes, direction: "upload"}),
    onError(message, id, error, attempt) {
      if (handingOff.has(id) || assisted(id)) return false;
      showNotice(message);
      if (!id || (![400, 401, 403, 404, 413, 507].includes(error?.status) && (attempt ?? 0) < 5)) return;
      // Keep the local file playable, but release this sender's lane until
      // the user explicitly resumes. A failed restore must allow takeover.
      failedUploads.add(id);
      upload.removeSource(id);
      if (connected) updateSource(id);
      planUploads();
      return false;
    },
  });
  upload.setRateControl({
    bytesPerSec: rateControl.uploadBytesPerSec,
    paused: rateControl.state.pauseUpload,
  });

  function planUploads() {
    const plan = state && handingOff.size
      ? {...state, clips: state.clips.filter(clip => !handingOff.has(clip.id))}
      : state;
    upload.sync(plan, connected);
    uploads?.refresh();
  }

  function postProgress(id, progress, deferred = false) {
    mediaProgress.set(id, {progress, deferred});
    const clip = state.clips.find(c => c.id === id);
    const route = clip && !localFiles.has(id) ? routeFor(clip) : "";
    const autoPaused = rateControl.state.pauseAutoDownload && !manualPullIds.has(id) && progress < 1;
    const signature = progress + ":" + deferred + ":" + route + ":" + autoPaused;
    if (connected && reportedProgress.get(id) !== signature) {
      send({type: "media_progress", clipId: id, progress, deferred, autoPaused, route: route === "connecting" ? "" : route});
      reportedProgress.set(id, signature);
    }
  }

  // Check decoding even for background items. The worker's 100% is only
  // a storage acknowledgement, never a room-wide playback acknowledgement.
  function verifyCopy(id, fingerprint) {
    return request(`${base}/${id}/verify`, {
      method: "POST", headers: {...headers, "Content-Type": "application/json"},
      body: JSON.stringify({fingerprint}),
    });
  }

  async function validate(id, file, reused = false) {
    const check = {file, reused};
    const started = performance.now();
    validating.set(id, check);
    try {
      await checkLocal(id, async () => {
        if (disposed || validating.get(id) !== check) return;
        if (reused) await verifyCopy(id, await fingerprintVideo(file));
        await inspectVideo(file);
      });
      if (disposed || validating.get(id) !== check) return;
      const timing = arrivals.get(id)?.timing;
      if (timing) timing.decodeMs = performance.now() - started;
      cachedFiles.set(id, file);
      validating.delete(id);
      postProgress(id, 1);
    } catch (error) {
      if (disposed || validating.get(id) !== check) return;
      if (reused && error.status === 422 && !discarded.has(id)) {
        discarded.add(id);
        validating.delete(id);
        arrivals.delete(id);
        worker?.postMessage({type: "discard", id});
        workerPlan = undefined;
        postProgress(id, 0);
        showNotice("本机副本校验未通过，已请求重新接收该片段");
      } else {
        check.failed = true;
        postProgress(id, mediaProgress.get(id)?.progress || 0, true);
      }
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
    const peer = state.members.find(m => m.id === (clip.sender || clip.uploader));
    const recent = sample && performance.now() - sample.at < 3000;
    const pausedAuto = rateControl.state.pauseAutoDownload && !manualPullIds.has(id);
    const pairing = !worker && localHelper?.getState?.().status === "connecting";
    const missing = connected && !pairing && !check && !checkingHandles.has(id) && !loadingExample &&
      (clip.cloudPurged || (clip.interrupted && !recent && !complete));
    const stage = !connected ? "等待重连" : loadingExample && id === session.exampleClip ? "正在载入示例片段" :
      check?.failed ? "本机副本校验或解码失败，请重试" :
      checkingHandles.has(id) || check?.reused ? "正在校验本机副本" :
      missing ? (clip.cloudPurged ? "中转缓存已清理，请找回这段录像" : "传输中断，请找回这段录像") :
      pausedAuto ? "已暂停自动下载（游戏中免打扰）" :
      blocked ? "本地空间不足，请清理后重试" : complete ? "正在完成缓存" :
      pairing ? "正在连接桌面助手" :
      route === "connecting" ? "正在尝试 P2P 直连" :
      route === "direct" ? "正在通过 P2P 直连接收" :
      (id === state.downloadFocus || state.parallelDownloads?.includes(id)) ? "正在通过服务器中转接收" : "等待传输";
    status.dataset.received = received;
    if (byId("receiveStage").textContent !== stage) byId("receiveStage").textContent = stage;
    const who = missing ? "原分享者 " + (clip.uploaderName || "已离房") : peer?.name || clip.uploaderName || "已离房";
    const detail = who + " · " + (clip.displayName || displayClipName(clip.name));
    if (byId("receiveSource").textContent !== detail) byId("receiveSource").textContent = detail;
    status.classList.toggle("is-missing", !!missing);
    byId("recoverPrompt").hidden = !missing;
    if (missing) {
      const holders = state.members.filter(m => m.online && m.id !== session.member && clip.progress[m.id] === 1);
      const help = holders.length ? "可以请 " + holders.map(m => m.name).join("、") +
        " 在清单里点「补传」，也可以从这台电脑找回。" : "目前没有在线队友持有完整副本。请从这台电脑找回。";
      if (byId("recoverHelp").textContent !== help) byId("recoverHelp").textContent = help;
      byId("retryCache").hidden = true;
      clearTimeout(etaTimer);
      updateFlow("");
      return;
    }
    byId("receiveMeter").value = received / size;
    const canReceive = connected && !pairing && !blocked && !pausedAuto && !check?.failed;
    updateFlow(canReceive ? id : "", received, cached, size);
    byId("receivePercent").textContent = percent(received, size);
    byId("receiveBytes").textContent = "已接收 " + formatBytes(received) + " / " + formatBytes(size);
    const cacheLabel = !workerBackendKey ? "已缓存" :
      workerBackendKey === "opfs" ? "浏览器缓存" : "助手缓存";
    byId("receiveCache").textContent = cacheLabel + " · " + formatBytes(cached);
    byId("receiveETA").textContent = canReceive && !complete && recent && stable
      ? "还需" + rateLabel(sample.rate, size - received).split(" · ")[1] : "";
    clearTimeout(etaTimer);
    if (recent && stable && connected && !complete) {
      etaTimer = setTimeout(() => {
        if (!disposed && state?.activeClip === id && !cachedFiles.has(id)) setPlayer();
      }, Math.max(1, sample.at + 3001 - performance.now()));
    }
    const retry = byId("retryCache");
    retry.textContent = pausedAuto ? "立即下载此片段" : "重试缓存";
    retry.hidden = !connected || (!blocked && !pausedAuto) || !!(check && !check.failed);
    retry.onclick = () => {
      if (pausedAuto) {
        manualPullIds.clear();
        manualPullIds.add(id);
        refreshRoutes();
        syncWorkerRateControl();
        setPlayer();
      } else if (check?.failed) validate(id, check.file, check.reused);
      else worker?.postMessage({type: "retry", id});
      retry.hidden = true;
    };
  }

  function setPlayer() {
    const id = state?.activeClip;
    const file = cachedFiles.get(id) || localFiles.get(id);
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
    if (sourceUrl) {
      URL.revokeObjectURL(sourceUrl);
      sourceUrl = null;
    }
    if (file?.__isLocalHelperCache && file.url) {
      player.crossOrigin = "anonymous";
      player.src = file.url;
      player.hidden = false;
    } else if (file) {
      player.removeAttribute("crossorigin");
      sourceUrl = URL.createObjectURL(file.slice(0, file.size, mediaType(active?.name ?? file.name) || ""));
      player.src = sourceUrl;
      player.hidden = false;
    } else {
      player.removeAttribute("crossorigin");
      player.removeAttribute("src");
      player.load();
      player.src = new URL("./silence.wav", import.meta.url);
      player.hidden = true;
    }
    player.dispatchEvent(new Event("clipchange"));
  }

  function activeHelperCacheConfig() {
    return localHelper?.getRoomCacheConfig?.() || null;
  }

  function desiredWorkerBackendKey() {
    const cfg = activeHelperCacheConfig();
    return cfg ? `${cfg.origin}|${cfg.token}|${cfg.dirName}` : "opfs";
  }

  async function stopWorker(remove = false) {
    const activeWorker = worker;
    cacheWatch?.close();
    cacheWatch = null;
    if (!activeWorker) return;
    worker = null;
    workerPlan = undefined;
    workerBackendKey = "";
    activeWorker.onerror = null;
    await new Promise(resolve => {
      const timer = setTimeout(resolve, 1500);
      resolveClose = () => { clearTimeout(timer); resolve(); };
      activeWorker.postMessage({type: "close", remove});
    });
    resolveClose = null;
    activeWorker.terminate();
  }

  function startWorker() {
    if (worker || disposed || localHelper?.getState?.().status === "connecting") return;
    if (!handlesLoaded) void recoverHandles();
    const helperCache = activeHelperCacheConfig();
    if (!helperCache && (!navigator.storage?.getDirectory || !navigator.locks)) return;
    workerBackendKey = desiredWorkerBackendKey();
    if (session.cacheOrigin !== helperCache?.origin) {
      // Only remember which already-paired helper this tab used. No tokens
      // or local paths in the room session.
      session.cacheOrigin = helperCache?.origin;
      saveSession();
    }
    if (helperCache) {
      cacheWatch = localHelper.watchRoomCache?.(session.room);
      byId("clipMessages").hidden = true;
    }
    const activeWorker = new Worker(new URL("./opfs-worker.mjs", import.meta.url), {type: "module"});
    worker = activeWorker;
    activeWorker.onmessage = ({data}) => {
      if (data.type === "closed") {
        if (worker === activeWorker || !worker) resolveClose?.();
      } else if (!disposed && worker === activeWorker) {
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
            if (!localFiles.has(data.id) && state.clips.some(clip => clip.id === data.id)) {
              const resolvedFile = data.file?.__isLocalHelperCache && localHelper?.createCachedClipMedia
                ? localHelper.createCachedClipMedia(data.file)
                : data.file;
              validate(data.id, resolvedFile, data.reused);
            }
            break;
          case "progress":
            if (data.progress === 1 || localFiles.has(data.id)) break;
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
    activeWorker.onerror = () => {
      if (worker === activeWorker) showNotice("无法启动本地视频缓存");
    };
    activeWorker.postMessage({type: "init", session, helperCache});
    syncWorkerRateControl();
  }

  async function syncCacheBackend() {
    if (disposed || !connected || switchingWorker || localHelper?.getState?.().status === "connecting") return;
    const nextKey = desiredWorkerBackendKey();
    if (worker && nextKey === workerBackendKey) return;
    if (!worker && nextKey === "opfs" && (!navigator.storage?.getDirectory || !navigator.locks)) return;
    switchingWorker = true;
    try {
      const wasHelper = workerBackendKey && workerBackendKey !== "opfs";
      if (worker) {
        if (wasHelper && nextKey === "opfs") {
          for (const [id, media] of cachedFiles) {
            if (media?.__isLocalHelperCache) {
              cachedFiles.delete(id);
              validating.delete(id);
              arrivals.delete(id);
              library.cancelPreview(id);
            }
          }
          setPlayer();
        }
        await stopWorker(false);
      }
      if (disposed || !connected) return;
      startWorker();
      if (state) {
        planDownloads();
        worker?.postMessage({type: "resume"});
        library.render(state, connected);
        setPlayer();
      }
    } finally {
      switchingWorker = false;
      if (!disposed && connected && desiredWorkerBackendKey() !== workerBackendKey) {
        void syncCacheBackend();
      }
    }
  }

  // This runs after the server restores the same authenticated room seat.
  // Resume its known helper only. Never discover ports or pair on page load.
  const savedHelper = localHelper?.getState?.();
  if (savedHelper?.origin && [session.cacheOrigin, session.sourceOrigin].includes(savedHelper.origin) &&
      savedHelper.status === "paired_pending" && !savedHelper.fromFragment && localHelper.hasPreviousConnection()) {
    void localHelper.connect();
  }

  function retryWaitingHelper() {
    if (!connected || disposed || !waitingForHelper.size || !localHelper?.isConnected()) return;
    const waiting = state.clips.filter(c => waitingForHelper.has(c.id) && !localFiles.has(c.id) && !cachedFiles.has(c.id));
    waitingForHelper.clear();
    void recoverHandles(waiting);
  }

  const unsubscribeHelper = localHelper?.subscribe?.(() => {
    void syncCacheBackend();
    retryWaitingHelper();
  }) || null;

  function hasActiveRelayUpload() {
    if (!connected || !state || rateControl.state.pauseUpload) return false;
    const laneIds = new Set([state.uploadFocus, ...(state.parallelUploads ?? [])].filter(Boolean));
    return state.clips.some(clip =>
      laneIds.has(clip.id) &&
      localFiles.has(clip.id) &&
      !handingOff.has(clip.id) &&
      !failedUploads.has(clip.id) &&
      !clip.cloudPurged &&
      (clip.sender === undefined || clip.sender === session.member) &&
      clip.ready.some((ready, index) => !ready && (!clip.preferDirect || clip.relayNeeded?.[index]))
    );
  }

  function planDownloads() {
    const clips = recoveryOrder(state.clips, state.activeClip, state.nextClip).map(clip => {
      const {id, name, size, chunkSize, ready, preferDirect, cloudPurged} = clip;
      return {id, name, size, chunkSize, ready, preferDirect, recoverable: !!clip.recoverable, cloudPurged: !!cloudPurged, route: routeFor(clip)};
    });
    // A completed clip stays playable through OPFS if its uploader reloads.
    const localIds = state.clips.filter(clip =>
      localFiles.has(clip.id) || checkingHandles.has(clip.id) || restoredOriginals.has(clip.id) ||
      (clip.sender === session.member && !clip.recoverable && !clip.cloudPurged && !clip.ready.every(Boolean))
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
    // Do not mark plans delivered while the paired helper is reconnecting.
    if (!worker || signature === workerPlan) return;
    worker.postMessage(update);
    workerPlan = signature;
  }

  function attachSource(id, file) {
    failedUploads.delete(id);
    validating.delete(id);
    localFiles.set(id, file);
    upload.attachSource(id, file);
    updateSource(id);
    postProgress(id, 1);
    if (state.clips.some(clip => clip.id === id)) library.render(state, connected);
    planUploads();
    setPlayer();
  }

  function rememberSourceOrigin() {
    const origin = localHelper.getState().origin;
    if (session.sourceOrigin !== origin) {
      session.sourceOrigin = origin;
      saveSession();
    }
    return origin;
  }

  async function readHandle(handle, prompt = false) {
    if (!handle) return null;
    try {
      if (handle.kind === "local-helper") {
        if (!localHelper?.isConnected() || (handle.origin && handle.origin !== localHelper.getState().origin)) return null;
        const file = await localHelper.readFileFromDescriptor(handle);
        if (!disposed) rememberSourceOrigin();
        return file;
      }
      return (await readSavedFile(handle, {prompt})).file;
    } catch {
      return null;
    }
  }

  async function recoverHandles(candidates = state.clips) {
    handlesLoaded = true;
    const clips = recoveryOrder(candidates, state.activeClip, state.nextClip);
    if (!clips.length) return;
    for (const {id} of clips) checkingHandles.add(id);
    const handles = await loadRoomHandles(session.room);
    if (disposed) return;
    for (const {id} of clips) {
      if (!handles.has(id) || id === session.exampleClip) checkingHandles.delete(id);
    }
    if (connected) planDownloads();
    for (const {id, size} of clips) {
      if (!checkingHandles.has(id)) continue;
      const handle = handles.get(id);
      const access = handle?.kind === "file" ? readSavedFile(handle) : null;
      void checkLocal(id, async () => {
        if (disposed || !checkingHandles.has(id) || localFiles.has(id)) return;
        if (handle?.kind === "local-helper" && !localHelper?.isConnected()) {
          waitingForHelper.add(id);
          return;
        }
        const saved = await access;
        if (disposed || !checkingHandles.has(id)) return;
        if (saved?.needsPermission) {
          needsPermission.set(id, handle);
          return;
        }
        const file = saved ? saved.file : await readHandle(handle);
        if (!file || file.size !== size) return;
        const fingerprint = await fingerprintVideo(file);
        await verifyCopy(id, fingerprint);
        await inspectVideo(file);
        const clip = state?.clips.find(item => item.id === id);
        if (!clip || disposed || localFiles.has(id)) return;
        restoredOriginals.add(id);
        if (handle?.roomUploadReady) assistantSources.set(id, {handle, fingerprint});
        if (clip.sender === session.member && !clip.recoverable && !clip.cloudPurged && !clip.ready.every(Boolean)) {
          attachSource(id, file);
        } else {
          cachedFiles.set(id, file);
          postProgress(id, 1);
        }
      }).catch(() => {}).finally(() => {
        checkingHandles.delete(id);
        if (disposed) return;
        setPlayer();
        library.render(state, connected);
        if (connected) planDownloads();
      });
    }
  }

  async function restoreSource(id, file, {automatic = false} = {}) {
    if (disposed || !connected) return;
    const clip = state.clips.find(item => item.id === id);
    if (!clip || clip.size !== file.size) throw new Error("所选文件与原文件不一致，请重新选择");
    const fingerprint = await fingerprintVideo(file);
    if (disposed || !connected) return;
    if (!clip.cloudPurged && !clip.recoverable && clip.sender === session.member) {
      await request(`${base}/${id}/source`, {
        method: "POST", headers: {...headers, "Content-Type": "application/json"},
        body: JSON.stringify({fingerprint}),
      });
      if (!disposed) attachSource(id, file);
      return;
    }
    await verifyCopy(id, fingerprint);
    if (disposed) return;
    if (automatic) await playOriginal(id, file);
    else await useOriginal(clip, file, fingerprint);
  }

  async function playOriginal(id, file) {
    await inspectVideo(file);
    if (disposed || !state.clips.some(item => item.id === id)) return;
    restoredOriginals.add(id);
    cachedFiles.set(id, file);
    validating.delete(id);
    postProgress(id, 1);
    setPlayer();
    planDownloads();
    library.render(state, connected);
  }

  async function useOriginal(clip, file, fingerprint, add = false) {
    const {id} = clip;
    const others = state.members.filter(m => m.online && m.id !== session.member);
    const current = state.clips.find(item => item.id === id);
    if (!current || !connected) throw Error("请在房间重连后重试");
    const relay = needsCopy(current, others);
    if (add || relay) {
      const action = await confirmRecovery([current], {add, relay});
      if (action !== "recover") return action;
      if (!connected || disposed) throw Error("请在房间重连后重试");
    }
    if (relay) await relayCopy(id, file, fingerprint);
    else await playOriginal(id, file);
    return "recover";
  }

  async function relayCopy(id, file, fingerprint) {
    const claim = () => request(`${base}/${id}/restore`, {
      method: "POST", headers: {...headers, "Content-Type": "application/json"},
      body: JSON.stringify({fingerprint}), signal: AbortSignal.timeout(10000),
    });
    try {
      await claim();
    } catch (error) {
      if (disposed || !connected || (error.status && ![502, 503, 504].includes(error.status))) throw error;
      try {
        await claim();
      } catch {
        if (!disposed && connected) updateSource(id);
        throw Error("补传未确认，请稍后重试，或请其他队友补传。");
      }
    }
    if (!disposed && state.clips.some(item => item.id === id)) {
      attachSource(id, file);
      showNotice("已开始通过服务器中转补传");
    }
  }

  async function restoreCloudClip(id, fallbackFile = null) {
    if (disposed || !connected) return null;
    const clip = state.clips.find(item => item.id === id);
    if (!clip) return null;
    let file = fallbackFile || localFiles.get(id) || cachedFiles.get(id) || null;
    if (file?.__isLocalHelperCache && typeof file.toFile === "function") {
      try {
        file = await file.toFile();
      } catch {
        file = null;
      }
    }
    if (!file && localHelper?.isConnected?.() && localHelper?.readCachedClipFile) {
      try {
        const candidate = await localHelper.readCachedClipFile(session.room, id, clip.name);
        if (candidate && candidate.size === clip.size) file = candidate;
      } catch {
        // Fall through to IndexedDB handle / picker.
      }
    }
    if (!file) file = await readHandle(await loadFileHandle(session.room, id), true);
    if (!file) return false;
    if (clip.size !== file.size) throw new Error("所选文件与原文件不一致，请重新选择");
    const fingerprint = await fingerprintVideo(file);
    if (disposed || !connected) return null;
    await relayCopy(id, file, fingerprint);
    return true;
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

  async function registerFile(file, {handle, signal, details, progress, offerRecovery = false}) {
    const check = () => {
      signal?.throwIfAborted();
      if (disposed || !connected) throw Error("请在房间重连后重试");
    };
    check();
    const {metadata, warning} = await inspectVideo(file);
    const fingerprint = await fingerprintVideo(file, bytes => { check(); progress?.(bytes); });
    check();
    if (offerRecovery) {
      const online = state.members.filter(m => m.online);
      const matches = state.clips.filter(c => c.size === file.size && needsCopy(c, online) &&
        (!localFiles.has(c.id) || failedUploads.has(c.id) || c.cloudPurged));
      matches.sort((a, b) => Number(b.name === file.name) - Number(a.name === file.name));
      for (const existing of matches) {
        try {
          await verifyCopy(existing.id, fingerprint);
        } catch (error) {
          if (error.status === 422 || error.status === 404) continue;
          throw error;
        }
        check();
        const action = await useOriginal(existing, file, fingerprint, true);
        if (action === "add") break;
        if (action === "recover" && handle) {
          await saveFileHandle(session.room, existing.id, handle);
        }
        return {clip: existing};
      }
    }
    check();
    const clip = await request(base, {
      signal, method: "POST", headers: {...headers, "Content-Type": "application/json"},
      body: JSON.stringify({...metadata, ...details, fingerprint, preferDirect: !!session.p2p}),
    });
    signal?.throwIfAborted();
    if (disposed) throw Error("已离开房间");
    if (!clip?.id) throw Error("未收到片段登记结果");
    const persistable = typeof handle?.toSerializableDescriptor === "function"
      ? handle.toSerializableDescriptor()
      : handle;
    if (persistable?.kind === "local-helper") persistable.origin = rememberSourceOrigin();
    if (persistable?.roomUploadReady) assistantSources.set(clip.id, {handle: persistable, fingerprint});
    if (persistable) void saveFileHandle(session.room, clip.id, persistable);
    attachSource(clip.id, file);
    return {clip, warning: warning ? file.name + " · 此视频可能需要软件解码，部分设备播放会卡顿" : ""};
  }

  async function cancelShare(operationId, signal) {
    const result = await request(`/api/rooms/${session.room}/cancel-upload`, {
      method: "POST", headers: {...headers, "Content-Type": "application/json"},
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      body: JSON.stringify({operationId, manualCut: true}),
    });
    if (result?.completed !== false) throw Error("未确认撤回");
  }

  const autoCut = mountAutoCut(send, async (artifact, details, signal, progress) => {
    const handle = artifact.fileHandle;
    const file = await (handle.__isLocalHelper ? handle.getFile(signal) : handle.getFile());
    signal.throwIfAborted();
    if (file.size !== artifact.size || file.lastModified !== artifact.lastModified) {
      throw Object.assign(Error("成片已更改，请先检查文件。"), {code: "saved_clip_changed"});
    }
    progress?.(0);
    const {clip, warning} = await registerFile(file, {handle, signal, details, progress});
    if (warning) showNotice(warning);
    return clip.id;
  }, {localHelper, session, shareWhole: addFiles, cancelShare});

  // Manual selections share one serial preflight queue.
  async function addFiles(files, isExample = false) {
    if (!connected || disposed || !files.length) return;
    for (const file of files) pendingFiles.push(file);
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
          let lastPercent = -1;
          const {clip, warning} = await registerFile(file, {
            handle: pendingHandles.get(file),
            offerRecovery: !isExample,
            progress(bytes) {
              const percent = Math.floor(bytes * 100 / file.size);
              if (lastPercent === percent) return;
              showCheck(file, index, percent);
              lastPercent = percent;
            },
          });
          if (isExample && index === 1) {
            session.exampleClip = clip.id;
            saveSession();
          }
          if (warning) messages.push(warning);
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
    choose.querySelector("span").textContent = "分享整段成片";
    drop.classList.remove("checking", "file-drop");
    addStatus.hidden = true;
    addStatus.textContent = "";
    add.title = uploadTitle;
    add.style.removeProperty("--checked");
    example.disabled = !connected || loadingExample;
  }

  add.onclick = async () => {
    if (typeof window.showOpenFilePicker === "function") {
      try {
        const handles = await window.showOpenFilePicker({
          multiple: true,
          types: [{description: "Video", accept: {"video/*": [".mp4", ".webm", ".mkv"]}}],
        });
        const files = [];
        for (const handle of handles) {
          const file = await handle.getFile();
          pendingHandles.set(file, handle);
          files.push(file);
        }
        if (files.length) addFiles(files);
        return;
      } catch (error) {
        if (error?.name === "AbortError") return;
      }
    }
    picker.click();
  };
  async function exampleFile(url = new URL("./replay.mp4", import.meta.url)) {
    const response = await fetch(url);
    if (!response.ok) throw new Error();
    return new File([await response.blob()], "复盘示例.mp4", {type: "video/mp4"});
  }

  async function loadExample(id) {
    if (!connected || disposed || loadingExample || (!id && checking)) return;
    loadingExample = true;
    example.disabled = true;
    try {
      const file = await exampleFile();
      if (disposed || !connected) return;
      if (id) await restoreSource(id, file, {automatic: true});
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
  drop.ondrop = async event => {
    drop.classList.remove("file-drop");
    const items = [...(event.dataTransfer.items || [])];
    if (!event.dataTransfer.files.length && !items.length) return;
    event.preventDefault();
    const files = [];
    if (items.some(item => typeof item.getAsFileSystemHandle === "function")) {
      // Chrome revokes DataTransferItem access as soon as the drop handler yields.
      const pending = items.filter(item => item.kind === "file").map(item => {
        const fallback = item.getAsFile?.();
        try {
          return {fallback, handle: item.getAsFileSystemHandle?.().catch(() => null)};
        } catch { return {fallback}; }
      });
      for (const item of pending) {
        const handle = await item.handle;
        if (handle?.kind === "file") {
          try {
            const file = await handle.getFile();
            pendingHandles.set(file, handle);
            files.push(file);
            continue;
          } catch (error) { showNotice(error.message); }
        }
        if (item.fallback) files.push(item.fallback);
        else showNotice("无法读取拖入的文件，请重新选择");
      }
    } else {
      files.push(...event.dataTransfer.files);
    }
    if (files.length && connected && !disposed) autoCut.offer(files);
  };

  if (!activeHelperCacheConfig() && (!navigator.storage?.getDirectory || !navigator.locks)) {
    byId("clipMessages").textContent = "此浏览器不支持本地视频缓存，请在 HTTPS 下使用 Chrome 或 Edge";
    byId("clipMessages").hidden = false;
  }

  function refreshRoutes() {
    network.update(state, !!session.p2p);
    library.render(state, connected);
    for (const clip of state.clips) {
      const update = mediaProgress.get(clip.id);
      postProgress(clip.id, update?.progress ?? 0, update?.deferred);
    }
    planUploads();
    planDownloads();
    setPlayer();
  }

  return {
    autoCut,
    get assistantContext() {
      return {
        session, state, connected, sources: assistantSources,
        busy: !!(autoCut.busy || checking || pendingFiles.length || loadingExample),
        watching: autoCut.active,
        paused: rateControl.state.pauseUpload, bytesPerSec: rateControl.uploadBytesPerSec,
        hold(id, pending) {
          if (disposed || pending === handingOff.has(id)) return;
          if (pending) handingOff.add(id);
          else handingOff.delete(id);
          planUploads();
        },
      };
    },
    captureQueueView: library.captureQueueView,
    restoreQueueView: library.restoreQueueView,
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
        if (message.progress[state.activeClip] && !readyClip) setPlayer();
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
    get sourceClipIds() { return sourceIds(); },
    get updateBlock() {
      if (!connected) return "正在重新连接，请稍后更新。";
      if (handingOff.size) return "正在交给桌面助手上传，请稍后更新。";
      if (autoCut.busy) return "剪辑或选片还没完成，请先分享、保存或取消。";
      if (checking || pendingFiles.length || loadingExample || checkingHandles.size ||
          [...validating.values()].some(check => !check.failed)) return "正在准备或校验片段，请稍后更新。";
      if (reads.size || state.clips.some(clip => {
        if (clip.cloudPurged || clip.interrupted) return false;
        if (!localFiles.has(clip.id) && !cachedFiles.has(clip.id)) return true;
        if (clip.sender !== session.member || !clip.hasSource) return false;
        if (!clip.preferDirect) return !clip.ready.every(Boolean);
        return state.members.some(member => member.online && clip.progress[member.id] !== 1);
      })) return "正在传片，请等传输完成后再更新。";
      if (state.activeClip && readyClip !== state.activeClip) return "当前片段尚未找回，请在本房结束后更新。";
      return "";
    },
    async sourceUpdateBlock({slot, web}) {
      const handles = await loadRoomHandles(session.room);
      for (const id of new Set([...localFiles.keys(), ...restoredOriginals])) {
        if (cachedFiles.has(id) && !restoredOriginals.has(id)) continue;
        if (id === session.exampleClip) {
          const prefix = slot ? `/_web/${slot}/${web}` : "";
          try {
            const candidate = await exampleFile(prefix + "/replay.mp4");
            await verifyCopy(id, await fingerprintVideo(candidate));
          } catch {
            return "无法确认新版示例与本房片段相同，请在本房结束后更新。";
          }
          continue;
        }
        const file = localFiles.get(id) || cachedFiles.get(id);
        const saved = await readHandle(handles.get(id));
        if (!file || !saved || saved.size !== file.size || saved.lastModified !== file.lastModified) {
          return "本机有片段需要重新选择原文件。请在本房结束后更新。";
        }
      }
      return "";
    },
    update(snapshot) {
      state = snapshot;
      const restart = !connected;
      autoCut.sync(snapshot, restart);
      if (restart) {
        connected = true;
        workerPlan = undefined;
        reportedProgress.clear();
        startWorker();
        const sample = state.clips.find(clip => clip.id === session.exampleClip);
        if (sample?.uploader === session.member && !localFiles.has(sample.id) && !cachedFiles.has(sample.id) &&
            (sample.cloudPurged || !sample.ready.every(Boolean))) {
          loadExample(sample.id);
        }
      }
      choose.disabled = add.disabled = false;
      example.disabled = loadingExample || !!checking;
      updatePeers();
      refreshRoutes();
      if (restart) {
        upload.resume();
        retryWaitingHelper();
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
      const usedHelperCache = Boolean((workerBackendKey && workerBackendKey !== "opfs") || activeHelperCacheConfig());
      const viewer = cacheWatch?.viewer;
      unsubscribeHelper?.();
      const cutsClosed = autoCut.dispose(remove);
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
      assistantSources.clear();
      handingOff.clear();
      cachedFiles.clear();
      state = null;
      setPlayer();
      byId("clipMessages").textContent = "";
      byId("clipMessages").hidden = true;
      await Promise.all([
        cutsClosed,
        upload.close(),
        remove ? clearRoomHandles(session.room) : Promise.resolve(),
        stopWorker(remove).then(() => {
          if (remove && usedHelperCache) return localHelper?.clearRoomCache?.(session.room, viewer);
        }),
      ]);
    },
  };
}
