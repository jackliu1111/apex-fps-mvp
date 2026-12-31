import {formatDuration, rangeLabel} from "/cut/media-time.mjs";
import {percent, clipTitle, formatBytes, measureRate, memberTransfer, rateLabel, rateLifetime, recipientProgress, transferEstimate, uploadedBytes} from "./clip-status.mjs";
import {createThumbnails} from "./clip-thumbnails.mjs";
import {mountArrangement, clipActions} from "./arrangement.mjs";
import {canSortQueue, filterQueue, formatTime, nextInQueue} from "./arrangement-model.mjs";
import {confirmRecovery, needsCopy, recoveryOrder} from "./recovery.mjs";

const byId = id => document.getElementById(id);

function node(tag, className, text = "") {
  const el = document.createElement(tag);
  el.className = className;
  el.textContent = text;
  return el;
}

function text(el, value) {
  if (el.textContent !== value) el.textContent = value;
}

function attribute(el, name, value) {
  if (el.getAttribute(name) !== value) el.setAttribute(name, value);
}

function createRow(clip, send, resumeUpload, restoreCloud, needsPermission, refresh) {
  const {id} = clip;
  const row = node("li", "clip-row");
  row.dataset.clipId = id;
  const {check, more, menu, next, remove, up, down} = clipActions(clip);
  const select = node("button", "clip-select");
  select.type = "button";
  const cut = clip.autoCut;
  const range = cut && rangeLabel({start: cut.startMs / 1000, end: cut.endMs / 1000});
  const details = [clip.sourceFileName || clip.name, range, formatBytes(clip.size),
    clip.uploadedAt && formatTime(clip.uploadedAt) + " 上传"].filter(Boolean).join(" · ");
  select.onclick = () => {
    if (select.getAttribute("aria-pressed") !== "true") send({type: "select_clip", clipId: id});
  };

  const thumb = node("span", "clip-thumb");
  const canvas = node("canvas", "clip-preview");
  canvas.setAttribute("aria-hidden", "true");
  canvas.width = 320;
  canvas.height = 180;
  canvas.hidden = true;
  const badge = node("span", "clip-badge");
  thumb.append(canvas, badge, node("span", "clip-duration", formatDuration(clip.duration)));
  const content = node("span", "clip-description");
  const name = node("strong", "clip-name", clipTitle(clip));
  const meta = node("span", "clip-meta");
  const owner = node("span", "clip-owner");
  const info = node("span", "clip-info");
  meta.append(owner, info);
  const source = node("span", "clip-source");
  content.append(name, meta, source);
  select.append(thumb, content);

  const resume = node("button", "clip-resume", "重选");
  resume.type = "button";
  resume.title = "重选原文件，找回此片段";
  const restore = node("button", "clip-restore", "补传");
  restore.type = "button";
  restore.title = "用本机副本通过服务器中转补传给队友";
  restore.hidden = true;
  const picker = node("input", "resume-picker");
  picker.type = "file";
  picker.accept = ".mp4,.webm,.mkv";
  picker.hidden = true;
  const rate = node("span", "clip-rate");
  const bar = node("span", "transfer-bar");
  const parts = {row, name, select, details, source, canvas, owner, info, resume, restore, bar, rate,
    check, badge, more, next, remove, up, down, checking: false, restoring: false};
  resume.onclick = async () => {
    if (needsPermission.has(id)) {
      parts.checking = resume.disabled = true;
      const found = await resumeUpload(id);
      parts.checking = false;
      if (!row.isConnected) return;
      refresh();
      if (found || resume.disabled || resume.hidden) return;
      if (!navigator.userActivation?.isActive) return;
    }
    picker.click();
  };
  restore.onclick = async () => {
    if (restore.disabled || parts.restoring || !row.isConnected) return;
    parts.restoring = restore.disabled = true;
    text(restore, "校验");
    try {
      if (parts.clip.preferDirect && await confirmRecovery([parts.clip]) !== "recover") return;
      const ok = await restoreCloud(id);
      if (ok === false) {
        picker.hidden = false;
        if (navigator.userActivation?.isActive) picker.click();
      }
    } finally {
      parts.restoring = false;
      restore.disabled = select.disabled;
      text(restore, "补传");
    }
  };
  picker.onchange = async () => {
    const [file] = picker.files;
    picker.value = "";
    picker.hidden = true;
    if (!file || resume.disabled || !row.isConnected) return;
    parts.checking = resume.disabled = true;
    text(resume, "校验");
    try {
      await resumeUpload(id, file);
    } finally {
      parts.checking = false;
      resume.disabled = select.disabled;
      text(resume, "重选");
    }
  };
  row.append(check, select, more, menu, rate, bar, restore, resume, picker);
  return parts;
}

