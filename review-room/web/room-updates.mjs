const byId = id => document.getElementById(id);
const viewKey = room => "review-room.view." + room;

export function updatePlan(page, latest, current, blocked = "") {
  if (!page || !latest?.web || !current?.service || !current.protocol || !latest.protocol) {
    return {kind: "unknown", message: "暂时无法确认版本。可以继续复盘，稍后再检查。"};
  }
  if (current.protocol !== latest.protocol) {
    return {kind: "incompatible", message: "新网页和当前房间不兼容，请在本房结束后更新。"};
  }
  if (latest.web !== page) {
    if (blocked) return {kind: "busy", message: blocked};
    return {kind: "available", message: "有新版网页。更新只会刷新你这一页，队友可以继续复盘。"};
  }
  if (current.service !== latest.service) {
    return {kind: "pinned", message: "网页已是最新。本房继续使用原服务，新建房间使用新版服务。"};
  }
  return {kind: "current", message: "网页和房间服务均为当前发布版本。无须刷新或退出房间。"};
}

export function canResume(view, session, now) {
  return !!view && !!session && view.room === session.room && view.member === session.member && view.expires > now;
}

export function resumeMessage(view, page, playback) {
  if (page !== view.target) return "已返回原房，未加载目标版本。请稍后再检查。";
  const same = view.clip === playback.clipId && Math.abs(playback.mediaTime - view.time) < 0.001 &&
    view.rate === playback.playbackRate && playback.state !== "playing";
  const position = same ? "进度已保留" : "已跟随房间最新进度";
  return "网页已更新，已返回原房" + (view.clip ? "，" + position : "") + (view.watching ? "。请点「恢复监听」" : "");
}

export function mountRoomUpdates({getSession, loadSession, getClips, playback, helper, request, setQueue, showNotice}) {
  const stamp = document.querySelector('meta[name="review-web"]')?.content;
  const page = stamp && stamp !== "__REVIEW_WEB_BUILD__" ? stamp : "";
  const dialog = byId("versionDialog");
  const button = byId("roomVersion");
  const check = byId("checkVersion");
  const apply = byId("applyUpdate");
  let latest, current, checking, refreshing = false, reloading = false, monitor;
  let lastRoom = "", outcome = "";
  byId("loadedVersion").textContent = page || "未知";

  function blocker() {
    const clips = getClips();
    if (!clips || !getSession()) return "请等房间连接后再更新。";
    if (playback.current?.state === "playing" || playback.pausePending) return "播放中。暂停后可更新，也可以本房结束后再更新。";
    return clips.updateBlock;
  }

  function render() {
    const plan = updatePlan(page, latest, current, blocker());
    const pending = plan.kind === "available" || plan.kind === "busy";
    const label = pending ? "有更新" : plan.kind === "pinned" ? "服务已更新" : "版本";
    if (button.textContent !== label) button.textContent = label;
    button.classList.toggle("has-update", pending);
    button.title = plan.message;
    if (!dialog.open) return;
    const helperState = helper.getState();
    byId("roomServiceVersion").textContent = current?.service || "未知";
    byId("latestWebVersion").textContent = latest?.web || "未知";
    byId("latestServiceVersion").textContent = latest?.service || "未知";
    byId("helperVersion").textContent = helperState.status === "connected" ? helperState.version || "已连接，版本未知" : "未连接";
    byId("updateStatus").textContent = checking ? "正在检查版本…" : plan.message;
    byId("updateOutcome").textContent = outcome;
    byId("updateWatch").hidden = !pending || !getClips()?.autoCut.active;
    check.disabled = !!checking || refreshing;
    apply.hidden = !pending;
    apply.disabled = plan.kind !== "available" || check.disabled;
  }

  async function refresh() {
    const room = getSession()?.room;
    if (!room || !getClips()) return;
    if (checking?.room === room) return checking.promise;
    const options = {cache: "no-store", signal: AbortSignal.timeout(6000)};
    const job = {room};
    checking = job;
    job.promise = Promise.all([
      request("/api/version", options),
      request(`/api/rooms/${encodeURIComponent(room)}/version`, options),
    ]).then(versions => {
      if (checking === job) [latest, current] = versions;
    }).catch(() => {
      if (checking === job) latest = current = undefined;
    }).finally(() => {
      if (checking === job) checking = null;
      render();
    });
    render();
    return job.promise;
  }

  function saveView(target = "") {
    const session = getSession();
    const clips = getClips();
    const state = playback.current;
    if (!session || !clips || !state || loadSession()?.token !== session.token) return false;
    try {
      sessionStorage.setItem(viewKey(session.room), JSON.stringify({
        room: session.room, member: session.member, expires: Date.now() + 30_000, target,
        clip: state.clipId, time: state.mediaTime, rate: state.playbackRate,
        queueOpen: !byId("queue").hidden, queue: clips.captureQueueView(), watching: clips.autoCut.active,
      }));
      return true;
    } catch {
      return false;
    }
  }

  function connected() {
    const session = getSession();
    const clips = getClips();
    if (lastRoom !== session.room) {
      latest = current = undefined;
      lastRoom = session.room;
      outcome = "";
    }
    void refresh();
    let view;
    try {
      const key = viewKey(session.room);
      view = JSON.parse(sessionStorage.getItem(key));
      sessionStorage.removeItem(key);
    } catch { return; }
    if (!canResume(view, session, Date.now())) return;
    setQueue(view.queueOpen);
    clips.restoreQueueView(view.queue);
    if (view.target) {
      outcome = resumeMessage(view, page, playback.current);
      showNotice(outcome);
    }
  }

  async function applyUpdate() {
    if (refreshing || apply.disabled) return;
    const clips = getClips();
    const target = latest?.web;
    refreshing = true;
    outcome = "";
    try {
      await refresh();
      if (clips !== getClips() || !dialog.open || target !== latest?.web ||
          updatePlan(page, latest, current, blocker()).kind !== "available") return;
      if (!await clips.canRecoverSources()) {
        outcome = "本机有片段需要重新选择原文件。请在本房结束后更新。";
        return;
      }
      if (clips !== getClips() || !dialog.open || blocker()) return;
      if (!saveView(target)) {
        outcome = "无法保留当前席位或勾选，请在本房结束后更新。";
        return;
      }
      reloading = true;
      location.reload();
    } finally {
      refreshing = false;
      render();
    }
  }

  button.onclick = () => {
    dialog.showModal();
    void refresh();
    monitor = setInterval(render, 500);
  };
  dialog.addEventListener("close", () => clearInterval(monitor));
  check.onclick = refresh;
  apply.onclick = applyUpdate;
  const checkVisible = () => {
    if (!document.hidden && getSession() && getClips()) void refresh();
  };
  window.addEventListener("focus", checkVisible);
  document.addEventListener("visibilitychange", checkVisible);
  setInterval(checkVisible, 60_000);
  window.addEventListener("pagehide", event => {
    if (!event.persisted && !reloading) saveView();
  });
  return {connected};
}
