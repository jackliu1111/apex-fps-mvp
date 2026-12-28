import {displayClipName, formatBytes, percent} from "./clip-status.mjs";
import {availableUploads, cancelTransfer, ongoing, startUpload, supportsUploads, transfersOnLeave, uploadSummary} from "./assistant-uploads.mjs";
import {rateMBpsToBytesPerSec} from "./rate-control.mjs";

const byId = id => document.getElementById(id);
const labels = {preparing: "准备中", uploading: "上传中", paused: "已暂停", retrying: "等待重试",
  complete: "已完成", cancelled: "已取消", failed: "上传失败"};
const roomLabel = room => "房间 " + room.slice(-6);
const forRoom = (job, session) => job.room === session?.room && ongoing(job);

function showText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

function taskTitle(name) {
  const split = name.lastIndexOf("__F");
  if (split <= 0) return displayClipName(name);
  const standard = "选片" + name.slice(split);
  const title = displayClipName(standard);
  return title === standard ? displayClipName(name) : name.slice(0, split) + " · " + title.slice(3);
}

function renderTasks(list, jobs, control) {
  const rows = new Map([...list.children].map(row => [row.dataset.id, row]));
  for (const job of jobs) {
    let row = rows.get(job.id);
    if (!row) {
      row = document.createElement("li");
      row.dataset.id = job.id;
      row.innerHTML = '<div class="helper-copy"><strong></strong><span class="hint"></span></div>' +
        '<button type="button"></button><button type="button" class="subtle">取消</button>';
      list.append(row);
    }
    rows.delete(job.id);
    row.dataset.state = job.state;
    const [toggle, cancel] = row.querySelectorAll("button");
    const paused = job.state === "paused";
    const heading = taskTitle(job.name);
    const title = row.querySelector("strong");
    title.title = job.name;
    showText(title, heading);
    const deadline = ongoing(job) && job.expiresAt ? "有效至 " + new Date(job.expiresAt)
      .toLocaleTimeString("zh-CN", {hour: "2-digit", minute: "2-digit", hour12: false}) : "";
    showText(row.querySelector("span"), [roomLabel(job.room), labels[job.state], job.error ||
      (ongoing(job) ? percent(job.sent, job.size) : ""), deadline].filter(Boolean).join(" · "));
    showText(toggle, paused ? "继续" : "暂停");
    toggle.hidden = !ongoing(job) || job.state === "preparing";
    cancel.hidden = !ongoing(job);
    toggle.onclick = () => control(job.id, paused ? "resume" : "pause", row);
    cancel.onclick = () => {
      if (confirm(`取消「${heading}」的后台上传？已保存成片会保留。`)) control(job.id, "cancel", row);
    };
  }
  for (const row of rows.values()) row.remove();
}

