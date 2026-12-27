import {mountManualCut} from "./manual-cut.mjs";
import {createWatchDirStore} from "/cut/watch-dir-store.mjs";

const byId = id => document.getElementById(id);
const stages = {queued: "等待分析", analyzing: "分析中", cutting: "剪辑中", done: "剪辑完成",
  retry: "登记失败 · 待重试", stopped: "已停止", failed: "处理失败", empty: "无战斗"};
const active = task => ["queued", "analyzing", "cutting"].includes(task.stage);
const finishing = task => task.stage === "cutting" && task.percent >= 100;
const stageName = task => finishing(task) ? "准备分享" : stages[task.stage];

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
    const stage = active(task) && !owner?.online ? "连接中断" : stageName(task);
    const percent = active(task) && task.percent && !finishing(task) ? " " + task.percent + "%" : "";
    const reason = (task.stage === "failed" || task.stage === "retry") && task.reason
      ? "（" + task.reason + "）" : "";
    return (owner?.name || "已离开") + "　" + stage + percent + reason;
  });
  const text = labels.join("\n");
  if (box.textContent !== text) box.textContent = text;
}

export function mountAutoCut(send, share, {session, shareWhole, cancelShare, localHelper = null} = {}) {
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
  const helperNoticeText = byId("cutHelperNoticeText");
  const openHelperBtn = byId("cutOpenHelper");
  const canDrop = typeof window.DataTransferItem?.prototype.getAsFileSystemHandle === "function";
  const store = createWatchDirStore({dbName: "room-cut-preferences"});
  let saved, controller, stopHelperSSE = null, unsubHelper = null, disposed = false;
  let reselectFolder = false;
  let watchingWithHelper = false;
  const timers = new Map();
  let started, tick, initializing;
  function elapsed() {
    const seconds = Math.floor((performance.now() - started) / 1000);
    return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
  }
  function paint() {
    const task = Array.from(reports.values()).find(active);
    const running = task && task.stage !== "queued";
    const label = initializing || (task ? stageName(task) : "监听中");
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
    const helperRoomName = helperConnected && helperState?.scopes?.roomAutoCut?.configured
      ? helperState.scopes.roomAutoCut.name
      : "";
    helperNoticeText.textContent = (controller ? watchingWithHelper : helperConnected)
      ? "助手已连接。房间监听会在关页后停止。只想存到电脑上，可以在助手里开启本机剪辑。"
      : "用浏览器监听时，请保持复盘页在前台。";
    openHelperBtn.hidden = !localHelper;
    drop.hidden = !!controller || !canDrop || helperConnected;
    end.hidden = !controller;
    dismiss.hidden = !!controller || !needsResume;
    pick.hidden = !!controller;
    pick.disabled = !helperConnected && !window.showDirectoryPicker;
    const savedBrowserFolder = saved && !saved.__isLocalHelper;
    resume.hidden = !!controller || (!savedBrowserFolder && (!helperRoomName || reselectFolder));
    resume.textContent = helperRoomName && (!saved || saved.__isLocalHelper)
      ? "开启 · " + helperRoomName + "（桌面助手）"
      : "开启 · " + (saved?.name || "");
    refresh();
    open.classList.toggle("watching", !!controller);
  }
  function stop(message = "已停止监听，已登记的片段继续传输", code) {
    if (code === "room_folder_changed") reselectFolder = true;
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
    watchingWithHelper = false;
    for (const info of list.querySelectorAll("[data-busy]")) {
      info.textContent = "已停止";
      info.removeAttribute("data-busy");
    }
    for (const button of list.querySelectorAll("button")) button.remove();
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
    return (text, {busy = false, retry} = {}) => {
      info.toggleAttribute("data-busy", busy);
      info.textContent = text;
      if (retry) {
        const button = document.createElement("button");
        button.textContent = "重试上传";
        button.onclick = retry;
        info.append(" ", button);
      }
    };
  }
  async function requireRoomMode(previous) {
    if (!localHelper?.isConnected() || !localHelper.getState().capabilities.includes("offline-cut")) return;
    const local = await localHelper.getOfflineCuts();
    if (local.enabled || local.locked || local.stopPending) {
      throw Error("要自动分享，请先在桌面助手里停止本机剪辑。");
    }
    if (previous && previous.cutRevision !== local.revision) {
      throw Object.assign(Error("录像目录已更改，请点「选择目录并开启」重新确认。"), {code: "room_folder_changed"});
    }
  }
  async function authorize(previous) {
    if (watchingWithHelper) {
      await requireRoomMode(previous);
      if (!previous) {
        await localHelper.pickDirectory("room-auto-cut");
        reselectFolder = false;
      }
      return previous || localHelper.createRoomAutoCutDirectoryHandle();
    }
    const mode = "readwrite";
    const dir = previous || await window.showDirectoryPicker({mode, id: "room-recordings"});
    if (previous && await dir.requestPermission({mode}) !== "granted") throw Error("未获得读写权限");
    await requireRoomMode();
    return dir;
  }
  async function start(previous) {
    if (controller || disposed) return;
    const run = controller = new AbortController();
    watchingWithHelper = previous ? Boolean(previous.__isLocalHelper) : Boolean(localHelper?.isConnected());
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
        share: (artifact, details, signal, progress) => share(artifact, {...details,
          get task() { return cutReport(reports.get(details.autoCut.taskId)); },
        }, signal, progress),
      });
      run.signal.throwIfAborted();
      if (root.__isLocalHelper && localHelper?.isConnected()) {
        stopHelperSSE = localHelper.subscribeWatch(({event, data}) => {
          if (event === "file" && data?.type === "ready") {
            void engine?.pollNow?.().catch(() => {});
          }
        }, {scope: "room-auto-cut", cutRevision: root.cutRevision});
      }
      saved = root;
      rememberWatching(true);
      if (!root.__isLocalHelper) void store.save(root);
    } catch (error) {
      if (controller === run) {
        const cancelled = canDrop && !localHelper?.isConnected()
          ? "未开启。若选择框未出现，请直接拖入录像目录"
          : "已取消，未开启监听";
        stop(error.name === "AbortError" ? cancelled : error.message, error.code);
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
      if (state.status !== "connected") reselectFolder = false;
      if (state.status !== "connected" && watchingWithHelper) {
        stop("桌面助手已断开，已停止监听");
      }
      render();
    });
  }
  open.onclick = () => {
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
  openHelperBtn.onclick = () => {
    byId("cutFilePreview").pause();
    byId("localHelperToggle").click();
  };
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
      openHelperBtn.onclick = null;
      return manual.dispose(remove);
    },
  };
}
