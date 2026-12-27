import {mountManualCut} from "./manual-cut.mjs";
import {createWatchDirStore} from "/cut/watch-dir-store.mjs";

const byId = id => document.getElementById(id);
const stages = {queued: "等待分析", analyzing: "分析中", cutting: "剪辑中", done: "剪辑完成",
  retry: "登记失败 · 待重试", stopped: "已停止", failed: "处理失败", empty: "无战斗"};
const active = task => ["queued", "analyzing", "cutting"].includes(task.stage);

function cutReport({discoveryMark, ...task}) {
  if (Number.isFinite(discoveryMark)) task.discoveryAgeMs = Math.round(performance.now() - discoveryMark);
  return task;
}

function showActivity({members, cutTasks = []}) {
  const box = byId("cutActivity");
  // Keep progress independent of queue order and of any game numbering.
  const latest = new Map(cutTasks.map(t => [t.member, t]));
  const rows = cutTasks.filter(t => active(t) || t === latest.get(t.member));
  box.hidden = !rows.length;
  const labels = rows.map(task => {
    const owner = members.find(m => m.id === task.member);
    const stage = active(task) && !owner?.online ? "连接中断" : stages[task.stage];
    const percent = active(task) && task.percent ? " " + task.percent + "%" : "";
    const reason = (task.stage === "failed" || task.stage === "retry") && task.reason
      ? "（" + task.reason + "）" : "";
    return (owner?.name || "已离开") + "　" + stage + percent + reason;
  });
  const text = labels.join("\n");
  if (box.textContent !== text) box.textContent = text;
}

function isWindowsClient() {
  try {
    if (navigator.userAgentData?.platform) return /windows/i.test(navigator.userAgentData.platform);
    return /Windows/i.test(navigator.userAgent || "");
  } catch {
    return false;
  }
}

