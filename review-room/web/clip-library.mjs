import {percent, clipDuration, displayClipName, formatBytes, measureRate, memberTransfer, rateLifetime, recipientProgress, transferEstimate, uploadedBytes} from "./clip-status.mjs";
import {createThumbnails} from "./clip-thumbnails.mjs";
import {mountArrangement} from "./arrangement.mjs";
import {filterQueue, moveOne, nextInQueue} from "./arrangement-model.mjs";
import {icon} from "./icons.mjs";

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

function createRow(clip, send, resumeUpload, reorder) {
  const {id} = clip;
  const row = node("li", "clip-row");
  row.dataset.clipId = id;
  const heading = node("span", "queue-heading");
  const select = node("button", "clip-select");
  select.type = "button";
  const details = clip.name + " · " + formatBytes(clip.size);
  select.setAttribute("aria-keyshortcuts", "Alt+ArrowUp Alt+ArrowDown");
  select.onclick = () => send({type: "select_clip", clipId: id});
  select.onkeydown = event => {
    if (!event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    reorder(id, event.key === "ArrowUp" ? -1 : 1);
  };

  const thumb = node("span", "clip-thumb");
  const canvas = node("canvas", "clip-preview");
  canvas.setAttribute("aria-hidden", "true");
  canvas.width = 320;
  canvas.height = 180;
  canvas.hidden = true;
  thumb.append(canvas, node("span", "clip-duration", clipDuration(clip.duration)));
  const content = node("span", "clip-description");
  const name = node("strong", "clip-name", displayClipName(clip.name));
  const meta = node("span", "clip-meta");
  const owner = node("span", "clip-owner");
  const info = node("span", "clip-info");
  meta.append(owner, info);
  content.append(name, meta);
  select.append(thumb, content);

  const remove = node("button", "clip-remove");
  remove.type = "button";
  remove.title = "从复盘清单删除";
  remove.setAttribute("aria-label", "删除");
  icon(remove, "trash");
  remove.onclick = () => send({type: "delete_clip", clipId: id});
  const resume = node("button", "clip-resume", "重选原文件");
  resume.type = "button";
  const picker = node("input", "resume-picker");
  picker.type = "file";
  picker.accept = ".mp4,.webm,.mkv";
  picker.hidden = true;
  resume.onclick = () => picker.click();
  const rate = node("span", "clip-rate");
  const bar = node("span", "transfer-bar");
  const parts = {row, heading, name, select, details, canvas, owner, info, remove, resume, bar, rate, checking: false};
  picker.onchange = async () => {
    const [file] = picker.files;
    picker.value = "";
    if (!file || resume.disabled || !row.isConnected) return;
    parts.checking = resume.disabled = true;
    text(resume, "校验中…");
    try {
      await resumeUpload(id, file);
    } finally {
      parts.checking = false;
      resume.disabled = select.disabled;
      text(resume, "重选原文件");
    }
  };
  row.append(heading, select, remove, rate, bar, resume, picker);
  return parts;
}

function createMember(member, self) {
  const row = node("li", "ready-member");
  row.style.setProperty("--member-color", member.color);
  const name = node("span", "ready-name", member.name + (member.id === self ? "（我）" : ""));
  name.title = name.textContent;
  const status = node("span", "ready-status");
  const bar = node("span", "transfer-bar");
  const rate = node("span", "clip-rate");
  row.append(name, status, rate, bar);
  return {row, status, bar, rate};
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

export function createClipLibrary({session, memberRows, localFiles, cachedFiles, mediaProgress, arrivals, send, routeFor, resumeUpload, removeClip}) {
  const list = byId("clipList");
  const members = byId("readinessMembers");
  const rows = new Map(), people = new Map();
  const arrangement = mountArrangement({session, send, rows});
  const thumbnails = createThumbnails(canvas => arrangement.preview(canvas.closest(".clip-row").dataset.clipId));
  const filters = byId("clipFilters");
  let snapshot, dragged, expiry, available, filter = "all";

  filters.onclick = event => {
    const tab = event.target.closest("[data-filter]");
    if (!tab || !snapshot || tab.dataset.filter === filter) return;
    filter = tab.dataset.filter;
    render(snapshot, available);
    list.scrollTop = 0;
  };
  let rates = new Map();

  function reorder(id, move, arrangementVersion = snapshot.arrangementVersion) {
    // A filtered view can hide the destination group or the next clip.
    if (filter !== "all" || !available) return;
    const change = moveOne(snapshot, id, move);
    if (change) send({type: "edit_arrangement", arrangementVersion, ...change});
  }

  list.ondragstart = event => {
    const id = event.target.closest(".clip-row")?.dataset.clipId;
    if (!id) return;
    dragged = {id, version: snapshot.arrangementVersion};
    event.dataTransfer.setData("text/plain", id);
    event.dataTransfer.effectAllowed = "move";
  };
  list.ondragover = event => {
    if (!dragged) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
  };
  list.ondragend = () => { dragged = null; };
  list.ondrop = event => {
    if (!dragged) return;
    event.preventDefault();
    reorder(dragged.id, event.target.closest(".clip-row")?.dataset.clipId, dragged.version);
    dragged = null;
  };

  function render(state, connected) {
    snapshot = state;
    available = connected;
    if (!state.clips.length) filter = "all";
    const {visible, headings, mine, pending} = filterQueue(state, session.member, filter);
    const canSort = connected && filter === "all";
    filters.hidden = !state.clips.length;
    text(byId("mineCount"), String(mine));
    text(byId("pendingCount"), String(pending));
    const toggle = byId("queueToggle");
    toggle.classList.toggle("has-pending", !!pending);
    const summary = pending ? " · " + pending + " 段待就绪" : "";
    toggle.setAttribute("aria-label", "复盘清单 " + state.clips.length + " 段" + summary);
    for (const tab of filters.children) {
      const checked = String(filter === tab.dataset.filter);
      if (tab.getAttribute("aria-pressed") !== checked) tab.setAttribute("aria-pressed", checked);
    }
    const empty = byId("filterEmpty");
    empty.hidden = !state.clips.length || !!visible.size;
    if (!empty.hidden) text(empty, filter === "mine" ? "你还没有分享录像" : "所有片段均已就绪");
    const online = state.members.filter(member => member.online);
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
    const focused = document.activeElement;
    const next = nextInQueue(state);
    const groupNames = new Map(state.groups?.map(g => [g.id, g.name]));
    state.clips.forEach((clip, index) => {
      const {id, size} = clip;
      const active = id === state.activeClip;
      const uploader = state.members.find(member => member.id === clip.uploader);
      const owner = clip.uploader === session.member;
      let parts = rows.get(id);
      if (!parts) {
        parts = createRow(clip, send, resumeUpload, reorder);
        rows.set(id, parts);
      }
      const {row, select, info, remove, resume, canvas} = parts;
      row.hidden = !visible.has(id);
      parts.heading.hidden = !headings.has(id) || !groupNames.size;
      select.title = (active ? "当前片段" : "全员切换") + " · " + parts.details +
        (canSort ? " · 拖动或按 Alt + ↑ / ↓ 排序" : "");
      if (canSort) select.setAttribute("aria-keyshortcuts", "Alt+ArrowUp Alt+ArrowDown");
      else select.removeAttribute("aria-keyshortcuts");
      if (!parts.heading.hidden) text(parts.heading, groupNames.get(clip.groupId) || "未分组");
      text(parts.name, clip.displayName || displayClipName(clip.name));
      thumbnails.add(canvas, localFiles.get(id) || cachedFiles.get(id));
      text(parts.owner, owner ? "我" : uploader?.name || "已离房");
      const count = online.filter(member => clip.progress[member.id] === 1).length;
      const fraction = clip.preferDirect ? recipientProgress(clip, online) : null;
      const up = clip.preferDirect ? (fraction ?? 0) * size : uploadedBytes(clip);
      const complete = clip.preferDirect ? count === online.length : up === size;
      const uploading = connected && !clip.interrupted && !clip.preferDirect && id === state.uploadFocus;
      const stage = clip.interrupted ? "传输中断" : clip.preferDirect ? "传输" :
        uploading ? "上传" : "等待上传";
      const waiting = clip.preferDirect && fraction === null && !clip.interrupted;
      const incoming = !owner && !cachedFiles.has(id) && arrivals.get(id);
      const label = incoming && incoming.received === size ? "正在完成缓存" :
        incoming && !clip.interrupted ? "接收 " + percent(incoming.received, size) : "";
      text(info, !connected ? "等待重连" : label || (waiting ? "等待队友" :
        complete ? count + "/" + online.length + " 就绪" : stage + " " + percent(up, size)));
      info.classList.toggle("is-ready", connected && complete && count === online.length && !waiting);
      info.classList.toggle("is-interrupted", clip.interrupted && !complete);
      meter(parts, incoming ? incoming.received : complete || waiting ? null : up, size, uploading ? estimate(id, up, size) : "");
      row.classList.toggle("is-active", active);
      row.classList.toggle("is-next", next === clip);
      if (select.getAttribute("aria-pressed") !== String(active)) select.setAttribute("aria-pressed", String(active));
      const canResume = clip.interrupted && owner && !localFiles.has(id);
      const canRemove = session.member === state.host || owner;
      if (resume.hidden !== !canResume) resume.hidden = !canResume;
      if (resume.disabled !== (!connected || parts.checking)) resume.disabled = !connected || parts.checking;
      if (select.disabled !== !connected) select.disabled = remove.disabled = !connected;
      if (remove.hidden !== !canRemove) remove.hidden = !canRemove;
      if (row.draggable !== canSort) row.draggable = canSort;
      const previous = list.children[index];
      if (previous !== row) list.insertBefore(row, previous || null);
    });
    if (focused && list.contains(focused) && document.activeElement !== focused) focused.focus({preventScroll: true});
    arrangement.render(state, connected);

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
          parts = createMember(member, session.member);
          people.set(member.id, parts);
          members.append(parts.row);
        }
        const self = member.id === session.member;
        let {status, ready, bytes, measuring} = memberTransfer(active, member, {
          route: self ? routeFor(active) : active.routes?.[member.id],
          available, connected, downloading: id === state.downloadFocus,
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
    clearTimeout(expiry);
    if (deadline !== Infinity) expiry = setTimeout(() => render(state, connected), deadline - now + 1);
  }

  return {
    render,
    editResult: arrangement.editResult,
    cancelPreview(id) {
      const parts = rows.get(id);
      if (parts) thumbnails.cancel(parts.canvas);
    },
    close() {
      clearTimeout(expiry);
      filters.onclick = null;
      filters.hidden = true;
      byId("filterEmpty").hidden = true;
      byId("queueToggle").classList.remove("has-pending");
      byId("queueToggle").removeAttribute("aria-label");
      arrangement.close();
      thumbnails.close();
      list.ondragstart = list.ondragover = list.ondragend = list.ondrop = null;
      list.replaceChildren();
      members.replaceChildren();
      byId("clipReadiness").hidden = true;
      text(byId("clipCount"), "0");
    },
  };
}
