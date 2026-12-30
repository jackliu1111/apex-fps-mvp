import {formatDuration} from "/cut/media-time.mjs";
import {arrangementSections, canSortQueue, clipDrop, editStillApplies, formatTime, moveClips, moveGroup, moveOne} from "./arrangement-model.mjs";
import {clipTitle} from "./clip-status.mjs";
import {icon} from "./icons.mjs";

const byId = id => document.getElementById(id);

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
  const list = node("ol", "group-clips");
  if (!section.name) {
    list.dataset.groupId = "";
    return {group: list, list, ...section};
  }
  const group = node("section", "arr-group");
  group.dataset.groupId = section.id;
  group.dataset.sectionKey = section.key ?? section.id;
  const heading = node("div", "arr-group-head");
  const name = node("h3", "");
  const toggle = action("collapse", "", section.id ? section.name + " · 双击组名可重命名" : section.name);
  if (section.discoveredAt) toggle.title = formatTime(section.discoveredAt) + " 首次发现 · 局内保留播放队列顺序";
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
export function mountArrangement({send, rows, showNotice, canRemove, self}) {
  const panel = byId("clipPanel"), groups = byId("clipList"), editor = byId("arrangeEdit");
  const name = byId("arrangeName"), target = byId("arrangeTarget"), mergeTarget = byId("arrangeMergeTarget");
  const grouping = byId("groupByDiscovery"), start = byId("arrangeStart");
  const remove = byId("arrangeDelete");
  const selected = new Set(), collapsed = new Set(), sections = new Map();
  const controller = new AbortController();
  const listen = (element, type, fn) => element.addEventListener(type, fn, {signal: controller.signal});
  let state, connected, layoutVersion, filter, visible;
  let edit, drag, preview, expandTimer, nextEditId = 0;

  function submit(change, arrangementVersion = state.arrangementVersion) {
    if (!connected || !change) return;
    send({type: "edit_arrangement", arrangementVersion, ...change});
  }

  function selection() {
    return state.clips.filter(c => selected.has(c.id)).map(c => c.id);
  }

  function canSort() {
    return connected && canSortQueue(state, filter) && !edit;
  }

  function updateSections() {
    for (const section of sections.values()) {
      const {id, index, clips, group, toggle, heading, body, summary, more, up, down} = section;
      if (!toggle) continue;
      const shown = filter === "all" ? clips : clips.filter(c => visible.has(c.id));
      group.hidden = filter !== "all" && !shown.length;
      const folded = collapsed.has(section.key ?? id);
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
    byId("arrangeAll").disabled = !connected || selected.size === visible.size;
    target.hidden = byId("arrangeMove").hidden = state.groupByDiscovery || !state.groups.length;
    byId("arrangeMove").disabled = !connected || !moveClips(state, selection(), target.value);
    const allowed = state.clips.every(c => !selected.has(c.id) || canRemove(c));
    remove.disabled = !connected || !allowed || !selected.size;
    remove.title = allowed ? "删除已选片段" : "含队友的片段，仅房主可删除全部所选";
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

  function updateGrouping() {
    grouping.hidden = typeof state.groupByDiscovery !== "boolean";
    grouping.disabled = !!edit || !connected || self !== state.host;
    grouping.setAttribute("aria-checked", String(!!state.groupByDiscovery));
    text(grouping.querySelector(".group-state"), state.groupByDiscovery ? "开" : "关");
    grouping.title = (self === state.host ? "全房共用" : "仅房主可切换") +
      " · 按发现时间分局（试验） · 从每局首次发现起算 90 秒，不改变播放顺序";
  }

  function updateEditor() {
    editor.hidden = !edit;
    updateGrouping();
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
      (trigger?.isConnected ? trigger : byId("arrangeCompact")).focus({preventScroll: true});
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
    if (edit.change.op === "delete_batch") selected.clear();
    closeEditor();
  }

  function openEdit(change, title, hint, value) {
    if (!connected || edit) return;
    edit = {change, original: state, trigger: document.activeElement};
    text(byId("arrangeEditTitle"), title);
    text(byId("arrangeEditHint"), hint);
    text(byId("arrangeEditNotice"), "");
    text(byId("arrangeConfirm"), change.op === "dissolve" ? "解散分组" :
      change.op === "delete_batch" ? "删除 " + change.clipIds.length + " 段" :
      change.op === "delete" ? "删除片段" : "确定");
    name.disabled = name.hidden = value === undefined;
    name.value = value ?? "";
    name.required = !name.hidden && change.op !== "rename_clip";
    name.placeholder = change.op === "rename_clip" ? "留空恢复默认名称" : "例如 第三局 · 决赛圈";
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
    if (change.op === "delete" || change.op === "delete_batch") {
      const single = change.op === "delete";
      const ids = single ? [change.clipId] : change.clipIds;
      if (state.clips.some(c => ids.includes(c.id) && !canRemove(c))) {
        return text(notice, "删除权限已变化，请取消并重新选择。");
      }
      // Keep the confirmation open until the server acknowledges this edit.
      // A failed deletion must leave its reason and the exact target visible.
      text(notice, "");
      pending(++nextEditId);
      send(single ? {type: "delete_clip", clipId: change.clipId, editId: edit.id}
        : {type: "delete_clips", clipIds: ids, arrangementVersion: state.arrangementVersion, editId: edit.id});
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

  listen(grouping, "click", () => {
    if (connected && self === state.host) send({type: "set_discovery_grouping", groupByDiscovery: !state.groupByDiscovery});
  });
  listen(byId("arrangeCompact"), "click", event => {
    event.currentTarget.setAttribute("aria-pressed", String(panel.classList.toggle("is-compact")));
  });
  listen(byId("arrangeClear"), "click", clearSelection);
  listen(byId("arrangeAll"), "click", () => {
    for (const id of visible) selected.add(id);
    updateSelection();
  });
  listen(remove, "click", () => {
    const clipIds = selection();
    if (!clipIds.length || remove.disabled) return;
    const current = clipIds.includes(state.activeClip) ? "包含当前播放的片段。" : "";
    openEdit({op: "delete_batch", clipIds}, "删除选中的 " + clipIds.length + " 段？",
      current + "将从全员清单移除，保留本机原文件。");
  });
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
    if (!id) return groupAction(key, button.closest(".arr-group").dataset.sectionKey);
    const clip = state.clips.find(c => c.id === id);
    if (!connected || !clip) return;
    switch (key) {
      case "rename-clip":
        return openEdit({op: "rename_clip", clipId: id}, "修改展示名称", "原文件名不变。清空后恢复默认名称。", clip.displayName || "");
      case "next": return submit({op: "next", clipId: state.nextClip === id ? "" : id});
      case "clip-up": return submit(moveOne(state, id, -1));
      case "clip-down": return submit(moveOne(state, id, 1));
      case "delete": return openEdit({op: "delete", clipId: id}, "删除「" + clipTitle(clip) + "」？", "将从全员清单移除，保留本机原文件。");
    }
  });

  listen(groups, "dblclick", event => {
    const heading = event.target.closest(".group-name");
    const id = heading?.closest(".arr-group").dataset.groupId;
    if (id) groupAction("rename", id);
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

  function clearPreview() {
    clearTimeout(expandTimer);
    preview?.zone.removeAttribute("data-drop");
    preview?.group?.removeAttribute("data-joining");
    preview = null;
  }

  function endDrag() {
    clearPreview();
    drag?.source.removeAttribute("data-dragging");
    drag = dragSource = null;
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
    const source = groupId ? dragSource.closest(".arr-group") : dragSource;
    drag = {version: state.arrangementVersion, source, groupId, ids: selected.has(id) ? selection() : [id]};
    event.dataTransfer.setData("text/plain", id || groupId);
    event.dataTransfer.effectAllowed = "move";
    source.dataset.dragging = "";
  });

  function dropAt(event) {
    if (!canSort() || drag.version !== state.arrangementVersion) return;
    const group = event.target.closest(".arr-group");
    const groupId = group?.dataset.groupId || "";
    if (drag.groupId) {
      const change = moveGroup(state, drag.groupId, groupId);
      if (!change) return;
      const effect = sections.get(drag.groupId).index < sections.get(groupId).index ? "after" : "before";
      return {zone: group, effect, change};
    }
    let row = event.target.closest(".clip-row");
    // The narrow gap between two rows belongs to the following top edge.
    if (!row && event.target.matches(".group-clips")) {
      row = Array.from(event.target.children).find(el => el.getBoundingClientRect().top >= event.clientY);
    }
    const zone = row || group;
    if (!zone) return;
    const rect = zone.getBoundingClientRect();
    const intent = clipDrop(state, drag.ids, groupId, row?.dataset.clipId, (event.clientY - rect.top) / rect.height);
    if (intent) return {zone, group, ...intent};
  }

  listen(groups, "dragend", endDrag);
  listen(groups, "dragleave", event => {
    if (!groups.contains(event.relatedTarget)) clearPreview();
  });
  listen(groups, "dragover", event => {
    if (!drag) return;
    const next = dropAt(event);
    if (!next) return clearPreview();
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (preview?.zone === next.zone && preview.effect === next.effect) return;
    clearPreview();
    preview = next;
    next.zone.dataset.drop = next.effect;
    if (next.effect === "join") next.group.dataset.joining = "";
    if (next.effect === "inside" && collapsed.has(next.group.dataset.groupId)) {
      expandTimer = setTimeout(() => {
        collapsed.delete(next.group.dataset.groupId);
        updateSections();
      }, 600);
    }
  });
  listen(groups, "drop", event => {
    if (!drag) return;
    event.preventDefault();
    const next = dropAt(event);
    if (next && preview?.zone === next.zone && preview.effect === next.effect) {
      submit(next.change, drag.version);
      if (!drag.groupId) clearSelection();
    }
    endDrag();
  });

  function layout() {
    if (drag) {
      endDrag();
      showNotice("复盘清单已更新，请重新拖动。");
    }
    const focused = document.activeElement;
    const previous = focused.closest(".clip-row");
    const header = focused.closest(".arr-group-head");
    const groupId = header?.closest(".arr-group").dataset.sectionKey;
    const order = arrangementSections(state);
    sections.clear();
    for (const [index, section] of order.entries()) {
      const view = sectionView(section, index, state.groups.length);
      sections.set(section.key ?? section.id, view);
      const titles = new Set(), duplicates = new Set();
      for (const clip of section.clips) {
        const title = clipTitle(clip);
        if (titles.has(title)) duplicates.add(title);
        titles.add(title);
      }
      for (const clip of section.clips) {
        const card = rows.get(clip.id);
        const showSource = clip.sourceName && (clip.sourceGroupId !== section.id || duplicates.has(clipTitle(clip)));
        text(card.source, showSource ? "来源 · " + clip.sourceName : "");
        view.list.append(card.row);
      }
    }
    for (const id of collapsed) if (!sections.has(id)) collapsed.delete(id);
    groupOptions(target, [...state.groups, {id: "", name: "未分组"}]);
    groups.replaceChildren(...Array.from(sections.values(), section => section.group));
    const empty = !order.length;
    groups.hidden = empty;
    byId("queueEmpty").hidden = !empty;
    if (previous && focused.isConnected) focused.focus({preventScroll: true});
    if (header) {
      const section = sections.get(groupId);
      const control = focused.dataset.action === "collapse" ? section?.toggle : section?.more;
      control?.focus({preventScroll: true});
    }
    layoutVersion = state.arrangementVersion;
  }

  function render(snapshot, online, localFilter, visibleIds) {
    // Progress ticks change readiness, but only a queue revision, user
    // action, or a change in visibility needs to reapply selection/folding.
    const relayout = layoutVersion !== snapshot.arrangementVersion || state?.groupByDiscovery !== snapshot.groupByDiscovery;
    const updateGroups = relayout || state?.activeClip !== snapshot.activeClip ||
      state?.host !== snapshot.host || connected !== online || filter !== localFilter || visible?.size !== visibleIds.size ||
      (localFilter !== "all" && [...visibleIds].some(id => !visible.has(id)));
    state = snapshot;
    connected = online;
    filter = localFilter;
    visible = visibleIds;
    if (!online && edit?.id) editResult({editId: edit.id, error: "连接中断，请重连后核对最新编排。"});
    if (drag && !canSort()) endDrag();
    if (relayout) layout();
    for (const id of selected) if (!rows.has(id) || (!edit && !visible.has(id))) selected.delete(id);
    const members = state.members.filter(m => m.online);
    const total = state.clips.reduce((duration, clip) => duration + clip.duration, 0);
    text(byId("arrangeStats"), connected ? state.clips.length + " 段 · " + formatDuration(total) : "正在重连");
    if (updateGroups) updateGrouping();
    const first = state.clips[0];
    panel.querySelector(".queue-foot").hidden = !first;
    if (first) {
      start.disabled = !connected || members.some(m => first.progress[m.id] !== 1);
      text(start.querySelector("span"), "从首段播放");
      start.title = (start.disabled ? "等待全员媒体就绪 · " : "全员从首段播放 · ") + clipTitle(first);
    }
    if (updateGroups) updateSelection();
    else updateStart();
  }

  return {
    render, editResult, clearSelection,
    captureView() {
      return {selected: [...selected], collapsed: [...collapsed], compact: panel.classList.contains("is-compact")};
    },
    restoreView(view) {
      selected.clear();
      collapsed.clear();
      if (Array.isArray(view.selected)) for (const id of view.selected) if (visible.has(id)) selected.add(id);
      if (Array.isArray(view.collapsed)) for (const key of view.collapsed) if (sections.has(key)) collapsed.add(key);
      panel.classList.toggle("is-compact", !!view.compact);
      byId("arrangeCompact").setAttribute("aria-pressed", String(!!view.compact));
      updateSelection();
    },
    close() {
      controller.abort();
      endDrag();
      panel.classList.remove("is-compact");
      byId("arrangeCompact").setAttribute("aria-pressed", "false");
      byId("clipFilters").inert = byId("queueBody").inert = false;
      byId("arrangeBatch").hidden = editor.hidden = true;
      target.replaceChildren();
      mergeTarget.replaceChildren();
      name.value = "";
      start.title = "";
      for (const id of ["arrangeEditTitle", "arrangeEditHint", "arrangeEditNotice"]) text(byId(id), "");
    },
  };
}