// This panel outlives any one room, as do the tasks kept by the local helper.
export function mountAssistantUploads({client, getContext, request, showNotice}) {
  const dialog = byId("localHelperDialog"), panel = byId("assistantUploads");
  const shortcut = byId("openUploads"), submit = byId("assistantConfirm");
  const issue = byId("assistantIssue"), list = byId("assistantJobs");
  let jobs = [], offers = [], selected, timer, reading, submitting = false, unavailable = false;
  let generation = 0;
  const pending = new Map();

  function warn(event) {
    event.preventDefault();
    event.returnValue = "";
  }

  function report(message = "") {
    issue.hidden = !message;
    showText(issue, message);
    if (message && !dialog.open) showNotice(message);
  }

  function release(id) {
    const item = pending.get(id);
    if (!item) return;
    pending.delete(id);
    clearTimeout(item.timeout);
    item.context.hold(id, false);
    if (!pending.size) window.removeEventListener("beforeunload", warn);
  }

  function options(context, helper) {
    if (!context?.connected || !supportsUploads(helper)) return [];
    const active = new Set(jobs.filter(job => forRoom(job, context.session)).map(job => job.clip));
    return availableUploads({...context, helper}).filter(item => !pending.has(item.clip) && !active.has(item.clip));
  }

  function refresh() {
    const context = getContext(), helper = client.getState();
    const active = jobs.filter(job => forRoom(job, context?.session));
    for (const [id, item] of pending) {
      const clip = context?.state?.clips.find(clip => clip.id === id);
      if (!clip || item.context.session !== context.session || clip.assistantUploading || clip.ready.every(Boolean) ||
          jobs.some(job => job.operationId === item.operationId && !ongoing(job))) release(id);
    }
    const candidates = options(context, helper);
    const hasJobs = !!(active.length || pending.size);
    shortcut.hidden = !hasJobs && !candidates.length;
    showText(shortcut, hasJobs ? "管理后台上传" : "交给助手上传");
    showText(byId("webUploadLabel"), hasJobs ? "网页上传" : "上传");
    if (!dialog.open) return;

    // Never expand a batch behind a visible confirmation.
    if (!selected && candidates.length) selected = new Set(candidates.map(item => item.clip));
    offers = candidates.filter(item => selected?.has(item.clip));
    const summary = submitting || pending.size ? "正在交接，请保持网页打开。" :
      unavailable ? "暂时无法联系助手，请检查它是否仍在运行。" : uploadSummary({...context, jobs});
    panel.hidden = !supportsUploads(helper) || !(offers.length || jobs.length || summary || !issue.hidden);
    if (panel.hidden) return;
    showText(byId("assistantUploadsTitle"), !offers.length && !jobs.length && !submitting && !unavailable && issue.hidden
      ? "网页上传" : "后台上传");
    const warning = context?.watching && summary ? "关页后，你的新录像不会自动分享到房间。" : "";
    showText(byId("assistantStatus"), summary + warning);
    byId("assistantOffer").hidden = !offers.length || submitting || unavailable;
    if (offers.length && !submitting) {
      const bytes = offers.reduce((sum, offer) => sum + offer.remaining, 0);
      const rate = Number((context.bytesPerSec / rateMBpsToBytesPerSec(1)).toFixed(2));
      const speed = rate ? " · 限速 " + rate + " MB/s" : "";
      const pause = context.paused ? " · 暂停中" : "";
      showText(byId("assistantTarget"), `${roomLabel(context.session.room)} · ${offers.length} 段 · 还剩 ${formatBytes(bytes)}${speed}${pause}`);
      const files = byId("assistantFiles");
      const ids = offers.map(item => item.clip).join(" ");
      if (files.dataset.ids !== ids) {
        files.dataset.ids = ids;
        files.replaceChildren(...offers.map(item => {
          const li = document.createElement("li");
          li.title = item.name;
          li.textContent = taskTitle(item.name);
          return li;
        }));
      }
      const tooSlow = rate && bytes / context.bytesPerSec >= 6 * 60 * 60;
      showText(byId("assistantConsent"), "只传以上已分享的成片，经服务器中转，可能包含语音。" +
        (tooSlow ? "按当前限速，6 小时内传不完。请先调高上传限速。" :
          context.paused ? "任务仍会暂停，请在 6 小时内继续并传完。" : "上传授权有效期 6 小时。"));
      submit.disabled = !!tooSlow;
    }
    renderTasks(list, jobs, control);
  }

  async function read() {
    if (!supportsUploads(client.getState())) return;
    if (reading) return reading;
    const epoch = generation;
    clearTimeout(timer);
    reading = client.getRoomUploads().then(current => {
      if (epoch !== generation) return;
      jobs = current;
      unavailable = false;
    }).catch(() => {
      if (epoch === generation) unavailable = true;
    }).finally(() => {
      if (epoch !== generation) return;
      reading = null;
      refresh();
      if (pending.size || (dialog.open && (unavailable || jobs.some(ongoing)))) {
        timer = setTimeout(read, unavailable ? 5000 : 1400);
      }
    });
    return reading;
  }

  async function control(id, action, row) {
    for (const button of row.querySelectorAll("button")) button.disabled = true;
    report();
    try {
      await client.controlRoomUpload(id, action);
    } catch {
      report("未能更改任务，请检查助手是否仍在运行。");
    } finally {
      await read();
      for (const button of row.querySelectorAll("button")) button.disabled = false;
    }
  }

  submit.onclick = async () => {
    const context = getContext(), batch = offers;
    if (!context?.connected || !batch.length || submitting) return;
    submitting = true;
    report();
    window.addEventListener("beforeunload", warn);
    for (const item of batch) {
      const id = item.clip;
      const timeout = setTimeout(() => release(id), 60000);
      pending.set(id, {context, operationId: crypto.randomUUID(), timeout});
      context.hold(id, true);
    }
    let errors = 0, reason = "";
    for (const offer of batch) {
      const entry = pending.get(offer.clip);
      if (!entry) continue;
      try {
        const job = await startUpload({...context, client, request, offer, operationId: entry.operationId});
        if (!jobs.some(item => item.id === job.id)) jobs.push(job);
      } catch (error) {
        release(offer.clip);
        errors++;
        if ([403, 409, 410, 422, 429, 507].includes(error.status)) reason = error.message;
      }
    }
    submitting = false;
    selected = null;
    if (errors) report(`${errors} 段未确认交接，请保持网页打开。` + reason);
    refresh();
    await read();
  };

  shortcut.onclick = () => byId("localHelperToggle").click();
  byId("localHelperToggle").addEventListener("click", () => {
    selected = null;
    refresh();
    void read();
  });
  client.subscribe(() => {
    generation++;
    reading = null;
    clearTimeout(timer);
    jobs = [];
    unavailable = false;
    selected = null;
    report();
    refresh();
    void read();
  });

  async function allowLeave() {
    const context = getContext();
    if (!context) return true;
    if (pending.size || submitting) {
      showNotice("正在交接，请在桌面助手里确认进度或取消。");
      return false;
    }
    if (!transfersOnLeave({...context, jobs}).length) return true;
    await read();
    const current = getContext();
    if (current?.session !== context.session) return false;
    const tasks = transfersOnLeave({...current, jobs});
    if (!tasks.length) return true;
    const leave = byId("leaveUploadsDialog");
    byId("leaveUploadsHint").textContent = `本房间还有 ${tasks.length} 段由助手上传。离开会停止网页监听和上传，已保存成片会保留。`;
    leave.returnValue = "";
    byId("leaveKeepUploads").onclick = () => leave.close("keep");
    byId("leaveCancelUploads").onclick = () => leave.close("cancel");
    leave.showModal();
    const choice = await new Promise(resolve => leave.addEventListener("close", () => resolve(leave.returnValue), {once: true}));
    if (choice !== "cancel") return choice === "keep";
    const results = await Promise.allSettled(tasks.map(task => cancelTransfer({client, request, session: current.session}, task)));
    await read();
    if (!results.some(result => result.status === "rejected")) return true;
    showNotice("有任务未能取消，请打开桌面助手查看。");
    return false;
  }
  return {refresh, allowLeave};
}
