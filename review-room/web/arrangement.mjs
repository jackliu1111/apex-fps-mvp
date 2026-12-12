import {arrangementSections, editStillApplies, moveClips, moveGroup, moveOne, nextInQueue} from "./arrangement-model.mjs";
import {clipDuration, displayClipName} from "./clip-status.mjs";
import {formatClipTime, suggestGroups} from "./recording-time.mjs";
import {icon} from "./icons.mjs";

const byId = id => document.getElementById(id);
const labelOf = clip => clip.displayName || displayClipName(clip.name);
const pad = n => String(n).padStart(2, "0");

function node(tag, className, text = "") {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = text;
  return element;
}

function text(element, value) {
  if (element.textContent !== value) element.textContent = value;
}

function action(key, label, title, glyph) {
  const button = node("button", "subtle", label);
  button.type = "button";
  button.dataset.action = key;
  if (title) button.title = title;
  if (glyph) {
    icon(button, glyph);
    button.setAttribute("aria-label", label);
  }
  return button;
}

function clipCard(clip) {
  const row = node("article", "arr-row");
  row.dataset.clipId = clip.id;
  row.draggable = true;
  const frame = node("div", "arr-frame");
  const canvas = node("canvas", "clip-preview");
  canvas.hidden = true;
  canvas.setAttribute("aria-hidden", "true");
  const placeholder = node("span", "arr-placeholder");
  icon(placeholder, "film");
  const owner = node("span", "arr-owner");
  const tag = node("span", "arr-tag");
  const check = node("input", "arr-check");
  check.type = "checkbox";
  check.setAttribute("aria-keyshortcuts", "Alt+ArrowUp Alt+ArrowDown");
  frame.append(placeholder, canvas, check, tag, owner, node("span", "clip-duration", clipDuration(clip.duration)));
  const name = node("strong", "arr-name");
  const title = node("div", "arr-name-line");
  const rename = action("rename-clip", "改名", "设置片段展示名称");
  title.append(name, rename);
  const time = node("small", "arr-time", formatClipTime(clip));
  time.hidden = !time.textContent;
  const foot = node("div", "arr-actions");
  const status = node("span", "arr-status");
  const ready = node("span", "arr-ready");
  const transfer = node("span", "arr-transfer");
  const bar = node("span", "arr-progress transfer-bar");
  bar.hidden = true;
  bar.setAttribute("aria-hidden", "true");
  status.append(ready, transfer, bar);
  const next = action("next", "设为下一段", "仅调整接下来要看的片段");
  const jump = action("jump", "全员切换", "全员切到这个片段");
  foot.append(status, next, jump);
  row.append(frame, title, time, foot);
  return {row, canvas, owner, name, tag, check, ready, transfer, bar, next, jump};
}

function groupMenu(controls, section, index, canMerge) {
  const more = action("group-more", "更多", "管理分组「" + section.name + "」");
  const menu = node("div", "arr-group-menu");
  menu.id = "arr-group-menu-" + index;
  menu.popover = "auto";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", more.title);
  more.setAttribute("aria-haspopup", "menu");
  more.setAttribute("aria-expanded", "false");
  more.setAttribute("aria-controls", menu.id);
  more.setAttribute("popovertarget", menu.id);
  menu.append(action("rename", "重命名"));
  if (canMerge) menu.append(action("merge", "合并"));
  menu.append(action("dissolve", "解散", "解散分组并保留片段"));
  const items = [...menu.children];
  for (const item of items) {
    item.setAttribute("role", "menuitem");
    item.tabIndex = -1;
  }
  items[0].autofocus = true;
  menu.onbeforetoggle = event => more.setAttribute("aria-expanded", String(event.newState === "open"));
  more.onkeydown = event => {
    if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
    event.preventDefault();
    if (!menu.matches(":popover-open")) more.click();
    items.at(event.key === "ArrowDown" ? 0 : -1).focus();
  };
  menu.onkeydown = event => {
    // Keep the surrounding arrangement dialog open when leaving the menu.
    if (event.key === "Escape") {
      event.preventDefault();
      menu.hidePopover();
      return more.focus({preventScroll: true});
    }
    if (event.key === "Tab") return menu.hidePopover();
    const current = items.indexOf(event.target);
    const destination = {ArrowDown: (current + 1) % items.length, ArrowUp: current - 1, Home: 0, End: -1}[event.key];
    if (destination === undefined) return;
    event.preventDefault();
    items.at(destination).focus();
  };
  controls.append(more, menu);
}