function createMember() {
  const row = node("li", "ready-member");
  const name = node("span", "ready-name");
  const status = node("span", "ready-status");
  const bar = node("span", "transfer-bar");
  const rate = node("span", "clip-rate");
  row.append(name, status, rate, bar);
  return {row, name, status, bar, rate};
}

function meter(parts, bytes, size, label) {
  if (parts.bar.hidden !== (bytes == null)) parts.bar.hidden = bytes == null;
  if (bytes != null) {
    const value = percent(bytes, size);
    if (parts.bar.style.getPropertyValue("--progress") !== value) parts.bar.style.setProperty("--progress", value);
  }
  if (parts.rate.hidden !== !label) parts.rate.hidden = !label;
  text(parts.rate, label);
}

export function createClipLibrary({session, memberRows, localFiles, cachedFiles, mediaProgress, arrivals, send, routeFor, showNotice, resumeUpload, restoreCloud, removeClip, needsPermission, canRestoreDelivery, sending}) {
  const list = byId("clipList");
  const body = byId("queueBody");
  const members = byId("readinessMembers");
  const rows = new Map(), people = new Map();
  let snapshot, expiry, available, filter = "all";
  const canRemove = clip => session.member === snapshot.host || session.member === clip.uploader;
  const arrangement = mountArrangement({send, rows, showNotice, canRemove, self: session.member});
  const thumbnails = createThumbnails();
  const filters = byId("clipFilters");
  const recover = byId("recoverCopies");
  const recoverCurrent = byId("recoverCurrent");
  recoverCurrent.onclick = () => {
    const row = rows.get(snapshot?.activeClip);
    if (row) (row.resume.hidden ? row.restore : row.resume).click();
  };
  const hasCopy = id => localFiles.has(id) || cachedFiles.has(id);
  let recovering = false;
  let copies = [];
  recover.onclick = async () => {
    if (recovering || !available || !copies.length) return;
    const batch = copies;
    if (await confirmRecovery(batch) !== "recover") return;
    recovering = recover.disabled = true;
    let started = 0;
    try {
      for (const {id} of batch) {
        if (!available || !copies.some(clip => clip.id === id)) continue;
        if (await restoreCloud(id)) started++;
      }
      if (available && started) showNotice(`已开始补传 ${started} 段，可在清单查看进度`);
    } finally {
      recovering = false;
      if (available) render(snapshot, true);
    }
  };

  filters.onclick = event => {
    const tab = event.target.closest("[data-filter]");
    if (!tab || !snapshot || tab.dataset.filter === filter) return;
    arrangement.clearSelection();
    filter = tab.dataset.filter;
    render(snapshot, available);
    body.scrollTop = 0;
  };
  let rates = new Map();

  // A layout rebuild detaches every row, defeating native scroll anchoring.
  // Hold the first surviving visible row still, including its partial offset.
  function readingPosition(visible) {
    if (!body.scrollTop) return;
    const bounds = body.getBoundingClientRect();
    for (const row of list.querySelectorAll(".clip-row")) {
      if (visible && !visible.has(row.dataset.clipId)) continue;
      const rect = row.getBoundingClientRect();
      if (rect.top >= bounds.bottom) break;
      if (rect.bottom > bounds.top) return {id: row.dataset.clipId, offset: rect.top - bounds.top};
    }
  }

  function restoreReadingPosition(anchor) {
    if (!anchor || !Number.isFinite(anchor.offset)) return;
    const rect = rows.get(anchor.id)?.row.getBoundingClientRect();
    if (rect?.height) body.scrollTop += rect.top - body.getBoundingClientRect().top - anchor.offset;
  }

  function render(state, connected) {
    const relayout = snapshot?.arrangementVersion !== state.arrangementVersion || snapshot?.groupByDiscovery !== state.groupByDiscovery;
    snapshot = state;
    available = connected;
    if (!state.clips.length) filter = "all";
    const {visible, mine, pending} = filterQueue(state, session.member, filter);
    const anchor = relayout && readingPosition(visible);
    const canSort = connected && canSortQueue(state, filter);
    const first = new Set(state.discoveryGroups?.map(group => group.clipIds[0]));
    const last = new Set(state.discoveryGroups?.map(group => group.clipIds.at(-1)));
    filters.hidden = !state.clips.length;
    text(byId("mineCount"), String(mine));
    text(byId("pendingCount"), String(pending));
    const toggle = byId("queueToggle");
    toggle.classList.toggle("has-pending", !!pending);
    const summary = pending ? " · " + pending + " 段待就绪" : "";
    toggle.setAttribute("aria-label", "复盘清单 " + state.clips.length + " 段" + summary);
    for (const tab of filters.children) {
      if (!tab.dataset.filter) continue;
      const checked = String(filter === tab.dataset.filter);
      if (tab.getAttribute("aria-pressed") !== checked) tab.setAttribute("aria-pressed", checked);
    }
    const empty = byId("filterEmpty");
    empty.hidden = !state.clips.length || !!visible.size;
    if (!empty.hidden) text(empty, filter === "mine" ? "你还没有分享录像" : "所有片段均已就绪");
    const online = state.members.filter(member => member.online);
    const others = online.filter(member => member.id !== session.member);
    copies = recoveryOrder(state.clips.filter(clip => hasCopy(clip.id) && needsCopy(clip, others)), state.activeClip, state.nextClip);
    const missing = state.clips.filter(clip => !hasCopy(clip.id) && needsCopy(clip, online)).length;
    recover.hidden = !copies.length;
    recover.disabled = !connected || recovering;
    text(recover, recovering ? "校验中" : "补传 " + copies.length);
    recover.title = "用本机副本帮队友补齐 " + copies.length + " 段";
    const pendingTab = byId("pendingCount").parentElement;
    text(byId("pendingLabel"), missing && missing === pending ? "待找回" : "待就绪");
    pendingTab.title = missing ? `本机缺少 ${missing} 段，可重选原文件，或请有副本的队友补传` : "查看还未全员就绪的片段";
    const now = performance.now();
    const nextRates = new Map();
    let deadline = Infinity;
    function estimate(key, bytes, size) {
      const sample = measureRate(rates.get(key), bytes, now);
      nextRates.set(key, sample);
      if (sample.at + rateLifetime > now) deadline = Math.min(deadline, sample.at + rateLifetime);
      return transferEstimate(sample, size - bytes, now);
    }

    const ids = new Set(state.clips.map(clip => clip.id));
    for (const [id, parts] of rows) {
      if (ids.has(id)) continue;
      thumbnails.cancel(parts.canvas);
      parts.row.remove();
      rows.delete(id);
      removeClip(id);
    }
    text(byId("clipCount"), String(state.clips.length));
    const next = nextInQueue(state);
    state.clips.forEach((clip, index) => {
      const {id, size} = clip;
      const active = id === state.activeClip;
      const uploader = state.members.find(member => member.id === clip.uploader);
      const owner = clip.uploader === session.member;
      let parts = rows.get(id);
      if (!parts) {
        parts = createRow(clip, send, resumeUpload, restoreCloud, needsPermission, () => render(snapshot, available));
        rows.set(id, parts);
      }
      const {row, select, info, remove, resume, restore, canvas} = parts;
      parts.clip = clip;
      if (row.hidden === visible.has(id)) row.hidden = !row.hidden;
      if (canSort) attribute(select, "aria-keyshortcuts", "Alt+ArrowUp Alt+ArrowDown");
      else select.removeAttribute("aria-keyshortcuts");
      const title = clipTitle(clip);
      text(parts.name, title);
      attribute(parts.check, "aria-label", "选择 " + title);
      attribute(parts.more, "aria-label", "管理片段「" + title + "」");
      text(parts.badge, active ? "当前" : next === clip ? "下一段" : "");
      text(parts.next, state.nextClip === id ? "取消指定" : "设为下一段");
      parts.next.hidden = active;
      parts.up.disabled = !canSort || index === 0 || first.has(id);
      parts.down.disabled = !canSort || index === state.clips.length - 1 || last.has(id);
      parts.more.disabled = parts.check.disabled = !connected;
      thumbnails.add(canvas, localFiles.get(id) || cachedFiles.get(id));
      const uploaderName = uploader?.name || clip.uploaderName || "已离房";
      text(parts.owner, owner ? "我" : uploaderName);
      const count = online.filter(member => clip.progress[member.id] === 1).length;
      const purged = !!clip.cloudPurged;
      const fraction = clip.preferDirect ? recipientProgress(clip, online) : null;
      const up = clip.preferDirect ? (fraction ?? 0) * size : uploadedBytes(clip);
      const complete = purged ? count === online.length : clip.preferDirect ? count === online.length : up === size;
      const transfer = connected && !complete && sending(clip);
      const uploading = connected && !purged && !clip.interrupted && !clip.preferDirect && (id === state.uploadFocus || state.parallelUploads?.includes(id));
      const stage = purged ? "中转缓存已清理" : clip.interrupted ? "传输中断" : clip.preferDirect ? "传输" :
        uploading ? "上传" : "等待上传";
      const waiting = !purged && clip.preferDirect && fraction === null && !clip.interrupted;
      const incoming = !purged && !localFiles.has(id) && !cachedFiles.has(id) && arrivals.get(id);
      const deferred = !localFiles.has(id) && !cachedFiles.has(id) && mediaProgress.get(id)?.deferred;
      const label = deferred ? "缓存空间不足" : incoming && incoming.received === size ? "正在完成缓存" :
        incoming && !clip.interrupted ? "接收 " + percent(incoming.received, size) : "";
      const missingCopy = needsCopy(clip, online);
      const roomStatus = purged || clip.interrupted ? count + "/" + online.length + " 就绪" : "";
      text(info, !connected ? "等待重连" : roomStatus || transfer?.label || label || (waiting ? "等待队友" :
        complete ? count + "/" + online.length + " 就绪" : stage + " " + percent(up, size)));
      attribute(info, "title", missingCopy ? (hasCopy(id) ? "你已就绪，可帮队友补传" : "本机缺少副本，可重选原文件或请队友补传") : info.textContent);
      info.classList.toggle("is-ready", connected && complete && count === online.length && !waiting);
      info.classList.toggle("is-interrupted", !!deferred || (clip.interrupted && !complete) || (purged && count < online.length));
      if (transfer) {
        meter(parts, transfer.sent, size, rateLabel(transfer.bytesPerSec, size - transfer.sent));
      } else {
        meter(parts, purged || deferred || clip.interrupted ? null : incoming ? incoming.received : complete || waiting ? null : up,
          size, uploading ? estimate(id, up, size) : "");
      }
      attribute(select, "title", (active ? "当前片段" : "全员切换") + " · " + uploaderName + " · " + parts.details +
        (canSort ? " · 拖动或按 Alt + ↑ / ↓ 排序" : "") + (parts.rate.hidden ? "" : " · " + parts.rate.textContent));
      row.classList.toggle("is-active", active);
      row.classList.toggle("is-next", next === clip);
      if (select.getAttribute("aria-pressed") !== String(active)) select.setAttribute("aria-pressed", String(active));
      const delivery = missingCopy && !hasCopy(id) && canRestoreDelivery(id);
      const canResume = missingCopy && !hasCopy(id) && !delivery;
      const canRestore = delivery || (hasCopy(id) && needsCopy(clip, others));
      if (!parts.checking) text(resume, needsPermission.has(id) ? "授权" : "重选");
      attribute(resume, "title", needsPermission.has(id) ? "重新授权读取已选文件" : "重选原文件，找回此片段");
      attribute(resume, "aria-label", (needsPermission.has(id) ? "授权读取" : "重选原文件") + "「" + title + "」");
      attribute(restore, "aria-label", "通过服务器补传「" + title + "」");
      if (resume.hidden !== !canResume) resume.hidden = !canResume;
      if (resume.disabled !== (!connected || parts.checking)) resume.disabled = !connected || parts.checking;
      if (active) {
        text(recoverCurrent, delivery ? "补传" : needsPermission.has(id) ? "授权读取原文件" : "重选原文件");
        recoverCurrent.disabled = delivery ? !connected || parts.restoring || recovering : !canResume || resume.disabled;
      }
      if (restore.hidden !== !canRestore) restore.hidden = !canRestore;
      if (restore.disabled !== (!connected || parts.restoring || recovering)) restore.disabled = !connected || parts.restoring || recovering;
      if (select.disabled !== !connected) select.disabled = !connected;
      const allowed = canRemove(clip);
      if (remove.hidden === allowed) remove.hidden = !allowed;
      if (row.draggable !== canSort) row.draggable = canSort;
    });
    arrangement.render(state, connected, filter, visible);

    const active = state.clips.find(clip => clip.id === state.activeClip);
    const readiness = byId("clipReadiness");
    if (readiness.hidden !== !active) readiness.hidden = !active;
    for (const [id, parts] of people) {
      if (active && online.some(m => m.id === id)) continue;
      parts.row.remove();
      people.delete(id);
    }
    if (!active) {
      for (const member of memberRows.values()) text(member.media, "");
    }
    if (active) {
      const {id, size} = active;
      const count = online.filter(member => active.progress[member.id] === 1).length;
      text(byId("readinessSummary"), connected ? count + "/" + online.length + " 媒体就绪" : "等待重连");
      const available = uploadedBytes(active);
      for (const member of online) {
        let parts = people.get(member.id);
        if (!parts) {
          parts = createMember();
          people.set(member.id, parts);
          members.append(parts.row);
        }
        if (parts.row.style.getPropertyValue("--member-color") !== member.color) {
          parts.row.style.setProperty("--member-color", member.color);
        }
        const self = member.id === session.member;
        const name = member.name + (self ? "（我）" : "");
        text(parts.name, name);
        attribute(parts.name, "title", name);
        let {status, ready, bytes, measuring} = memberTransfer(active, member, {
          route: self ? routeFor(active) : active.routes?.[member.id],
          available, connected, downloading: (id === state.downloadFocus || state.parallelDownloads?.includes(id)),
          original: self && localFiles.has(id), cached: self && cachedFiles.has(id),
          deferred: self && mediaProgress.get(id)?.deferred,
        });
        const live = self && connected && arrivals.get(id);
        if (live && !ready && !mediaProgress.get(id)?.deferred) {
          bytes = live.received;
          if (bytes === size) status = "正在完成缓存";
        }
        text(parts.status, status + (bytes == null ? "" : " " + percent(bytes, size)));
        const entry = memberRows.get(member.id);
        if (entry) {
          text(entry.media, parts.status.textContent);
          entry.media.classList.toggle("is-ready", !!ready);
        }
        parts.row.classList.toggle("is-ready", !!ready);
        const estimateText = measuring && self && live?.stable ?
          transferEstimate(live.sample, size - bytes, now) : "";
        meter(parts, bytes, size, estimateText === "等待新分片" ? "" : estimateText);
      }
    }
    rates = nextRates;
    restoreReadingPosition(anchor);
    clearTimeout(expiry);
    if (deadline !== Infinity) expiry = setTimeout(() => render(state, connected), deadline - now + 1);
  }

  return {
    render,
    editResult: arrangement.editResult,
    captureQueueView() {
      return {...arrangement.captureView(), filter, anchor: readingPosition(), scrollTop: body.scrollTop};
    },
    restoreQueueView(view) {
      if (!snapshot || !view) return;
      filter = ["all", "mine", "pending"].includes(view.filter) ? view.filter : "all";
      render(snapshot, available);
      arrangement.restoreView(view);
      if (Number.isFinite(view.scrollTop)) body.scrollTop = view.scrollTop;
      restoreReadingPosition(view.anchor);
    },
    cancelPreview(id) {
      const parts = rows.get(id);
      if (parts) thumbnails.cancel(parts.canvas);
    },
    close() {
      clearTimeout(expiry);
      available = false;
      recoverCurrent.onclick = null;
      recover.onclick = null;
      recover.hidden = true;
      filters.onclick = null;
      filters.hidden = true;
      byId("filterEmpty").hidden = true;
      byId("queueToggle").classList.remove("has-pending");
      byId("queueToggle").removeAttribute("aria-label");
      arrangement.close();
      thumbnails.close();
      list.replaceChildren();
      members.replaceChildren();
      byId("clipReadiness").open = false;
      byId("clipReadiness").hidden = true;
      text(byId("clipCount"), "0");
    },
  };
}
