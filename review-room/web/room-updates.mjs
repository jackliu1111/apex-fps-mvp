const byId = id => document.getElementById(id);
const viewKey = room => "review-room.view." + room;
export const updateWindowMs = 30_000;

function label(id, value) {
  const node = byId(id);
  if (node.textContent !== value) node.textContent = value;
}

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
  return "网页已更新，已返回原房" + (view.clip ? "，" + position : "");
}

export function mountRoomUpdates({getSession, loadSession, getClips, playback, helper, request, setQueue, showNotice}) {
  const stamp = document.querySelector('meta[name="review-web"]')?.content;
  const page = stamp && stamp !== "__REVIEW_WEB_BUILD__" ? stamp : "";
  const dialog = byId("versionDialog");
  const button = byId("roomVersion");
  const check = byId("checkVersion");
  const apply = byId("applyUpdate");
  let latest, current, checking, refreshing = false, reloading = false, monitor;
  let lastMember, outcome = "", unsafe = false;
  let pendingView;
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
    label("roomVersion", pending ? "有更新" : "版本");
    button.classList.toggle("has-update", pending);
    if (button.title !== plan.message) button.title = plan.message;
    if (!dialog.open) return;
    const helperState = helper.getState();
    label("roomServiceVersion", current?.service || "未知");
    label("latestWebVersion", latest?.web || "未知");
    label("latestServiceVersion", latest?.service || "未知");
    label("helperVersion", helperState.status === "connected" ? helperState.version || "已连接，版本未知" : "未连接");
    label("updateStatus", checking ? "正在检查版本…" : unsafe && pending ? "有新版网页，暂时无法安全更新。" : plan.message);
    label("updateOutcome", outcome);
    check.disabled = !!checking || refreshing;
    apply.hidden = !pending;
    apply.disabled = plan.kind !== "available" || check.disabled || unsafe;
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
        room: session.room, member: session.member, expires: Date.now() + updateWindowMs, target,
        clip: state.clipId, time: state.mediaTime, rate: state.playbackRate,
        queueOpen: !byId("queue").hidden, queue: clips.captureQueueView(),
      }));
      return true;
    } catch {
      return false;
    }
  }

  const player = byId("player");
  function finishResume() {
    const session = getSession();
    if (!pendingView || pendingView.member !== session?.member || pendingView.room !== session?.room) return;
    const state = playback.current;
    if (!state) return;
    if (page === pendingView.target && state.clipId) {
      if (getClips()?.readyClip !== state.clipId || player.readyState < 2 || player.seeking) return;
      if (state.state === "paused" && (Math.abs(player.currentTime - state.mediaTime) > 0.05 ||
          player.playbackRate !== state.playbackRate)) return;
    }
    outcome = resumeMessage(pendingView, page, state);
    pendingView = null;
    render();
    showNotice(outcome);
  }
  for (const event of ["loadeddata", "seeked", "playing", "ratechange", "canplay"]) {
    player.addEventListener(event, finishResume);
  }

  function connected() {
    const session = getSession();
    const clips = getClips();
    if (lastMember !== session.member) {
      latest = current = undefined;
      lastMember = session.member;
      pendingView = null;
      unsafe = false;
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
      pendingView = view;
      outcome = "已返回原房，等待本机片段就绪。";
      finishResume();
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
      const sourceBlock = await clips.sourceUpdateBlock(latest).catch(() => "暂时无法校验本机片段，请稍后重试。");
      if (clips !== getClips() || !dialog.open || blocker() || target !== latest?.web) return;
      if (sourceBlock) {
        unsafe = true;
        outcome = sourceBlock;
        return;
      }
      if (!saveView(target)) {
        unsafe = true;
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
  function resetSafetyCheck() {
    if (unsafe) outcome = "";
    unsafe = false;
  }
  dialog.addEventListener("close", () => {
    clearInterval(monitor);
    resetSafetyCheck();
  });
  check.onclick = () => {
    resetSafetyCheck();
    void refresh();
  };
  apply.onclick = applyUpdate;
  const checkVisible = () => {
    if (!document.hidden && getSession() && getClips()) void refresh();
  };
  const pollTimer = setInterval(checkVisible, 60_000);
  const onPageHide = event => {
    if (!event.persisted) {
      clearInterval(pollTimer);
      if (!reloading) saveView();
    }
  };
  window.addEventListener("focus", checkVisible);
  document.addEventListener("visibilitychange", checkVisible);
  window.addEventListener("pagehide", onPageHide);
  function dispose() {
    clearInterval(monitor);
    clearInterval(pollTimer);
    window.removeEventListener("focus", checkVisible);
    document.removeEventListener("visibilitychange", checkVisible);
    window.removeEventListener("pagehide", onPageHide);
    for (const event of ["loadeddata", "seeked", "playing", "ratechange", "canplay"]) {
      player.removeEventListener(event, finishResume);
    }
  }
  return {connected, dispose, get reloading() { return reloading; }};
}