function sectionView(section, index, groupCount) {
  const group = node("section", "arr-group");
  group.dataset.groupId = section.id;
  const heading = node("div", "arr-group-head");
  heading.tabIndex = -1;
  const name = node("h3", "", section.name);
  name.title = section.name;
  if (section.id) heading.append(node("span", "arr-index", pad(index + 1)));
  heading.append(name, node("span", "arr-count", section.clips.length + " 段"));
  if (section.id) {
    const controls = node("div", "arr-group-buttons");
    const up = action("group-up", "↑", "上移分组");
    const down = action("group-down", "↓", "下移分组");
    up.setAttribute("aria-label", "上移分组");
    down.setAttribute("aria-label", "下移分组");
    up.disabled = !index;
    down.disabled = index === groupCount - 1;
    if (groupCount > 1) controls.append(up, down);
    groupMenu(controls, section, index, groupCount > 1);
    heading.append(controls);
  }
  const grid = node("div", "arr-grid");
  group.append(heading, grid);
  if (!section.clips.length) {
    const empty = node("div", "arr-empty");
    empty.textContent = section.id ? "把同一次交火的视角拖到这里" : "拖入新视频，或把片段移到这里";
    group.append(empty);
  }
  const link = action("goto", "");
  link.dataset.groupId = section.id;
  link.draggable = !!section.id;
  link.title = section.name;
  link.append(node("span", "arr-index", section.id ? pad(index + 1) : "–"),
    node("span", "arr-link-name", section.name), node("span", "arr-count", String(section.clips.length)));
  return {group, grid, link};
}

function groupOptions(select, groups) {
  const previous = select.value;
  select.replaceChildren(...groups.map(g => new Option(g.name, g.id)));
  if (groups.some(g => g.id === previous)) select.value = previous;
}

