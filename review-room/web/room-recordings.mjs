import {shareViewer, viewerGrant} from "./viewer-access.mjs";
import {renderRecordingPhase} from "/cut/ui-feedback.mjs";
import {ensureRecordingWatch} from "/cut/recording-client.mjs";
import {activeDelivery, deliveryAction, deliveryPercent, deliverySpeed, observeDeliveries, sameDestination} from "/cut/recording-delivery-status.mjs";
import {createIngestClaims, restoreDelivery, roomDeliveryJobs} from "./room-deliveries.mjs";
import {buildWorkspaceUrl, getHelperMode} from "./room-local-helper-ui.mjs";

const byId = id => document.getElementById(id);

// Only the sending seat can see in-flight bytes. Receivers still report what
// the relay has acknowledged, and no local receipt ever marks a viewer ready.
export function senderProgress(jobs, clip, member) {
  if (clip.preferDirect || clip.interrupted || clip.cloudPurged) return;
  const job = jobs.find(j => j.clipId === clip.id && j.size === clip.size &&
    (j.state === "uploading" || j.state === "retrying") &&
    clip.uploader === member);
  if (!job) return;
  return {sent: job.sent, bytesPerSec: job.bytesPerSec, label: deliveryAction(job) + " " + deliveryPercent(job) + "%"};
}

export function roomPhase({binding, jobs, scan, preparing}) {
  if (binding?.active && ["cutting", "preparing", "queued", "uploading", "retrying"].includes(binding.stage)) {
    const step = binding.stage === "cutting" ? "裁剪" : binding.stage === "retrying" ? "补传" : "上传";
    const count = binding.count ? " " + binding.index + "/" + binding.count : "";
    const speed = deliverySpeed(binding.bytesPerSec);
    return {kind: "up", label: step + count + " · " + (binding.percent || 0) + "%" + speed};
  }
  const active = jobs.find(activeDelivery);
  if (active) {
    const byRange = new Map();
    for (const item of jobs) {
      if (item.recordingId !== active.recordingId || item.watchRevision !== active.watchRevision || !item.requestedRange) continue;
      if (!activeDelivery(item) && item.state !== "complete") continue;
      const rangeKey = item.requestedRange.start + ":" + item.requestedRange.end;
      const previous = byRange.get(rangeKey);
      const age = (item.createdAt ?? 0) - (previous?.createdAt ?? 0);
      if (!previous || age > 0 || (age === 0 && (item.restoring || (item.state === "complete" && !previous.restoring)))) {
        byRange.set(rangeKey, item);
      }
    }
    const uploads = [...byRange.values()];
    const current = uploads.find(activeDelivery);
    if (current) {
      const done = uploads.filter(d => d.state === "complete").length;
      const percent = deliveryPercent(current);
      const speed = deliverySpeed(current.bytesPerSec);
      const action = deliveryAction(current);
      return {
        kind: "up",
        label: action + " " + (done + 1) + "/" + uploads.length + " · " + percent + "%" + speed,
      };
    }
  }
  if (preparing) return {kind: "up", label: "准备上传 " + preparing.index + "/" +
    preparing.count + " · " + preparing.percent + "%"};
  return scan?.status === "analyzing"
    ? {kind: "scan", label: "分析中 " + scan.percent + "%"}
    : null;
}

