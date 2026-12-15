import {arrangementSections, editStillApplies, moveClips, moveGroup, moveOne} from "./arrangement-model.mjs";
import {clipDuration, displayClipName} from "./clip-status.mjs";
import {formatClipTime, suggestGroups} from "./recording-time.mjs";
import {icon} from "./icons.mjs";

const byId = id => document.getElementById(id);
const labelOf = clip => clip.displayName || displayClipName(clip.name);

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

function actionMenu(id, title, items) {
  const more = action("more", title, title, "more");
  const menu = node("div", "queue-menu");
  menu.id = id;
  menu.popover = "auto";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", title);
  more.setAttribute("aria-haspopup", "menu");
  more.setAttribute("aria-expanded", "false");
  more.setAttribute("aria-controls", menu.id);
  more.setAttribute("popovertarget", menu.id);
  for (const item of items) {
    item.setAttribute("role", "menuitem");
    item.tabIndex = -1;
    menu.append(item);
  }
  const enabled = () => items.filter(item => !item.hidden && !item.disabled);
  menu.onbeforetoggle = event => {
    more.setAttribute("aria-expanded", String(event.newState === "open"));
    if (event.newState === "open") {
      for (const item of items) item.autofocus = false;
      enabled()[0].autofocus = true;
    }
  };
  more.onkeydown = event => {
    if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
    event.preventDefault();
    if (!menu.matches(":popover-open")) more.click();
    enabled().at(event.key === "ArrowDown" ? 0 : -1).focus();
  };
  menu.onkeydown = event => {
    if (event.key === "Escape") {
      event.preventDefault();
      menu.hidePopover();
      return more.focus({preventScroll: true});
    }
    if (event.key === "Tab") return menu.hidePopover();
    const choices = enabled();
    const current = choices.indexOf(event.target);
    const destination = {ArrowDown: (current + 1) % choices.length, ArrowUp: current - 1, Home: 0, End: -1}[event.key];
    if (destination === undefined) return;
    event.preventDefault();
    choices.at(destination).focus();
  };
  return {more, menu};
}

export function clipActions(clip) {
  const check = node("input", "arr-check");
  check.type = "checkbox";
  const next = action("next", "设为下一段");
  const up = action("clip-up", "上移片段"), down = action("clip-down", "下移片段");
  const remove = action("delete", "删除", "从复盘清单删除");
  const items = [next, action("rename-clip", "修改名称"), up, down, remove];
  return {check, next, up, down, remove, ...actionMenu("clip-menu-" + clip.id, "片段操作", items)};
}

function sectionView(section, index, groupCount) {
  const group = node("section", "arr-group");
  group.dataset.groupId = section.id;
  const heading = node("div", "arr-group-head");
  const name = node("h3", "");
  const toggle = action("collapse", "", section.name);
  const chevron = node("span", "chevron");
  icon(chevron, "chevron");
  const count = node("span", "arr-count"), summary = node("span", "group-summary");
  toggle.append(chevron, node("span", "group-name", section.name), count, summary);
  name.append(toggle);
  heading.append(name);
  const up = action("group-up", "上移分组"), down = action("group-down", "下移分组");
  let more;
  if (section.id) {
    const grip = node("span", "grip");
    grip.title = "拖动分组排序，也可按 Alt + ↑ / ↓";
    icon(grip, "grip");
    heading.prepend(grip);
    const items = [action("rename", "重命名")];
    if (groupCount > 1) items.push(up, down, action("merge", "合并到其他组"));
    items.push(action("dissolve", "解散分组", "保留组内的所有片段"));
    const controls = actionMenu("group-menu-" + section.id, "管理分组「" + section.name + "」", items);
    more = controls.more;
    heading.append(more, controls.menu);
  }
  const body = node("div", "group-body");
  body.id = "group-body-" + index;
  toggle.setAttribute("aria-controls", body.id);
  const list = node("ol", "group-clips");
  body.append(list);
  if (!section.clips.length) {
    body.append(node("div", "arr-empty", section.id ? "将片段拖到这里" : "拖入新录像或移回片段"));
  }
  group.append(heading, body);
  return {group, heading, list, body, more, up, down, toggle, count, summary, index, ...section};
}

