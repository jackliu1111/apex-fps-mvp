import {createWatchDirStore} from "/cut/watch-dir-store.mjs";

const byId = id => document.getElementById(id);
const stages = {queued: "等待分析", analyzing: "分析中", cutting: "剪辑中", done: "剪辑完成",
  retry: "登记失败 · 待重试", stopped: "已停止", failed: "处理失败", empty: "无战斗"};
const active = task => ["queued", "analyzing", "cutting"].includes(task.stage);

function showActivity({members, cutTasks = []}) {
  const box = byId("cutActivity");
  const latest = cutTasks.at(-1)?.match;
  const rows = cutTasks.filter(t => active(t) || t.match === latest);
  box.hidden = !rows.length;
  const labels = rows.map(task => {
    const owner = members.find(m => m.id === task.member);
    const stage = active(task) && !owner?.online ? "连接中断" : stages[task.stage];
    const percent = active(task) && task.percent ? " " + task.percent + "%" : "";
    return "第 " + task.match + " 局 · " + (owner?.name || "已离开") + "　" + stage + percent;
  });
  const text = labels.join("\n");
  if (box.textContent !== text) box.textContent = text;
}

export function mountAutoCut(send, share) {
  const reports = new Map();
  const busy = () => Array.from(reports.values()).some(active);
  function warn(event) {
    event.preventDefault();
    event.returnValue = true;
  }
  function report(task) {
    const prev = reports.get(task.id);
    if (prev?.stage === task.stage && prev.percent === task.percent) return;
    reports.set(task.id, task);
    if (task.stage === "analyzing" && prev?.stage !== "analyzing") started = performance.now();
    if (prev && active(prev) && !active(task)) {
      const duration = timers.get(task.id);
      if (duration && prev.stage !== "queued") duration.textContent = "用时 " + elapsed();
      timers.delete(task.id);
    }
    refresh();
    if (busy()) window.addEventListener("beforeunload", warn);
    else window.removeEventListener("beforeunload", warn);
    send({type: "cut_status", task});
  }
  const open = byId("autoCut"), dialog = byId("cutDialog"), pick = byId("cutPick");
  const resume = byId("cutResume"), end = byId("cutStop"), list = byId("cutTasks");
  const drop = byId("cutDrop");
  const canDrop = typeof window.DataTransferItem?.prototype.getAsFileSystemHandle === "function";
  const store = createWatchDirStore({dbName: "room-cut-preferences"});
  let saved, controller, disposed = false;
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
    const text = controller ? label + clock : "自动剪辑";
    if (open.textContent !== text) open.textContent = text;
    byId("cutTimer").textContent = clock ? text : "";
    if (running && timers.has(task.id)) timers.get(task.id).textContent = "已用 " + elapsed();
  }
  function refresh() {
    paint();
    if (controller && (initializing || busy())) {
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
    drop.hidden = !!controller || !canDrop;
    end.hidden = !controller;
    pick.hidden = !!controller;
    resume.hidden = !!controller || !saved;
    resume.textContent = "开启 · " + (saved?.name || "");
    refresh();
    open.classList.toggle("watching", !!controller);
  }
  function stop(message = "已停止监听和新增投递，已登记的片段继续传输") {
    for (const task of reports.values()) if (active(task)) report({...task, stage: "stopped"});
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
      await startEngine({root, signal: run.signal, status, job, stop, report,
        share: (artifact, details, signal) => share(artifact, {...details, task: reports.get(details.autoCut.taskId)}, signal),
      });
      run.signal.throwIfAborted();
      saved = root;
      void store.save(root);
    } catch (error) {
      if (controller === run) {
        const cancelled = canDrop ? "未开启。若选择框未出现，请直接拖入录像目录" : "未开启";
        stop(error.name === "AbortError" ? cancelled : error.message);
      }
    }
  }
  list.replaceChildren();
  status("未开启");
  render();
  void store.load().then(handle => { if (!disposed && !saved) { saved = handle; render(); } });
  open.onclick = () => {
    if (!window.showDirectoryPicker) {
      if (!controller) status(canDrop ? "请拖入录像目录" : "请使用桌面 Chrome 或 Edge，通过 HTTPS 或 localhost 打开");
      pick.disabled = true;
    }
    dialog.showModal();
  };
  drop.ondragover = event => {
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    drop.classList.add("dragging");
  };
  drop.ondragleave = () => drop.classList.remove("dragging");
  drop.ondrop = async event => {
    event.preventDefault();
    drop.classList.remove("dragging");
    if (controller || disposed) return;
    const files = Array.from(event.dataTransfer.items).filter(item => item.kind === "file");
    try {
      // Read the handle before the drag data store closes. Request write access
      // only on a subsequent click so the browser has fresh user activation.
      const handle = files.length === 1 && await files[0].getAsFileSystemHandle();
      if (disposed || controller) return;
      if (handle?.kind !== "directory") return status("请只拖入一个录像目录");
      saved = handle;
      status("已选择 " + handle.name + "，请点击开启并允许读写");
      render();
    } catch {
      if (!disposed && !controller) status("无法读取拖入的目录，请重新选择");
    }
  };
  pick.onclick = () => start(null);
  resume.onclick = () => start(saved);
  end.onclick = () => stop();
  return {
    sync(snapshot, restart) {
      showActivity(snapshot);
      if (restart) for (const task of reports.values()) send({type: "cut_status", task});
    },
    get busy() { return busy(); },
    get active() { return !!controller; },
    stop,
    dispose() {
      disposed = true;
      stop();
      dialog.close();
      saved = null;
      list.replaceChildren();
      drop.ondragover = drop.ondragleave = drop.ondrop = null;
      open.onclick = pick.onclick = resume.onclick = end.onclick = null;
    },
  };
}
