export function formatTime(at) {
  if (!Number.isFinite(at)) return "";
  const date = new Date(at);
  const pad = n => String(n).padStart(2, "0");
  return pad(date.getMonth() + 1) + "/" + pad(date.getDate()) + " " +
    pad(date.getHours()) + ":" + pad(date.getMinutes()) + ":" + pad(date.getSeconds());
}

export function discoveryName(group, index) {
  return group.discoveredAt ? "第 " + (index + 1) + " 局" : "手动添加";
}

export function arrangementSections({groups = [], clips, groupByDiscovery, discoveryGroups = []}) {
  if (groupByDiscovery) {
    const byId = new Map(clips.map(clip => [clip.id, clip]));
    return discoveryGroups.map((group, i) => ({
      id: "", key: "discovery:" + group.discoveredAt, discoveredAt: group.discoveredAt,
      name: discoveryName(group, i), clips: group.clipIds.map(id => byId.get(id)),
    }));
  }
  if (!groups.length) return clips.length ? [{id: "", clips}] : [];

  const sections = groups.map(group => ({...group, clips: []}));
  const loose = {id: "", name: "未分组", clips: []};
  const byId = new Map(sections.map(section => [section.id, section]));
  for (const clip of clips) (byId.get(clip.groupId) || loose).clips.push(clip);
  return [...sections, loose];
}

export function canSortQueue(state, filter) {
  return filter === "all" && !(state.groupByDiscovery && state.groups?.length);
}

export function nextInQueue({clips, activeClip, nextClip}) {
  const index = clips.findIndex(clip => clip.id === activeClip);
  if (index === -1) return;
  return nextClip && nextClip !== activeClip && clips.find(c => c.id === nextClip) || clips[index + 1];
}

// Rebase names only when their own target has not changed. A team member
// uploading another clip need not interrupt the person writing a title.
export function editStillApplies(before, after, change) {
  // A claim can change an uploader without changing the layout revision.
  // Check the exact clips the user saw, even if a new upload arrived meanwhile.
  if (change.op === "delete_batch" || change.op === "delete") {
    const ids = change.op === "delete" ? [change.clipId] : change.clipIds;
    return ids.every(id => {
      const clip = before.clips.find(c => c.id === id);
      return !!clip && after.clips.some(c => c.id === id && c.uploader === clip.uploader &&
        c.displayName === clip.displayName && c.groupId === clip.groupId);
    });
  }
  if (before.arrangementVersion === after.arrangementVersion) return true;
  if (change.op === "rename") {
    const group = before.groups.find(g => g.id === change.groupId);
    return !!group && after.groups.some(g => g.id === group.id && g.name === group.name);
  }
  if (change.op === "rename_clip") {
    const clip = before.clips.find(c => c.id === change.clipId);
    return !!clip && after.clips.some(c => c.id === clip.id && c.displayName === clip.displayName);
  }
  return false;
}

export function moveClips({clips, groups}, ids, groupId, beforeId) {
  if (!ids.length || (groupId && !groups?.some(g => g.id === groupId))) return null;
  const selected = new Set(ids);
  const clipIds = clips.filter(c => selected.has(c.id)).map(c => c.id);
  if (clipIds.length !== ids.length) return null;
  const original = clips.filter(c => (c.groupId || "") === groupId).map(c => c.id);
  const ordered = original.filter(id => !selected.has(id));
  const position = beforeId ? ordered.indexOf(beforeId) : ordered.length;
  if (position === -1) return null;
  ordered.splice(position, 0, ...clipIds);
  if (original.length === ordered.length && original.every((id, i) => ordered[i] === id)) return null;
  return {op: "move", groupId, clipIds, ...(beforeId && {beforeId})};
}

// The same intent drives both the insertion preview and the command sent on drop.
export function clipDrop(state, ids, groupId, targetId, fraction) {
  const {clips, groups, groupByDiscovery, discoveryGroups} = state;
  if (!targetId) {
    if (groupByDiscovery) return null;
    const change = moveClips(state, ids, groupId);
    return change && {effect: "inside", change};
  }
  const index = clips.findIndex(c => c.id === targetId);
  if (index < 0 || ids.includes(targetId) || (clips[index].groupId || "") !== groupId) return null;
  if (groupByDiscovery) {
    const section = discoveryGroups.find(group => group.clipIds.includes(targetId));
    if (!section || !ids.every(id => section.clipIds.includes(id))) return null;
  }

  const center = !groupByDiscovery && fraction >= 0.25 && fraction <= 0.75;
  const from = clips.filter(c => ids.includes(c.id));
  if (!from.length || from.length !== ids.length) return null;
  if (center && !groupId && from.every(c => !c.groupId)) {
    let n = 1;
    while (groups.some(g => g.name === "分组 " + n)) n++;
    return {effect: "create", change: {op: "create", name: "分组 " + n, clipIds: [targetId, ...ids]}};
  }
  const crossing = from.some(c => (c.groupId || "") !== groupId);
  const before = center ? !crossing && clips.indexOf(from[0]) > index : fraction < 0.5;
  const anchor = before ? targetId :
    clips.slice(index + 1).find(c => (c.groupId || "") === groupId && !ids.includes(c.id))?.id;
  const change = moveClips(state, ids, groupId, anchor);
  return change && {effect: center && crossing ? "join" : before ? "before" : "after", change};
}

function destination(items, id, move) {
  const from = items.findIndex(item => item.id === id);
  const to = typeof move === "number" ? from + move : items.findIndex(item => item.id === move);
  if (from < 0 || !items[to] || from === to) return null;
  return {target: items[to], before: items[to > from ? to + 1 : to]};
}

export function moveOne(state, id, move) {
  if (state.groupByDiscovery) {
    const section = state.discoveryGroups.find(group => group.clipIds.includes(id));
    if (!section || state.groups?.length) return null;
    const {clipIds} = section;
    const target = typeof move === "number" ? clipIds[clipIds.indexOf(id) + move] : move;
    if (!clipIds.includes(target)) return null;
    move = target;
  }
  const dest = destination(state.clips, id, move);
  if (!dest) return null;
  const {target, before} = dest;
  return moveClips(state, [id], target.groupId || "", before?.groupId === target.groupId ? before?.id : null);
}

export function moveGroup(state, id, move) {
  const dest = destination(state.groups || [], id, move);
  if (!dest) return null;
  return {op: "move_group", groupId: id, ...(dest.before && {beforeId: dest.before.id})};
}

// Filters change only what this member sees. Keep the canonical order and
// the full set of rows so progress, thumbnail work and keyboard focus survive.
export function filterQueue({clips, members}, self, filter) {
  const online = members.filter(member => member.online);
  const visible = new Set();
  let mine = 0, pending = 0;
  for (const clip of clips) {
    const own = clip.uploader === self;
    const waiting = clip.interrupted || (!clip.preferDirect && !clip.cloudPurged && !clip.ready.every(Boolean)) ||
      online.some(member => clip.progress[member.id] !== 1);
    if (own) mine++;
    if (waiting) pending++;
    if ((filter === "mine" && !own) || (filter === "pending" && !waiting)) continue;
    visible.add(clip.id);
  }
  return {visible, mine, pending};
}