function groupOptions(select, groups) {
  const previous = select.value;
  select.replaceChildren(...groups.map(g => new Option(g.name, g.id)));
  if (groups.some(g => g.id === previous)) select.value = previous;
}

// One keyed row per recording. Media updates never recreate rows or interrupt
// a drag, an open group, a name being typed, or the shared player's clock.
export function mountArrangement({send, rows, showNotice}) {
  const panel = byId("clipPanel"), groups = byId("clipList"), editor = byId("arrangeEdit");
  const name = byId("arrangeName"), target = byId("arrangeTarget"), mergeTarget = byId("arrangeMergeTarget");
  const suggestions = byId("arrangeSuggestions"), candidates = byId("arrangeCandidates");
  const create = byId("arrangeCreate"), start = byId("arrangeStart");
  const selected = new Set(), collapsed = new Set(), sections = new Map();
  const controller = new AbortController();
  const listen = (element, type, fn) => element.addEventListener(type, fn, {signal: controller.signal});
  let state, connected, layoutVersion, filter, visible, suggestionsList = [];
  let edit, drag, dropZone, nextEditId = 0;

  function submit(change, arrangementVersion = state.arrangementVersion) {
    if (!connected || !change) return;
    send({type: "edit_arrangement", arrangementVersion, ...change});
  }

  function selection() {
    return state.clips.filter(c => selected.has(c.id)).map(c => c.id);
  }

  function canSort() {
    return connected && filter === "all" && !edit;
  }

  function updateSections() {
    for (const section of sections.values()) {
      const {id, index, clips, group, toggle, heading, body, summary, more, up, down} = section;
      const shown = filter === "all" ? clips : clips.filter(c => visible.has(c.id));
      group.hidden = filter !== "all" && !shown.length;
      const folded = collapsed.has(id);
      const checked = shown.filter(c => selected.has(c.id)).length;
      const current = shown.some(c => c.id === state.activeClip);
      text(section.count, String(shown.length));
      text(summary, folded ? [current && "当前", checked && "已选 " + checked].filter(Boolean).join(" · ") : "");
      toggle.setAttribute("aria-expanded", String(!folded));
      body.hidden = folded;
      if (more) {
        more.disabled = !connected;
        up.disabled = !canSort() || index === 0;
        down.disabled = !canSort() || index === state.groups.length - 1;
        heading.draggable = canSort() && state.groups.length > 1;
        if (heading.draggable) toggle.setAttribute("aria-keyshortcuts", "Alt+ArrowUp Alt+ArrowDown");
        else toggle.removeAttribute("aria-keyshortcuts");
      }
    }
  }

  function updateSelection() {
    for (const [id, card] of rows) {
      const checked = selected.has(id);
      card.check.checked = checked;
      card.row.classList.toggle("is-selected", checked);
    }
    text(byId("arrangeClear").querySelector("span"), "已选 " + selected.size + " 段");
    byId("arrangeBatch").hidden = !selected.size || !!edit;
    create.title = selected.size ? "将已选片段添加到新分组" : "新建空分组";
    byId("arrangeMove").disabled = !connected || !moveClips(state, selection(), target.value);
    updateStart();
    updateSections();
  }

  function updateStart() {
    start.hidden = !!edit || !!selected.size || !state.clips.length || state.playback.state === "playing";
  }

  function clearSelection() {
    selected.clear();
    updateSelection();
  }

  function updateEditor() {
    editor.hidden = !edit;
    create.disabled = !!edit || !connected;
    byId("clipFilters").inert = byId("queueBody").inert = !!edit;
    updateSelection();
  }

  function closeEditor() {
    const trigger = edit?.trigger;
    edit = null;
    name.value = "";
    mergeTarget.replaceChildren();
    updateEditor();
    if (editor.contains(document.activeElement) || document.activeElement === document.body) {
      (trigger?.isConnected ? trigger : create).focus({preventScroll: true});
    }
  }

  function pending(editId = 0) {
    edit.id = editId;
    byId("arrangeCancel").disabled = byId("arrangeConfirm").disabled = !!editId;
    name.readOnly = !!editId;
    mergeTarget.disabled = !!editId || mergeTarget.hidden;
  }

  function editResult({editId, error}) {
    if (!editId || edit?.id !== editId) return;
    pending();
    if (error) {
      text(byId("arrangeEditNotice"), error);
      if (!name.hidden && editor.contains(document.activeElement)) name.focus();
      return;
    }
    const created = edit.change.op === "create";
    if (created) selected.clear();
    closeEditor();
    if (created && filter === "all") {
      const group = state.groups.at(-1);
      if (group) sections.get(group.id)?.heading.scrollIntoView({block: "nearest"});
    }
  }

  function openEdit(change, title, hint, value) {
    if (!connected || edit) return;
    edit = {change, original: state, trigger: document.activeElement};
    text(byId("arrangeEditTitle"), title);
    text(byId("arrangeEditHint"), hint);
    text(byId("arrangeEditNotice"), "");
    text(byId("arrangeConfirm"), change.op === "dissolve" ? "解散分组" : change.op === "delete" ? "删除片段" : "确定");
    name.disabled = name.hidden = value === undefined;
    name.value = value ?? "";
    name.required = !name.hidden && change.op !== "rename_clip";
    name.placeholder = change.op === "rename_clip" ? "留空恢复文件名" : "例如 第三局 · 决赛圈";
    mergeTarget.hidden = change.op !== "merge";
    pending();
    if (!mergeTarget.hidden) groupOptions(mergeTarget, state.groups.filter(g => g.id !== change.groupId));
    updateEditor();
    if (!name.hidden) {
      name.focus();
      name.select();
    } else (mergeTarget.hidden ? byId("arrangeCancel") : mergeTarget).focus();
  }

  listen(byId("arrangeCancel"), "click", closeEditor);
  listen(editor, "keydown", event => {
    if (event.key === "Escape" && !edit?.id) {
      event.preventDefault();
      closeEditor();
    }
  });
  listen(editor, "submit", event => {
    event.preventDefault();
    const notice = byId("arrangeEditNotice");
    if (!edit || edit.id) return;
    if (!connected) return text(notice, "正在重连，请稍候再试。");
    if (!editStillApplies(edit.original, state, edit.change)) {
      const hint = name.hidden ? "请取消并核对最新内容。" : "请先复制输入的名称，取消后再核对。";
      return text(notice, "复盘清单已更新，" + hint);
    }
    const {change} = edit;
    if (change.op === "delete") {
      send({type: "delete_clip", clipId: change.clipId});
      closeEditor();
      return;
    }
    if (!name.hidden) {
      change.name = name.value.trim();
      if (!change.name && name.required) return text(notice, "请填写分组名称。");
    }
    if (!mergeTarget.hidden) change.targetGroupId = mergeTarget.value;
    // Keep the draft until the server acknowledges this editor's own request.
    text(notice, "");
    pending(++nextEditId);
    submit({...change, editId: edit.id});
  });

  listen(create, "click", () => openEdit({op: "create", clipIds: selection()}, "新建分组",
    selected.size ? "将已选的 " + selected.size + " 个片段按清单顺序移入新分组。" : "可在上传前建组，随后拖入片段。", ""));
  listen(byId("arrangeCompact"), "click", event => {
    event.currentTarget.setAttribute("aria-pressed", String(panel.classList.toggle("is-compact")));
  });
  listen(byId("arrangeClear"), "click", clearSelection);
  listen(target, "change", updateSelection);
  listen(byId("arrangeMove"), "click", () => {
    submit(moveClips(state, selection(), target.value));
    clearSelection();
  });
  listen(start, "click", () => {
    const first = state.clips[0];
    if (!first || !connected || start.disabled) return;
    if (state.activeClip !== first.id) send({type: "select_clip", clipId: first.id});
    send({type: "play", clipId: first.id});
  });

  function groupAction(key, groupId) {
    if (key === "collapse") {
      if (collapsed.has(groupId)) collapsed.delete(groupId);
      else collapsed.add(groupId);
      return updateSections();
    }
    const group = state.groups.find(g => g.id === groupId);
    if (!group || !connected) return;
    switch (key) {
      case "group-up": return submit(moveGroup(state, groupId, -1));
      case "group-down": return submit(moveGroup(state, groupId, 1));
      case "rename": return openEdit({op: "rename", groupId}, "重命名分组", "所有成员都会看到新名称。", group.name);
      case "merge": return openEdit({op: "merge", groupId}, "合并分组", "将「" + group.name + "」的片段依次移到以下分组末尾。");
      case "dissolve": return openEdit({op: "dissolve", groupId}, "解散「" + group.name + "」？", "所有片段都会移至未分组，已接收的视频仍然保留。");
    }
  }

  listen(groups, "change", event => {
    if (!event.target.matches(".arr-check")) return;
    const id = event.target.closest(".clip-row").dataset.clipId;
    if (event.target.checked) selected.add(id);
    else selected.delete(id);
    updateSelection();
  });
  listen(groups, "click", event => {
    const button = event.target.closest("[data-action]");
    if (!button || edit) return;
    const key = button.dataset.action;
    if (key === "more") return;
    const menu = button.closest(".queue-menu");
    if (menu) {
      menu.hidePopover();
      menu.previousElementSibling.focus({preventScroll: true});
    }
    const id = button.closest(".clip-row")?.dataset.clipId;
    if (!id) return groupAction(key, button.closest(".arr-group").dataset.groupId);
    const clip = state.clips.find(c => c.id === id);
    if (!connected || !clip) return;
    switch (key) {
      case "rename-clip":
        return openEdit({op: "rename_clip", clipId: id}, "修改展示名称", "原文件名不变。清空名称即可恢复。", clip.displayName || "");
      case "next": return submit({op: "next", clipId: state.nextClip === id ? "" : id});
      case "clip-up": return submit(moveOne(state, id, -1));
      case "clip-down": return submit(moveOne(state, id, 1));
      case "delete": return openEdit({op: "delete", clipId: id}, "删除「" + labelOf(clip) + "」？", "将从全员清单移除，保留本机原文件。");
    }
  });

  listen(groups, "keydown", event => {
    if (!canSort() || !event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
    if (event.target.closest(".queue-menu")) return;
    const row = event.target.closest(".clip-row");
    const groupId = event.target.closest(".arr-group")?.dataset.groupId;
    if (!row && !groupId) return;
    event.preventDefault();
    const direction = event.key === "ArrowUp" ? -1 : 1;
    submit(row ? moveOne(state, row.dataset.clipId, direction) : moveGroup(state, groupId, direction));
  });

  function endDrag() {
    drag = null;
    if (dropZone) dropZone.removeAttribute("data-drop");
    dropZone = null;
  }
  // If scrolling or a teammate’s edit moves a different row underneath
  // the pointer before dragstart, never submit an edit for that new row.
  let dragSource;
  listen(groups, "mousedown", event => {
    dragSource = event.target.closest("[draggable=true]");
  });
  listen(groups, "dragstart", event => {
    if (event.target !== dragSource) return event.preventDefault();
    const id = event.target.closest(".clip-row")?.dataset.clipId;
    const groupId = !id && event.target.closest(".arr-group")?.dataset.groupId;
    if (!canSort() || (!id && !groupId)) return event.preventDefault();
    drag = {version: state.arrangementVersion, groupId, ids: selected.has(id) ? selection() : [id]};
    event.dataTransfer.setData("text/plain", id || groupId);
    event.dataTransfer.effectAllowed = "move";
  });
  listen(groups, "dragend", endDrag);
  listen(groups, "dragover", event => {
    if (!drag) return;
    const zone = event.target.closest(drag.groupId ? ".arr-group" : ".clip-row, .arr-group");
    if (zone !== dropZone && dropZone) dropZone.removeAttribute("data-drop");
    dropZone = zone;
    if (!zone || (drag.groupId && (!zone.dataset.groupId || zone.dataset.groupId === drag.groupId)) ||
        (zone.dataset.clipId && drag.ids.includes(zone.dataset.clipId))) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (drag.groupId) {
      zone.dataset.drop = sections.get(drag.groupId).index < sections.get(zone.dataset.groupId).index ? "after" : "before";
    } else if (zone.dataset.clipId) {
      const rect = zone.getBoundingClientRect();
      zone.dataset.drop = event.clientY < rect.top + rect.height / 2 ? "before" : "after";
    } else zone.dataset.drop = "inside";
  });
  listen(groups, "drop", event => {
    if (!drag || !dropZone?.dataset.drop) return;
    event.preventDefault();
    const groupId = dropZone.closest("[data-group-id]").dataset.groupId;
    if (drag.version !== state.arrangementVersion) showNotice("复盘清单已更新，请重新拖动。");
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
        const label = (team.get(clip.uploader) || clip.uploaderName || "未知上传者") + " · " + labelOf(clip);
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
      showNotice("复盘清单已更新，请重新拖动。");
    }
    const focused = document.activeElement;
    const reviewing = focused.closest(".arr-candidate");
    const previous = focused.closest(".clip-row");
    const header = focused.closest(".arr-group-head");
    const groupId = header?.closest(".arr-group").dataset.groupId;
    const order = arrangementSections(state);
    sections.clear();
    for (const [index, section] of order.entries()) {
      const view = sectionView(section, index, order.length - 1);
      sections.set(section.id, view);
      for (const clip of section.clips) view.list.append(rows.get(clip.id).row);
    }
    for (const id of collapsed) if (!sections.has(id)) collapsed.delete(id);
    groupOptions(target, order);
    groups.replaceChildren(...Array.from(sections.values(), section => section.group));
    const empty = !state.clips.length && !state.groups.length;
    groups.hidden = empty;
    byId("queueEmpty").hidden = !empty;
    if (previous && focused.isConnected) focused.focus({preventScroll: true});
    if (header) {
      const section = sections.get(groupId);
      const control = focused.dataset.action === "collapse" ? section?.toggle : section?.more;
      control?.focus({preventScroll: true});
    }
    suggestionsList = suggestGroups(state);
    showSuggestions();
    if (reviewing) {
      const successor = candidates.children[reviewing.dataset.index] || candidates.lastElementChild;
      const moved = state.clips.find(c => c.id === reviewing.dataset.clipId);
      const destination = successor || sections.get(moved?.groupId || "")?.toggle;
      destination?.focus({preventScroll: true});
      destination?.scrollIntoView({block: "nearest"});
    }
    layoutVersion = state.arrangementVersion;
  }

  function render(snapshot, online, localFilter, visibleIds) {
    // Progress ticks change readiness, but only a queue revision, user
    // action, or a change in visibility needs to reapply selection/folding.
    const updateGroups = layoutVersion !== snapshot.arrangementVersion || state?.activeClip !== snapshot.activeClip ||
      connected !== online || filter !== localFilter || visible?.size !== visibleIds.size ||
      (localFilter !== "all" && [...visibleIds].some(id => !visible.has(id)));
    state = snapshot;
    connected = online;
    filter = localFilter;
    visible = visibleIds;
    if (!online && edit?.id) editResult({editId: edit.id, error: "连接中断，请重连后核对最新编排。"});
    if (layoutVersion !== state.arrangementVersion) layout();
    suggestions.hidden = !suggestionsList.length || filter !== "all";
    for (const id of selected) if (!rows.has(id) || (!edit && !visible.has(id))) selected.delete(id);
    const members = state.members.filter(m => m.online);
    const total = state.clips.reduce((duration, clip) => duration + clip.duration, 0);
    text(byId("arrangeStats"), connected ? state.groups.length + " 组 · " + clipDuration(total) : "正在重连");
    create.disabled = !connected || !!edit;
    const first = state.clips[0];
    panel.querySelector(".queue-foot").hidden = !first;
    if (first) {
      start.disabled = !connected || members.some(m => first.progress[m.id] !== 1);
      text(start.querySelector("span"), "从首段播放");
      start.title = (start.disabled ? "等待全员媒体就绪 · " : "全员从首段播放 · ") + labelOf(first);
    }
    if (updateGroups) updateSelection();
    else updateStart();
  }

  return {
    render, editResult, clearSelection,
    close() {
      controller.abort();
      endDrag();
      panel.classList.remove("is-compact");
      byId("arrangeCompact").setAttribute("aria-pressed", "false");
      byId("clipFilters").inert = byId("queueBody").inert = false;
      byId("arrangeBatch").hidden = editor.hidden = suggestions.hidden = true;
      suggestions.open = false;
      candidates.replaceChildren();
      target.replaceChildren();
      mergeTarget.replaceChildren();
      name.value = "";
      start.title = "";
      for (const id of ["arrangeEditTitle", "arrangeEditHint", "arrangeEditNotice"]) text(byId(id), "");
    },
  };
}
