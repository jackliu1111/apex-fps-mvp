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
    if (busy()) window.addEventListener("beforeunload", warn);
    else window.removeEventListener("beforeunload", warn);
    send({type: "cut_status", task});
  }
  const open = byId("autoCut"), dialog = byId("cutDialog"), pick = byId("cutPick");
  const resume = byId("cutResume"), end = byId("cutStop"), list = byId("cutTasks");
  const store = createWatchDirStore({dbName: "room-cut-preferences"});
  let saved, controller, disposed = false;
  const status = text => { byId("cutStatus").textContent = text; };
  function render() {
    end.hidden = !controller;
    pick.hidden = !!controller;
    resume.hidden = !!controller || !saved;
    resume.textContent = "开启 · " + (saved?.name || "");
    open.textContent = controller ? "● 剪辑中" : "自动剪辑";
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
  function job(name) {
    const row = document.createElement("li"), label = document.createElement("strong"), info = document.createElement("span");
    label.textContent = name;
    row.append(label, info);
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
  async function start(previous) {
    if (controller || disposed) return;
    const run = controller = new AbortController();
    render();
    status("等待目录授权");
    try {
      const mode = "readwrite";
      const root = previous || await window.showDirectoryPicker({mode, id: "room-recordings"});
      run.signal.throwIfAborted();
      if (previous && await root.requestPermission({mode}) !== "granted") throw Error("未获得读写权限");
      run.signal.throwIfAborted();
      status("正在检查已有录像");
      list.replaceChildren();
      const {startEngine} = await import("./auto-cut-engine.mjs");
      await startEngine({root, signal: run.signal, status, job, stop, report,
        share: (artifact, details, signal) => share(artifact, {...details, task: reports.get(details.autoCut.taskId)}, signal),
      });
      run.signal.throwIfAborted();
      saved = root;
      void store.save(root);
    } catch (error) {
      if (controller === run) stop(error.name === "AbortError" ? "未开启" : error.message);
    }
  }
  list.replaceChildren();
  status("未开启");
  render();
  void store.load().then(handle => { if (!disposed && !saved) { saved = handle; render(); } });
  open.onclick = () => {
    if (!window.showDirectoryPicker) {
      status("请使用桌面 Chrome 或 Edge，通过 HTTPS 或 localhost 打开");
      pick.disabled = resume.disabled = true;
    }
    dialog.showModal();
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
      open.onclick = pick.onclick = resume.onclick = end.onclick = null;
    },
  };
}