export function mountRoomRecordings({session, helper, request, showNotice, getClips}) {
  const {client} = helper;
  const {recordings} = client;
  const auto = byId("roomAutoUpload"), phase = byId("recordingPhase");
  const openLink = byId("openMainWorkspace"), chooseCut = byId("chooseCut");
  const basePath = location.pathname.startsWith("/review/") ? "/review" : "";
  const address = {origin: location.origin, basePath, roomId: session.room};
  const page = new AbortController();
  let seat, online = false, connecting = false, bindingReady = false;
  let observer, claims, unwatch, pairing;
  let snapshot, binding, roomJobs = [], clipIds = new Set();
  let generation = 0, clipKey, lastFailure;
  const unavailable = new Set();

  async function target() {
    const current = generation;
    const grant = await viewerGrant(request, session);
    if (current !== generation) throw Error("助手连接已变化，请重试");
    if (!online || !seat?.online) throw Error("请等待房间重新连接");
    return {...address, memberToken: grant, name: seat.name, bytesPerSec: getClips().uploadBytesPerSec};
  }

  function renderPhase() {
    const state = roomPhase({
      binding: sameDestination(binding, address) ? binding : null,
      jobs: roomDeliveryJobs(roomJobs, clipIds),
      scan: snapshot?.jobs.find(item => item.status === "analyzing"),
    });
    renderRecordingPhase(phase, state);
  }

  let releaseViewer, control;
  function stopSharing(leaving = false) {
    const done = releaseViewer?.(leaving);
    releaseViewer = control = null;
    return done;
  }

  function syncWorkspaceLinks() {
    const connected = pairing?.capabilities.includes("room-identity") && !control ? null : pairing;
    let href = buildWorkspaceUrl({state: connected, roomId: session.room, member: session.member, backHref: byId("back")?.href});
    if (href && control) {
      const link = new URL(href);
      link.hash = new URLSearchParams({control});
      href = link.href;
    }
    const enabled = Boolean(href);
    const title = connected
      ? "从录像监听目录选片，上传到房间 #" + session.room
      : "在新标签页打开本地选片，手动导入录像（#" + session.room + "）";
    for (const link of [openLink, chooseCut]) {
      if (!link) continue;
      link.hidden = !enabled;
      if (enabled) {
        if (link.getAttribute("href") !== href) link.href = href;
        if (link.title !== title) link.title = title;
      } else {
        link.removeAttribute("href");
        link.removeAttribute("title");
      }
    }
  }

  function renderControls() {
    const enabled = !!binding?.active;
    const syncing = !!pairing && !bindingReady;
    const sameRoom = enabled && sameDestination(binding, address);
    const foreign = enabled && (!sameRoom ||
      (binding.member ? binding.member !== session.member : pairing?.capabilities.includes("room-events")));
    const who = binding?.name ? " · " + binding.name : "";
    auto.setAttribute("aria-pressed", String(enabled));
    const label = enabled
      ? (foreign ? (sameRoom ? "自动上传中 · 其他成员" : "自动上传中 · 其他房间") : "自动上传中")
      : binding?.stage === "connecting" ? "正在连接房间…" : "自动上传";
    if (auto.textContent !== label) auto.textContent = label;
    auto.title = enabled
      ? "点击停止自动上传（#" + binding.roomId + "）"
      : syncing ? "正在同步自动上传状态…" : "自动上传开启后新录制或新复制进监听目录的录像，已有录像需手动上传";
    auto.setAttribute("aria-label", enabled
      ? "自动上传中，#" + binding.roomId + "，点击停止自动上传"
      : "自动上传");
    if (foreign) {
      auto.title = (sameRoom ? "助手正在为当前房间的其他成员上传" : "助手正在为其他房间上传") +
        who + " · #" + binding.roomId + "，请在对应房间或助手中管理";
      auto.setAttribute("aria-label", auto.title);
      auto.dataset.foreign = "true";
    } else {
      if (enabled && who) auto.title += who;
      delete auto.dataset.foreign;
    }
    auto.disabled = foreign || connecting || syncing || binding?.stage === "connecting" || (!enabled && !online);
    syncWorkspaceLinks();
    renderPhase();
  }

  function receive(next) {
    snapshot = next;
    helper.showWatch(next.folder);
    renderPhase();
  }

  function helperError(error) {
    if (error.name === "AbortError" || page.signal.aborted) return;
    if (error.message !== lastFailure) showNotice("助手连接中断，请检查桌面助手");
    lastFailure = error.message;
    binding = null;
    bindingReady = false;
    getClips()?.refreshDeliveries();
    renderControls();
    if ((error.status === 401 || error instanceof TypeError) && client.isConnected()) void helper.pair();
  }

  function deliveries(next) {
    const previous = roomJobs;
    roomJobs = next.jobs.filter(job => sameDestination(job, address) && (!job.member || job.member === session.member));
    const before = binding;
    binding = next.binding;
    bindingReady = true;
    if (binding?.stage === "failed" && binding.error && before?.error !== binding.error &&
        sameDestination(binding, address)) showNotice(binding.error);
    lastFailure = null;
    for (const job of roomJobs) {
      if (job.state === "failed" && previous.some(old => old.id === job.id && activeDelivery(old))) {
        showNotice(job.error || "上传失败，请重新选择片段");
      }
    }
    if (before?.generation !== binding?.generation || roomJobs.some(job => !previous.some(old => old.id === job.id))) {
      void claims?.refresh();
    }
    renderControls();
    getClips()?.refreshDeliveries();
  }

  function syncClaims() {
    if (!online || !pairing) {
      stopSharing();
      claims?.dispose();
      claims = null;
    } else {
      if (!releaseViewer && seat?.online && pairing.capabilities.includes("room-viewer")) {
        releaseViewer = shareViewer({address, session, name: seat.name, recordings, request,
          supportsEvents: pairing.capabilities.includes("room-events"), identity: pairing.capabilities.includes("room-identity"),
          onControl(value) {
            if (control === value) return;
            control = value;
            claims?.dispose();
            claims = null;
            syncClaims();
            syncWorkspaceLinks();
          }});
      }
      if (claims || pairing.capabilities.includes("room-identity") && !control) return;
      claims = createIngestClaims({session, basePath, staging: recordings.staging, request, control,
        onError: () => showNotice("暂时无法恢复分享身份，正在重试")});
      void claims.refresh();
    }
  }

  async function toggleUpload() {
    const shown = binding, current = generation;
    if (auto.disabled) return;
    if (pairing && !bindingReady) return;
    connecting = true;
    renderControls();
    try {
      if (!pairing || !getHelperMode(client.getState()).canAutoUpload) {
        byId("localHelperToggle").click();
        return;
      }
      const state = shown || await recordings.autoUpload.status(page.signal);
      if (generation !== current) return;
      bindingReady = true;
      let next = state;
      if (state.active) {
        if (!shown?.active) {
          binding = state;
          renderControls();
          showNotice("已在其他入口开启自动上传 · #" + state.roomId + "，如需停止请再点一次");
          return;
        }
        const authorization = pairing.capabilities.includes("room-identity") ? await target() : undefined;
        next = await recordings.autoUpload.stop(state.generation, page.signal, authorization);
      } else {
        await ensureRecordingWatch(client, page.signal, {automatic: true});
        if (generation !== current) return;
        next = await recordings.autoUpload.start({...await target(), generation: state.generation}, page.signal);
      }
      if (generation === current) {
        binding = next;
        void claims?.refresh();
        renderControls();
      }
    } catch (error) {
      if (error.name !== "AbortError") showNotice(error.message);
    } finally {
      if (!page.signal.aborted) {
        await observer?.refresh();
        connecting = false;
        renderControls();
      }
    }
  }

  function reset() {
    stopSharing();
    generation++;
    observer?.dispose();
    unwatch?.();
    claims?.dispose();
    pairing = observer = unwatch = claims = null;
    snapshot = binding = null;
    bindingReady = false;
    roomJobs = [];
    if (!page.signal.aborted) getClips()?.refreshDeliveries();
    unavailable.clear();
    renderControls();
  }

  function connection(state) {
    const connected = getHelperMode(state).canPickRecordings;
    if (connected && pairing && state.token === pairing.token && state.origin === pairing.origin) {
      if (state.workspaceUrl !== pairing.workspaceUrl || state.addr !== pairing.addr) {
        pairing = state;
        renderControls();
      }
      return;
    }
    reset();
    if (!connected) return;
    pairing = state;
    unwatch = recordings.subscribe(receive, helperError);
    observer = observeDeliveries({client, onChange: deliveries, onError: helperError});
    syncClaims();
    renderControls();
  }

  auto.onclick = toggleUpload;
  const unsubscribe = client.subscribe(connection);
  connection(client.getState());

  return {
    update(state) {
      seat = state.members.find(m => m.id === session.member);
      online = true;
      syncClaims();
      const key = state.clips.map(c => c.id).join(",");
      if (key !== clipKey) {
        clipKey = key;
        clipIds = new Set(state.clips.map(c => c.id));
        renderPhase();
        void claims?.refresh();
      }
      renderControls();
    },
    disconnect() {
      online = false;
      syncClaims();
      renderControls();
    },
    helperRate() {
      if (!online || !pairing || lastFailure) return 0;
      let bytes = 0;
      for (const job of roomJobs) {
        if (job.state === "uploading" && job.bytesPerSec > 0) bytes += job.bytesPerSec;
      }
      return bytes;
    },
    sending(clip) {
      if (pairing && !lastFailure) return senderProgress(roomJobs, clip, session.member);
    },
    canRestore(id) {
      return !!pairing && !unavailable.has(id) && roomJobs.some(job =>
        job.clipId === id && job.state === "complete" && job.watchRevision === snapshot?.watchRevision);
    },
    async restore(id) {
      const job = roomJobs.find(item => item.clipId === id && item.state === "complete");
      if (!job || !clipIds.has(id) || !pairing || unavailable.has(id)) return false;
      const accepted = await restoreDelivery({staging: recordings.staging, target: await target(), job, signal: page.signal});
      if (!accepted) unavailable.add(id);
      void observer?.refresh();
      return accepted;
    },
    leave() {
      online = false;
      return stopSharing(true);
    },
    dispose(expired) {
      if (expired && pairing) void recordings.staging.roomClosed(session.room, basePath).catch(() => {});
      page.abort();
      unsubscribe();
      reset();
      auto.onclick = null;
    },
  };
}
