const byId = id => document.getElementById(id);
const running = job => ["analyzing", "cutting", "queued"].includes(job.status);
const labels = {queued: "等待中", analyzing: "分析中", cutting: "剪辑中", empty: "未找到候选片段",
  review: "请检查成片", pending: "等待录像写完", failed: "剪辑失败", stopped: "已停止"};

function describe(job) {
  if (job.status === "done") return `已保存 ${job.count} 段 · ApexLocalCut/${job.output}`;
  if (job.error) return job.error;
  if (running(job) && job.percent) return labels[job.status] + " " + job.percent + "%";
  return labels[job.status] || "已停止";
}

function renderJobs(list, state, retry, busy) {
  const rows = new Map([...list.children].map(row => [row.dataset.id, row]));
  for (const job of state.jobs || []) {
    let row = rows.get(job.id);
    if (!row) {
      row = document.createElement("li");
      row.dataset.id = job.id;
      row.innerHTML = '<div class="helper-copy"><strong></strong><span class="hint"></span></div>' +
        '<button type="button">重试</button>';
      row.querySelector("strong").textContent = job.name;
      row.querySelector("button").onclick = () => retry(job.id);
      list.prepend(row);
    }
    rows.delete(job.id);
    row.dataset.state = job.status;
    const info = row.querySelector("span"), button = row.querySelector("button");
    const text = describe(job);
    if (text !== info.textContent) info.textContent = text;
    button.hidden = !state.enabled || !state.available || !["failed", "pending"].includes(job.status);
    button.disabled = busy;
  }
  for (const row of rows.values()) row.remove();
}

export function mountLocalCuts({client, roomWatching}) {
  const dialog = byId("localHelperDialog"), panel = byId("localCuts"), summary = byId("localCutSummary");
  const folder = byId("localCutFolder"), status = byId("localCutStatus"), issue = byId("localCutError");
  const pick = byId("localCutPick"), toggle = byId("localCutToggle"), list = byId("localCutJobs");
  let current, timer, generation = 0, busy = false;
  const supported = () => client.isConnected() && client.getState().capabilities.includes("offline-cut");

  function message(text = "") {
    issue.hidden = !text;
    issue.textContent = text;
  }

  function render() {
    const state = current;
    const active = state?.enabled || state?.stopPending;
    const waiting = state?.roomWatching || roomWatching();
    panel.toggleAttribute("data-active", !!active);
    if (!state) {
      summary.textContent = issue.hidden ? "正在读取" : "暂时无法连接";
      pick.hidden = toggle.hidden = true;
      status.textContent = folder.textContent = "";
      list.replaceChildren();
      return;
    }
    const task = state.jobs?.find(running);
    summary.textContent = state.locked ? "另一网站正在使用" : state.stopPending ? "请重试停止" :
      active ? (task ? describe(task) : "正在监听") : "未开启 · 只存本机";
    folder.textContent = state.folder ? "录像目录 · " + state.folder : "";
    pick.textContent = state.folder ? "更换目录" : "选择目录";
    pick.hidden = state.locked || active || !state.available || !!waiting;
    pick.disabled = busy;
    toggle.hidden = state.locked || !active && (!state.available || !state.folder || !!waiting);
    toggle.disabled = busy;
    toggle.textContent = state.stopPending ? "重试停止" : active ? "停止本机剪辑" : "开启本机剪辑";
    toggle.classList.toggle("primary", !active);
    status.textContent = state.error || (!state.available ? "需要在电脑上安装 Chrome 或 Edge。" :
      !active && waiting ? "复盘房正在自动分享。请先在「自动剪辑」里停止监听。" :
      active ? "关页后本机剪辑继续。停止会中断当前剪辑，已保存成片会保留。" :
      "开启后，关掉复盘页也能剪。助手会单独启动 Chrome 或 Edge。");
    renderJobs(list, state, id => run("retry", id), busy);
  }

  async function run(action, id) {
    if (busy || !supported() || !dialog.open) return;
    clearTimeout(timer);
    const epoch = ++generation;
    busy = !!action;
    if (action) {
      render();
      message();
    }
    try {
      if (action === "pick") {
        await client.pickDirectory("room-auto-cut", "选择录像监听目录，成片只存到其中的 ApexLocalCut 文件夹");
        if (generation !== epoch) return;
      }
      const next = !action || action === "pick" ? await client.getOfflineCuts() :
        await client.controlOfflineCuts(action, {id, revision: current.revision});
      if (generation !== epoch) return;
      current = next;
      message();
    } catch (error) {
      if (generation !== epoch || error.name === "AbortError") return;
      if (action && error.status === 409) {
        const latest = await client.getOfflineCuts().catch(() => null);
        if (generation !== epoch) return;
        current = latest;
      }
      if (!action) current = null;
      message(error.status === 409 ? (current?.error ? "" : error.message) : "无法联系助手，请确认助手仍在运行，再重新连接。");
    } finally {
      if (generation === epoch) {
        busy = false;
        render();
        if (dialog.open && (panel.open || current?.enabled || !current)) {
          timer = setTimeout(() => run(), current?.enabled ? 2000 : 5000);
        }
      }
    }
  }

  function refresh() {
    clearTimeout(timer);
    generation++;
    current = null;
    busy = false;
    message();
    panel.hidden = !supported();
    if (panel.hidden) panel.open = false;
    render();
    if (!panel.hidden && dialog.open) void run();
  }

  pick.onclick = () => run("pick");
  toggle.onclick = () => run(current.enabled || current.stopPending ? "stop" : "start");
  panel.addEventListener("toggle", () => { if (panel.open) void run(); });
  dialog.addEventListener("close", () => clearTimeout(timer));
  byId("localHelperToggle").addEventListener("click", refresh);
  client.subscribe(refresh);
  refresh();
}