export function mountAutoCut(send, share, {session, shareWhole, cancelShare, localHelper = null, isWindows = isWindowsClient()} = {}) {
  const reports = new Map();
  const watchingBusy = () => initializing || Array.from(reports.values()).some(active);
  const busy = () => manual.busy || Boolean(watchingBusy()) || Array.from(reports.values()).some(task => task.stage === "retry");
  function warn(event) {
    event.preventDefault();
    event.returnValue = true;
  }
  function report(task) {
    const prev = reports.get(task.id);
    if (prev?.stage === task.stage && prev.percent === task.percent && (prev.reason || "") === (task.reason || "")) return;
    reports.set(task.id, task);
    if (task.stage === "analyzing" && prev?.stage !== "analyzing") started = performance.now();
    if (prev && active(prev) && !active(task)) {
      const duration = timers.get(task.id);
      if (duration && prev.stage !== "queued") duration.textContent = "用时 " + elapsed();
      timers.delete(task.id);
    }
    refresh();
    send({type: "cut_status", task: cutReport(task)});
  }
  const open = byId("autoCut"), dialog = byId("cutDialog"), pick = byId("cutPick");
  const resume = byId("cutResume"), end = byId("cutStop"), list = byId("cutTasks");
  const drop = byId("cutDrop"), dismiss = byId("cutDismiss");
  const watchKey = "room-cut-watch." + session.room + "." + session.member;
  let needsResume = false;
  try { needsResume = sessionStorage.getItem(watchKey) === "active"; } catch {}
  function rememberWatching(enabled) {
    needsResume = false;
    try {
      if (enabled) sessionStorage.setItem(watchKey, "active");
      else sessionStorage.removeItem(watchKey);
    } catch {}
  }
  const manual = mountManualCut({session, share, shareWhole, cancelShare, onChange: refresh});
  const helperGate = byId("cutHelperGate");
  const helperRetryBtn = byId("cutHelperRetryBtn");
  const helperFeedback = byId("cutHelperFeedback");
  const allowBrowserBtn = byId("cutAllowBrowser");
  const browserFallback = byId("cutBrowserFallback");
  const helperNotice = byId("cutHelperNotice");
  const helperNoticeText = byId("cutHelperNoticeText");
  const openHelperBtn = byId("cutOpenHelper");
  const canDrop = typeof window.DataTransferItem?.prototype.getAsFileSystemHandle === "function";
  const store = createWatchDirStore({dbName: "room-cut-preferences"});
  let saved, controller, stopHelperSSE = null, unsubHelper = null, disposed = false, bypassHelperGate = false;
  const timers = new Map();
  let started, tick, initializing;
  function elapsed() {
    const seconds = Math.floor((performance.now() - started) / 1000);
    return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
  }
  function paint() {
    const task = Array.from(reports.values()).find(active);
    const running = task && task.stage !== "queued";
    const label = initializing || (task ? stages[task.stage] : "监听中");
    const clock = running || initializing ? " " + elapsed() : "";
    const text = manual.label || (controller ? label + clock : needsResume ? "恢复监听" : "自动剪辑");
    if (open.textContent !== text) open.textContent = text;
    byId("cutTimer").textContent = clock ? label + clock : "";
    if (running && timers.has(task.id)) timers.get(task.id).textContent = "已用 " + elapsed();
  }
  function refresh() {
    paint();
    if (busy()) window.addEventListener("beforeunload", warn);
    else window.removeEventListener("beforeunload", warn);
    if (controller && watchingBusy()) {
      tick ??= setInterval(paint, 1000);
    } else {
      clearInterval(tick);
      tick = null;
    }
  }
  function status(text, phase) {
    byId("cutStatus").textContent = text;
    initializing = phase;
    refresh();
  }
  function render() {
    const helperState = localHelper?.getState?.();
    const helperConnected = Boolean(localHelper?.isConnected());
    const helperConnecting = helperState?.status === "connecting";
    const helperRoomName = helperConnected && helperState?.scopes?.roomAutoCut?.configured
      ? helperState.scopes.roomAutoCut.name
      : "";
    const gateActive = Boolean(isWindows && localHelper && !helperConnected && !controller && !bypassHelperGate);

    if (helperGate) {
      helperGate.hidden = !gateActive;
    }
    if (helperRetryBtn) {
      helperRetryBtn.disabled = helperConnecting;
      helperRetryBtn.textContent = helperConnecting ? "自动检测中…" : "已启动，重试检测";
    }
    if (helperFeedback && gateActive) {
      let msg = "";
      let tone = "info";
      if (helperConnecting) {
        msg = "正在自动检测电脑后台的本机磁盘助手（首次请点浏览器左上角「允许」）…";
      } else if (helperState?.errorCode === "upgrade_required") {
        msg = "检测到旧版助手，请先右键托盘退出旧版，再下载最新版（无需配对码）。";
        tone = "error";
      } else if (helperState?.errorCode === "lna_blocked_or_not_running" || helperState?.errorCode === "unreachable" || helperState?.errorCode === "timeout") {
        msg = "未检测到运行中的本机助手：请先下载并双击启动（右下角出现托盘图标），然后点「已启动，重试检测」。";
        tone = "error";
      } else if (helperState?.errorCode === "origin_rejected") {
        msg = "当前助手版本不支持该页面地址，请点击上方按钮下载最新版。";
        tone = "error";
      }
      helperFeedback.textContent = msg;
      helperFeedback.hidden = !msg;
      helperFeedback.dataset.tone = tone;
    } else if (helperFeedback) {
      helperFeedback.hidden = true;
    }

    if (helperNotice && helperNoticeText) {
      helperNotice.hidden = gateActive;
      helperNotice.dataset.mode = helperConnected ? "helper" : "browser";
      helperNoticeText.textContent = helperConnected
        ? "已自动连接本机磁盘助手：录像将由本机后台监听并防锁写入，切回游戏也不中断。"
        : "当前为纯浏览器模式（需保持页面前台）。";
    }
    if (openHelperBtn) {
      openHelperBtn.hidden = !helperConnected;
      openHelperBtn.textContent = "复盘缓存设置";
    }
    drop.hidden = gateActive || !!controller || !canDrop || helperConnected;
    end.hidden = !controller;
    dismiss.hidden = !!controller || !needsResume;
    pick.hidden = gateActive || !!controller;
    pick.disabled = !helperConnected && !window.showDirectoryPicker;
    const canResume = !gateActive && !controller && (Boolean(saved) || Boolean(helperRoomName));
    resume.hidden = !canResume;
    resume.textContent = helperRoomName && (!saved || saved.__isLocalHelper)
      ? "开启 · " + helperRoomName + "（本机助手）"
      : "开启 · " + (saved?.name || "");
    refresh();
    open.classList.toggle("watching", !!controller);
  }
  function stop(message = "已停止监听，已登记的片段继续传输") {
    rememberWatching(false);
    for (const task of reports.values()) {
      if (active(task) || task.stage === "retry") report({...task, stage: "stopped", reason: ""});
    }
    if (stopHelperSSE) {
      stopHelperSSE();
      stopHelperSSE = null;
    }
    controller?.abort();
    controller = null;
    for (const info of list.querySelectorAll("li span")) {
      if (/^(分析中|剪辑 |校验成片|等待分析|读取音视频)/.test(info.textContent)) info.textContent = "已停止";
      info.querySelector("button")?.remove();
    }
    status(message);
    render();
  }
  function job(name, id) {
    const row = document.createElement("li"), label = document.createElement("strong"), info = document.createElement("span");
    label.textContent = name;
    row.append(label, info);
    if (id) {
      const duration = document.createElement("small");
      timers.set(id, duration);
      row.append(duration);
    }
    list.prepend(row);
    return (text, retry) => {
      info.textContent = text;
      if (retry) {
        const button = document.createElement("button");
        button.textContent = "重试上传";
        button.onclick = retry;
        info.append(" ", button);
      }
    };
  }
  async function authorize(previous) {
    if (localHelper?.isConnected()) {
      if (previous?.__isLocalHelper && localHelper.getState().scopes?.roomAutoCut?.configured) {
        return localHelper.createRoomAutoCutDirectoryHandle();
      }
      if (!previous) {
        await localHelper.pickDirectory("room-auto-cut");
        return localHelper.createRoomAutoCutDirectoryHandle();
      }
    }
    const mode = "readwrite";
    if (!previous) return window.showDirectoryPicker({mode, id: "room-recordings"});
    if (await previous.requestPermission({mode}) !== "granted") throw Error("未获得读写权限");
    return previous;
  }
  async function start(previous) {
    if (controller || disposed) return;
    const run = controller = new AbortController();
    started = performance.now();
    status("等待目录授权", "待授权");
    try {
      // Invoke the native prompt while the initiating button is still focused.
      const permission = authorize(previous);
      render();
      const root = await permission;
      run.signal.throwIfAborted();
      status("正在检查已有录像", "检查中");
      list.replaceChildren();
      const {startEngine} = await import("./auto-cut-engine.mjs");
      const engine = await startEngine({root, signal: run.signal, status, job, stop, report,
        share: (artifact, details, signal) => share(artifact, {...details,
          get task() { return cutReport(reports.get(details.autoCut.taskId)); },
        }, signal),
      });
      run.signal.throwIfAborted();
      if (root.__isLocalHelper && localHelper?.isConnected()) {
        stopHelperSSE = localHelper.subscribeWatch(({event, data}) => {
          if (event === "file" && data?.type === "ready") {
            void engine?.pollNow?.().catch(() => {});
          }
        }, {scope: "room-auto-cut"});
      }
      saved = root;
      rememberWatching(true);
      if (!root.__isLocalHelper) void store.save(root);
    } catch (error) {
      if (controller === run) {
        const cancelled = canDrop ? "未开启。若选择框未出现，请直接拖入录像目录" : "未开启";
        stop(error.name === "AbortError" ? cancelled : error.message);
      }
    }
  }
  list.replaceChildren();
  status(needsResume ? "刷新后监听已暂停，请重新开启。暂停期间的录像可在上方单独剪辑。" : "未开启");
  render();
  void store.load().then(handle => { if (!disposed && !saved) { saved = handle; render(); } });
  if (localHelper?.subscribe) {
    unsubHelper = localHelper.subscribe(state => {
      if (disposed) return;
      if (state.status !== "connected" && controller && saved?.__isLocalHelper) {
        stop("本地伴生助手已断开，自动剪辑已停止");
      }
      render();
    });
  }
  open.onclick = () => {
    bypassHelperGate = false;
    if (browserFallback) browserFallback.open = false;
    const helperConnected = Boolean(localHelper?.isConnected());
    if (!helperConnected && !window.showDirectoryPicker) {
      if (!controller) status(canDrop ? "请拖入录像目录" : "请使用桌面 Chrome 或 Edge，通过 HTTPS 或 localhost 打开");
      pick.disabled = true;
    } else {
      pick.disabled = false;
    }
    render();
    dialog.showModal();
    if (!helperConnected && localHelper?.hasPreviousConnection?.()) {
      void localHelper.autoConnect?.();
    }
  };
  drop.ondragover = event => {
    event.stopPropagation();
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    drop.classList.add("dragging");
  };
  drop.ondragleave = () => drop.classList.remove("dragging");
  drop.ondrop = async event => {
    event.stopPropagation();
    event.preventDefault();
    drop.classList.remove("dragging");
    if (controller || disposed) return;
    const files = Array.from(event.dataTransfer.items).filter(item => item.kind === "file");
    try {
      // Read the handle before the drag data store closes. Request write access
      // only on a subsequent click so the browser has fresh user activation.
      const handle = files.length === 1 && await files[0].getAsFileSystemHandle();
      if (disposed || controller) return;
      if (handle?.kind === "file") {
        const file = await handle.getFile();
        if (!disposed && file.size) return manual.takeFile(file);
      }
      if (handle?.kind !== "directory") return status("请只拖入一个录像目录");
      saved = handle;
      status("已选择 " + handle.name + "，请点击开启并允许读写");
      render();
    } catch {
      if (!disposed && !controller) status("无法读取拖入的目录，请重新选择");
    }
  };
  if (helperRetryBtn) {
    helperRetryBtn.onclick = async () => {
      if (!localHelper?.autoConnect) return;
      const next = await localHelper.autoConnect();
      if (next.status === "connected") {
        bypassHelperGate = false;
        render();
      }
    };
  }
  if (allowBrowserBtn) {
    allowBrowserBtn.onclick = () => {
      bypassHelperGate = true;
      render();
    };
  }
  if (openHelperBtn) {
    openHelperBtn.onclick = () => {
      if (dialog.open) dialog.close();
      byId("localHelperToggle")?.click();
    };
  }
  pick.onclick = () => start(null);
  resume.onclick = () => {
    if (localHelper?.isConnected() && localHelper.getState().scopes?.roomAutoCut?.configured && (!saved || saved.__isLocalHelper)) {
      start(localHelper.createRoomAutoCutDirectoryHandle());
      return;
    }
    start(saved);
  };
  end.onclick = () => stop();
  dismiss.onclick = () => stop("未开启");
  return {
    sync(snapshot, restart) {
      showActivity(snapshot);
      if (restart) for (const task of reports.values()) send({type: "cut_status", task: cutReport(task)});
    },
    get busy() { return busy(); },
    get active() { return !!controller; },
    offer: manual.offer,
    removeClip: manual.removeClip,
    stop() { manual.stop(); stop(); },
    dispose(remove = true) {
      disposed = true;
      unsubHelper?.();
      unsubHelper = null;
      stop();
      dialog.close();
      saved = null;
      list.replaceChildren();
      drop.ondragover = drop.ondragleave = drop.ondrop = null;
      open.onclick = pick.onclick = resume.onclick = end.onclick = dismiss.onclick = null;
      if (openHelperBtn) openHelperBtn.onclick = null;
      if (helperRetryBtn) helperRetryBtn.onclick = null;
      if (allowBrowserBtn) allowBrowserBtn.onclick = null;
      return manual.dispose(remove);
    },
  };
}