export function mountArrangement({session, send, rows}) {
  const dialog = byId("arrangeDialog"), editor = byId("arrangeEdit");
  const trigger = byId("arrangeButton"), groups = byId("arrangeGroups"), nav = byId("arrangeNav");
  const name = byId("arrangeName"), target = byId("arrangeTarget"), mergeTarget = byId("arrangeMergeTarget");
  const suggestions = byId("arrangeSuggestions"), candidates = byId("arrangeCandidates");
  const add = byId("arrangeAdd"), create = byId("arrangeCreate"), start = byId("arrangeStart");
  const selected = new Set(), cards = new Map(), sections = new Map();
  const controller = new AbortController();
  const listen = (element, type, fn) => element.addEventListener(type, fn, {signal: controller.signal});
  let state, connected, layoutVersion, suggestionVersion, suggestionsList = [];
  let edit, drag, dropZone, startClip, flashTimer, nextEditId = 0;

  function feedback(message) {
    const notice = byId("arrangeNotice");
    text(notice, message);
    notice.hidden = false;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { if (notice.textContent === message) notice.hidden = true; }, 3400);
  }

  function submit(change, arrangementVersion = state.arrangementVersion) {
    if (!connected || !change) return;
    send({type: "edit_arrangement", arrangementVersion, ...change});
  }

  // Mirror the existing picker and its file checks rather than maintaining a
  // second set of selected File objects or a second upload pipeline.
  function renderImport() {
    if (!dialog.open) return;
    const message = byId("clipMessages"), copy = byId("arrangeImport");
    text(copy, message.textContent);
    copy.hidden = message.hidden || !message.textContent;
    add.disabled = byId("addClips").disabled;
  }
  const observer = new MutationObserver(renderImport);
  observer.observe(byId("clipMessages"), {attributes: true, childList: true});
  observer.observe(byId("addClips"), {attributes: true, attributeFilter: ["disabled"]});

  // The sidebar already decodes a single frame from each local file. Only
  // copy that small canvas while this view is open; no extra decoder or fetch.
  function preview(id) {
    const source = rows.get(id)?.canvas, canvas = cards.get(id)?.canvas;
    if (!dialog.open || !canvas?.hidden || !source || source.hidden) return;
    canvas.width = source.width;
    canvas.height = source.height;
    canvas.getContext("2d").drawImage(source, 0, 0);
    canvas.hidden = false;
  }

  function selection() {
    return state.clips.filter(c => selected.has(c.id)).map(c => c.id);
  }

  function updateStartVisibility() {
    start.hidden = !!selected.size || !state.clips.length || state.playback.state === "playing";
  }

  function updateSelection() {
    for (const [id, card] of cards) {
      const checked = selected.has(id);
      card.check.checked = checked;
      card.row.classList.toggle("is-selected", checked);
    }
    text(byId("arrangeClear").querySelector("span"), "已选 " + selected.size + " 段");
    byId("arrangeBatch").hidden = !selected.size;
    byId("arrangeHelp").hidden = !!selected.size;
    updateStartVisibility();
    create.title = selected.size ? "将已选片段添加到新分组" : "新建空分组";
    byId("arrangeMove").disabled = !connected || !moveClips(state, selection(), target.value);
  }

  function clearSelection() {
    selected.clear();
    updateSelection();
  }

  function pending(editId = 0) {
    edit.id = editId;
    byId("arrangeConfirm").disabled = !!editId;
    name.readOnly = !!editId;
    mergeTarget.disabled = !!editId || mergeTarget.hidden;
  }

  function editResult({editId, error}) {
    if (!editor.open || !editId || edit?.id !== editId) return;
    pending();
    if (error) {
      text(byId("arrangeEditNotice"), error);
      if (!name.hidden) name.focus();
      return;
    }
    if (edit.change.op === "create") clearSelection();
    editor.close();
  }

  function openEdit(change, title, hint, value) {
    if (!connected) return;
    edit = {change, original: state};
    text(byId("arrangeEditTitle"), title);
    text(byId("arrangeEditHint"), hint);
    text(byId("arrangeEditNotice"), "");
    text(byId("arrangeConfirm"), change.op === "dissolve" ? "解散分组" : "确定");
    name.disabled = name.hidden = value === undefined;
    name.value = value ?? "";
    name.required = !name.hidden && change.op !== "rename_clip";
    name.placeholder = change.op === "rename_clip" ? "留空恢复文件名" : "例如 第三局 · 决赛圈";
    mergeTarget.hidden = change.op !== "merge";
    pending();
    if (!mergeTarget.hidden) groupOptions(mergeTarget, state.groups.filter(g => g.id !== change.groupId));
    editor.showModal();
    if (!name.hidden) {
      name.focus();
      name.select();
    } else (mergeTarget.hidden ? byId("arrangeCancel") : mergeTarget).focus();
  }

  listen(byId("arrangeCancel"), "click", () => editor.close());
  listen(editor, "close", () => { if (!editor.open) edit = null; });
  listen(byId("arrangeForm"), "submit", event => {
    event.preventDefault();
    const notice = byId("arrangeEditNotice");
    if (!edit || edit.id) return;
    if (!connected) return text(notice, "正在重连，请稍候再试。");
    if (!editStillApplies(edit.original, state, edit.change)) {
      const hint = name.hidden ? "请取消并核对最新内容。" : "请先复制输入的名称，取消后再核对。";
      return text(notice, "复盘清单已更新，" + hint);
    }
    const {change} = edit;
    if (!name.hidden) {
      change.name = name.value.trim();
      if (!change.name && name.required) return text(notice, "请填写分组名称。");
    }
    if (!mergeTarget.hidden) change.targetGroupId = mergeTarget.value;
    // Another member can win a race after the local revision check. Keep
    // the draft until the server acknowledges this editor's own request.
    text(notice, "");
    pending(++nextEditId);
    submit({...change, editId: edit.id});
  });

  listen(create, "click", () => openEdit({op: "create", clipIds: selection()}, "新建分组",
    selected.size ? "将已选的 " + selected.size + " 个片段按清单顺序移入新分组。" : "建好分组后，可将同一事件的片段拖入。", ""));
  listen(add, "click", () => byId("addClips").click());
  listen(byId("arrangeCompact"), "click", event => {
    event.currentTarget.setAttribute("aria-pressed", String(dialog.classList.toggle("is-compact")));
  });
  listen(byId("arrangeClear"), "click", clearSelection);
  listen(target, "change", updateSelection);
  listen(byId("arrangeMove"), "click", () => {
    submit(moveClips(state, selection(), target.value));
    clearSelection();
  });
  listen(byId("arrangeReturn"), "click", () => dialog.close());
  listen(start, "click", () => {
    if (!startClip || !connected || start.disabled) return;
    if (state.activeClip !== startClip.id) send({type: "select_clip", clipId: startClip.id});
    send({type: "play", clipId: startClip.id});
    dialog.close();
  });

  function groupAction(key, groupId) {
    const group = state.groups.find(g => g.id === groupId);
    if (!group) return;
    switch (key) {
      case "group-up": return submit(moveGroup(state, groupId, -1));
      case "group-down": return submit(moveGroup(state, groupId, 1));
      case "rename": return openEdit({op: "rename", groupId}, "重命名分组", "所有成员都会看到新名称。", group.name);
      case "merge": return openEdit({op: "merge", groupId}, "合并分组", "将「" + group.name + "」的片段依次移到以下分组末尾。");
      case "dissolve": return openEdit({op: "dissolve", groupId}, "解散「" + group.name + "」？", "所有片段都会移至未分组，已接收的视频仍然保留。");
    }
  }

  listen(groups, "click", event => {
    if (!connected) return;
    const button = event.target.closest("button");
    const id = event.target.closest(".arr-row")?.dataset.clipId;
    if (!id) {
      button?.closest(".arr-group-menu")?.hidePopover();
      if (button) groupAction(button.dataset.action, button.closest(".arr-group").dataset.groupId);
      return;
    }
    const clip = state.clips.find(c => c.id === id);
    if (!clip) return;
    if (!button) {
      if (selected.has(id)) selected.delete(id);
      else selected.add(id);
      updateSelection();
    } else if (button.dataset.action === "rename-clip") {
      openEdit({op: "rename_clip", clipId: id}, "修改展示名称", "原文件名不变。清空名称即可恢复。", clip.displayName || "");
    } else if (button.dataset.action === "next") {
      submit({op: "next", clipId: state.nextClip === id ? "" : id});
    } else if (button.dataset.action === "jump") {
      if (state.activeClip !== id) send({type: "select_clip", clipId: id});
      dialog.close();
    }
  });

  listen(nav, "click", event => {
    const link = event.target.closest("button");
    if (link) sections.get(link.dataset.groupId)?.group.scrollIntoView({block: "start"});
  });
  listen(dialog, "keydown", event => {
    if (!connected || !event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
    const row = event.target.closest(".arr-row");
    const link = event.target.closest("[data-action=goto]");
    if (!row && !link) return;
    event.preventDefault();
    const direction = event.key === "ArrowUp" ? -1 : 1;
    submit(row ? moveOne(state, row.dataset.clipId, direction) : moveGroup(state, link.dataset.groupId, direction));
  });

  function endDrag() {
    drag = null;
    if (dropZone) dropZone.removeAttribute("data-drop");
    dropZone = null;
  }
  listen(dialog, "dragstart", event => {
    const row = event.target.closest(".arr-row");
    const groupId = event.target.closest("[data-action=goto]")?.dataset.groupId;
    if (!connected || (!row && !groupId)) return event.preventDefault();
    const id = row?.dataset.clipId;
    drag = {version: state.arrangementVersion, groupId, ids: id && selected.has(id) ? selection() : [id]};
    event.dataTransfer.setData("text/plain", id || groupId);
    event.dataTransfer.effectAllowed = "move";
  });
  listen(dialog, "dragend", endDrag);
  listen(dialog, "dragover", event => {
    if (!drag) return;
    const zone = event.target.closest(drag.groupId ? "[data-action=goto]" : ".arr-row, .arr-group, [data-action=goto]");
    if (zone !== dropZone && dropZone) dropZone.removeAttribute("data-drop");
    dropZone = zone;
    if (!zone || (drag.groupId && !zone.dataset.groupId)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (zone.dataset.clipId) {
      const rect = zone.getBoundingClientRect();
      zone.dataset.drop = event.clientX < rect.left + rect.width / 2 ? "before" : "after";
    } else zone.dataset.drop = "inside";
  });
  listen(dialog, "drop", event => {
    if (!drag || !dropZone) return;
    event.preventDefault();
    const groupId = dropZone.closest("[data-group-id]").dataset.groupId;
    if (drag.version !== state.arrangementVersion) feedback("复盘清单已更新，请重新拖动。");
    else if (drag.groupId) submit(moveGroup(state, drag.groupId, groupId), drag.version);
    else {
      let anchor = dropZone.dataset.clipId;
      if (anchor && dropZone.dataset.drop === "after") {
        const clips = sections.get(groupId).clips;
        const index = clips.findIndex(c => c.id === anchor);
        anchor = clips.slice(index + 1).find(c => !drag.ids.includes(c.id))?.id;
      }
      submit(moveClips(state, drag.ids, groupId, anchor), drag.version);
      clearSelection();
    }
    endDrag();
  });

  function showSuggestions() {
    suggestions.hidden = !suggestionsList.length;
    text(suggestions.querySelector("summary"), "按时间发现 " + suggestionsList.length + " 个分组建议");
    const clips = new Map(state.clips.map(clip => [clip.id, clip]));
    const team = new Map(state.members.map(member => [member.id, member.name]));
    candidates.replaceChildren(...suggestionsList.map(({name, reason, clipIds}, index) => {
      const candidate = node("div", "arr-candidate");
      candidate.tabIndex = -1;
      candidate.dataset.index = String(index);
      candidate.dataset.clipId = clipIds[0];
      const description = node("div", "arr-reason");
      description.append(node("strong", "", name), node("span", "", reason));
      for (const id of clipIds) {
        const clip = clips.get(id);
        const label = (team.get(clip.uploader) || "已离房") + " · " + labelOf(clip);
        const detail = node("span", "", label);
        detail.title = label + " " + formatClipTime(clip);
        description.append(detail);
      }
      candidate.append(description, action("reject", "分开保留"), action("accept", "确认分组"));
      return candidate;
    }));
  }
  listen(candidates, "click", event => {
    const button = event.target.closest("button");
    if (!connected || !button) return;
    const {name, clipIds} = suggestionsList[Number(button.parentElement.dataset.index)];
    submit(button.dataset.action === "accept" ? {op: "create", name, clipIds} : {op: "reject", clipIds});
  });

  function layout() {
    if (drag) {
      endDrag();
      feedback("复盘清单已更新，请重新拖动。");
    }
    const focused = document.activeElement;
    const reviewing = focused?.closest(".arr-candidate");
    const previous = focused?.closest(".arr-row");
    const fromNav = focused?.closest("[data-action=goto]");
    const fromHeader = focused?.closest(".arr-group-head")?.closest(".arr-group");
    const ids = new Set(state.clips.map(clip => clip.id));
    for (const id of cards.keys()) if (!ids.has(id)) cards.delete(id);
    for (const id of selected) if (!ids.has(id)) selected.delete(id);
    const order = arrangementSections(state);
    sections.clear();
    for (const [index, section] of order.entries()) {
      const elements = sectionView(section, index, order.length - 1);
      sections.set(section.id, {...elements, clips: section.clips});
      for (const clip of section.clips) {
        if (!cards.has(clip.id)) cards.set(clip.id, clipCard(clip));
        const card = cards.get(clip.id);
        const title = labelOf(clip);
        text(card.name, title);
        card.name.title = clip.displayName ? title + "\n" + clip.name : clip.name;
        card.check.setAttribute("aria-label", "选择 " + title);
        elements.grid.append(card.row);
        preview(clip.id);
      }
    }
    groupOptions(target, order);
    nav.replaceChildren(...Array.from(sections.values(), section => section.link));
    groups.replaceChildren(...Array.from(sections.values(), section => section.group));
    if (!state.clips.length && !state.groups?.length) {
      const empty = node("div", "arr-welcome");
      const film = node("span", "arr-welcome-icon");
      icon(film, "film");
      empty.append(film, node("h3", "", "把大家的视角放在一起"),
        node("p", "", "拖入录像，或点击「上传录像」批量添加。传输时就能分组和排序。"));
      groups.replaceChildren(empty);
    }
    if (previous && focused.isConnected) focused.focus({preventScroll: true});
    if (fromNav) sections.get(fromNav.dataset.groupId)?.link.focus({preventScroll: true});
    if (fromHeader) {
      const section = sections.get(fromHeader.dataset.groupId);
      const action = focused.closest(".arr-group-menu") ? "group-more" : focused.dataset.action;
      section?.group.querySelector('[data-action="' + action + '"]')?.focus({preventScroll: true});
    }
    showSuggestions();
    if (reviewing) {
      // Keep the next choice on screen without moving focus to another
      // confirm button. Once finished, show the affected group.
      const successor = candidates.children[reviewing.dataset.index] || candidates.lastElementChild;
      const moved = state.clips.find(c => c.id === reviewing.dataset.clipId);
      const destination = successor || sections.get(moved?.groupId || "")?.group.firstElementChild;
      destination?.focus({preventScroll: true});
      destination?.scrollIntoView({block: "nearest"});
    }
    updateSelection();
    layoutVersion = state.arrangementVersion;
  }

  function render(snapshot, online) {
    state = snapshot;
    connected = online;
    if (!online && edit?.id) {
      editResult({editId: edit.id, error: "连接中断，请重连后核对最新编排。"});
    }
    if (suggestionVersion !== state.arrangementVersion) {
      suggestionVersion = state.arrangementVersion;
      suggestionsList = suggestGroups(state);
      trigger.classList.toggle("has-suggestions", !!suggestionsList.length);
      trigger.title = suggestionsList.length ? "查看分组建议" : "为全员编排复盘清单";
    }
    if (!dialog.open) return;
    if (layoutVersion !== state.arrangementVersion) layout();
    const members = state.members.filter(m => m.online);
    const next = nextInQueue(state);
    let total = 0, readyCount = 0;
    for (const clip of state.clips) {
      const card = cards.get(clip.id);
      const count = members.filter(m => clip.progress[m.id] === 1).length;
      const ready = connected && members.length > 0 && count === members.length;
      const active = clip.id === state.activeClip;
      const owner = state.members.find(m => m.id === clip.uploader);
      const marked = state.nextClip === clip.id;
      total += clip.duration;
      if (ready) readyCount++;
      text(card.owner, owner?.name || "已离房");
      card.owner.title = card.owner.textContent;
      card.owner.classList.toggle("is-me", owner?.id === session.member);
      card.owner.style.setProperty("--member-color", owner?.color || "#cbc8d8");
      text(card.tag, active ? "当前" : next === clip ? "下一段" : "");
      card.row.classList.toggle("is-current", active);
      card.row.classList.toggle("is-ready", ready);
      if (card.row.draggable !== connected) card.row.draggable = connected;
      if (card.check.disabled === connected) card.check.disabled = !connected;
      const source = connected && !ready ? rows.get(clip.id) : null;
      const readiness = count + "/" + members.length + " 就绪";
      const transfer = source?.info.textContent || "";
      text(card.ready, connected ? readiness : "正在重连");
      text(card.transfer, transfer === readiness ? "" : transfer);
      const progress = source && !source.bar.hidden && source.bar.style.getPropertyValue("--progress");
      if (card.bar.hidden !== !progress) card.bar.hidden = !progress;
      if (progress && card.bar.style.getPropertyValue("--progress") !== progress) {
        card.bar.style.setProperty("--progress", progress);
      }
      card.ready.title = members.map(m => m.name + " · " + (clip.progress[m.id] === 1 ? "媒体就绪" : "尚未就绪")).join("\n");
      if (card.next.hidden !== active) card.next.hidden = active;
      if (card.next.disabled === connected) card.next.disabled = !connected;
      text(card.next, marked ? "取消指定" : next === clip ? "固定下段" : "设为下一段");
      card.next.title = marked ? "恢复按清单顺序切换" : "即使清单顺序变化，也将此片段设为下一段";
      text(card.jump, active ? "返回当前" : "全员切换");
      card.jump.title = active ? "返回本机播放器" : "全员切到这个片段";
      if (card.jump.disabled === connected) card.jump.disabled = !connected;
    }
    const active = state.clips.find(c => c.id === state.activeClip);
    for (const [id, section] of sections) {
      section.link.classList.toggle("is-current", !!active && (active.groupId || "") === id);
    }
    text(byId("arrangeStats"), !connected ? "正在重连，暂时无法编辑" : !state.clips.length ? "所有成员都能添加和整理片段" :
      state.clips.length + " 个片段 · " + clipDuration(total) + " · " + readyCount + " 个片段全员就绪");
    create.disabled = !connected;
    startClip = state.clips[0];
    updateStartVisibility();
    if (startClip) {
      const current = state.activeClip === startClip.id;
      start.disabled = !connected || members.some(m => startClip.progress[m.id] !== 1);
      text(start.querySelector("span"), current ? "全员播放" : "全员从首段播放");
      start.title = (start.disabled ? "等待全员媒体就绪 · " : "") + labelOf(startClip);
    }
    if (dialog.classList.contains("is-offline") !== !connected) {
      dialog.classList.toggle("is-offline", !connected);
      updateSelection();
    }
  }

  listen(trigger, "click", () => {
    dialog.showModal();
    render(state, connected);
    renderImport();
  });

  function clearView() {
    endDrag();
    clearTimeout(flashTimer);
    selected.clear();
    cards.clear();
    sections.clear();
    nav.replaceChildren();
    groups.replaceChildren();
    candidates.replaceChildren();
    target.replaceChildren();
    byId("arrangeNotice").hidden = true;
    layoutVersion = undefined;
  }
  listen(dialog, "close", () => {
    if (!dialog.open) clearView();
  });
  return {
    render, preview, editResult,
    close() {
      controller.abort();
      observer.disconnect();
      if (editor.open) editor.close();
      if (dialog.open) dialog.close();
      clearView();
      name.value = "";
      mergeTarget.replaceChildren();
      byId("arrangeImport").textContent = "";
      byId("arrangeNotice").textContent = "";
      byId("arrangeEditTitle").textContent = "";
      byId("arrangeEditHint").textContent = "";
      start.title = "";
      trigger.classList.remove("has-suggestions");
    },
  };
}
