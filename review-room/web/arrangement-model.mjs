export function formatUploadTime(at, precise = false) {
  if (!Number.isFinite(at)) return "";
  const date = new Date(at);
  const pad = n => String(n).padStart(2, "0");
  return pad(date.getMonth() + 1) + "/" + pad(date.getDate()) + " " +
    pad(date.getHours()) + ":" + pad(date.getMinutes()) + (precise ? ":" + pad(date.getSeconds()) : "") + " 上传";
}

// Only manual groups have a groupId. Time headings partition the rest in
// playback order. A manual move can split a window into non-contiguous runs.
export function arrangementSections({groups, clips}) {
  const sections = (groups || []).map(group => ({...group, clips: []}));
  const byId = new Map(sections.map(section => [section.id, section]));
  const seen = new Set();
  let loose;
  for (const clip of clips) {
    const group = byId.get(clip.groupId);
    if (group) {
      group.clips.push(clip);
      continue;
    }
    const at = clip.uploadWindow;
    if (!loose || loose.at !== at) {
      const key = "upload:" + at + (seen.has(at) ? ":" + clip.id : "");
      loose = {id: "", key, at, name: formatUploadTime(at) || "未分组", clips: []};
      seen.add(at);
      sections.push(loose);
    }
    loose.clips.push(clip);
  }
  if (!loose) sections.push({id: "", name: "未分组", clips: []});
  return sections;
}

export function nextInQueue({clips, activeClip, nextClip}) {
  const index = clips.findIndex(clip => clip.id === activeClip);
  if (index === -1) return;
  return nextClip && nextClip !== activeClip && clips.find(c => c.id === nextClip) || clips[index + 1];
}

// Rebase names only when their own target has not changed. A team member
// uploading another clip need not interrupt the person writing a title.
export function editStillApplies(before, after, change) {
  if (before.arrangementVersion === after.arrangementVersion) return true;
  if (change.op === "delete_batch") {
    // A new upload must neither cancel the confirmation nor join the batch.
    return change.clipIds.every(id => {
      const clip = before.clips.find(c => c.id === id);
      return !!clip && after.clips.some(c => c.id === id && c.uploader === clip.uploader &&
        c.displayName === clip.displayName && c.groupId === clip.groupId);
    });
  }
  if (change.op === "rename") {
    const group = before.groups.find(g => g.id === change.groupId);
    return !!group && after.groups.some(g => g.id === group.id && g.name === group.name);
  }
  if (change.op === "rename_clip") {
    const clip = before.clips.find(c => c.id === change.clipId);
    return !!clip && after.clips.some(c => c.id === clip.id && c.displayName === clip.displayName);
  }
  if (change.op === "create") {
    const selected = new Set(change.clipIds);
    const previous = before.clips.filter(c => selected.has(c.id));
    const current = after.clips.filter(c => selected.has(c.id));
    return previous.length === selected.size && current.length === selected.size &&
      previous.every((clip, i) => current[i].id === clip.id && current[i].groupId === clip.groupId);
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

function destination(items, id, move) {
  const from = items.findIndex(item => item.id === id);
  const to = typeof move === "number" ? from + move : items.findIndex(item => item.id === move);
  if (from < 0 || !items[to] || from === to) return null;
  return {target: items[to], before: items[to > from ? to + 1 : to]};
}

export function moveOne(state, id, move) {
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
