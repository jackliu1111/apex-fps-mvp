// Recording names are estimates. Only pass the inferred instant and its
// meaning to the room. Modification, export and upload times are unrelated
// to the game clock and must never fill gaps in this data.
const obs = /(?:^|[ _-])(20\d\d)-(\d\d)-(\d\d)[ T_](\d\d)[:-](\d\d)[:-](\d\d)(Z|[+-]\d\d:?\d\d)?$/i;
const dotted = /(?:^|[ _-])(20\d\d)\.(\d\d)\.(\d\d) - (\d\d)\.(\d\d)\.(\d\d)(?:\.\d\d)?(?:\.DVR)?$/i;
const validInstant = at => Number.isSafeInteger(at) && at >= Date.UTC(2000, 0, 1) && at < Date.UTC(2100, 0, 1);

export function recordingTimeFromName(name) {
  if (typeof name !== "string" || /[/\\]/.test(name) || !/\.(mp4|mkv|webm)$/i.test(name)) return;
  const stem = name.slice(0, name.lastIndexOf("."));
  // Only accept complete timestamp endings. The local exporter appends a
  // sequence + UUID after the source time, which cannot locate the excerpt.
  const match = obs.exec(stem) || dotted.exec(stem);
  if (!match || /\d{4}[-.]\d\d[-.]\d\d/.test(stem.slice(0, match.index))) return;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  const parts = [year, month - 1, day, hour, minute, second];
  const wall = Date.UTC(...parts);
  const date = new Date(wall);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) return;

  let at = wall;
  const zone = match[7];
  if (!zone) {
    // Resolve unzoned names exactly once on the sender. Reject skipped or
    // repeated local hours at a DST transition rather than guessing a side.
    const local = new Date(...parts);
    at = local.getTime();
    const offset = local.getTimezoneOffset();
    if (wall + offset * 60000 !== at) return;
    const later = new Date(at + 86400000).getTimezoneOffset();
    if (later > offset && new Date(wall + later * 60000).getTimezoneOffset() === later) return;
  } else if (zone.toUpperCase() !== "Z") {
    const hours = Number(zone.slice(1, 3)), minutes = Number(zone.slice(-2));
    if (minutes >= 60 || hours * 60 + minutes > 14 * 60) return;
    at -= (zone[0] === "-" ? -1 : 1) * (hours * 60 + minutes) * 60000;
  }
  if (!validInstant(at)) return;
  const replay = /(?:^|[ _-])(?:replay|回放)[ _-]|\.DVR$/i.test(stem);
  return {at, source: replay ? "filename_end" : "filename_start"};
}

function localTime(at) {
  const date = new Date(at);
  const pad = n => String(n).padStart(2, "0");
  const clock = [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join(":");
  return pad(date.getMonth() + 1) + "/" + pad(date.getDate()) + " " + clock;
}

function validTime(time) {
  return validInstant(time?.at) && (time.source === "live_start" || time.source === "filename_start" || time.source === "filename_end");
}

function interval(clip) {
  if (!validTime(clip.recordingTime)) return;
  const {at, source} = clip.recordingTime;
  const length = Math.round(clip.duration * 1000);
  if (!Number.isSafeInteger(length) || length < 1 || length > 86400000) return;
  const start = source === "filename_end" ? at - length : at;
  const cut = clip.autoCut;
  if (cut?.requestedStartMs != null) {
    const origin = start - cut.startMs;
    return {clip, start: origin + cut.requestedStartMs, end: origin + cut.requestedEndMs,
      length: cut.requestedEndMs - cut.requestedStartMs};
  }
  return {clip, start, end: start + length, length};
}

export function formatClipTime(clip) {
  if (!validTime(clip.recordingTime)) return "";
  const {at, source} = clip.recordingTime;
  if (source === "live_start") return localTime(at) + " · 按录像完成时间估算";
  return localTime(at) + " · 文件名估算" + (source === "filename_end" ? "结束" : "开始");
}

function overlap(group) {
  const start = Math.max(...group.map(view => view.start));
  const end = Math.min(...group.map(view => view.end));
  const length = Math.max(...group.map(view => view.length));
  return {start, seconds: (end - start) / 1000, ratio: (end - start) / length};
}

// Require all members to share at least 60% of the longest clip. A short
// excerpt inside a long session or a chain of adjacent fights is ambiguous.
const minOverlap = 0.6;
const maxViews = 6;
function pairKey(a, b) { return a < b ? a + ":" + b : b + ":" + a; }

export function suggestGroups({clips, rejectedPairs}) {
  const views = (clips ?? []).filter(c => !c.groupId && !c.groupingLocked && c.uploader)
    .map(interval).filter(Boolean);
  const rejected = new Set((rejectedPairs ?? []).map(([a, b]) => pairKey(a, b)));
  function conflicts(a, b) {
    return a.clip.uploader === b.clip.uploader || rejected.has(pairKey(a.clip.id, b.clip.id));
  }

  // Try the strongest pairs first so overlapping clips from one uploader
  // compete on actual overlap. Keep only disjoint, mutually compatible sets.
  const pairs = [];
  for (let i = 0; i < views.length; i++) {
    const a = views[i];
    for (let j = i + 1; j < views.length; j++) {
      const b = views[j];
      if (conflicts(a, b)) continue;
      const {ratio} = overlap([a, b]);
      if (ratio >= minOverlap) pairs.push({a, b, ratio});
    }
  }
  const byView = new Map();
  for (const {a, b} of pairs.sort((x, y) => y.ratio - x.ratio)) {
    const left = byView.get(a) ?? [a], right = byView.get(b) ?? [b];
    if (left === right || left.length + right.length > maxViews) continue;
    if (left.some(x => right.some(y => conflicts(x, y)))) continue;
    const joined = [...left, ...right];
    if (overlap(joined).ratio < minOverlap) continue;
    for (const view of joined) byView.set(view, joined);
  }
  const groups = [...new Set(byView.values())].map(group => ({group, ...overlap(group)}));
  return groups.sort((a, b) => a.start - b.start).map(({group, start, seconds}) => {
    return {
      clipIds: views.filter(view => byView.get(view) === group).map(view => view.clip.id),
      name: localTime(start),
      reason: "按文件名估算，" + group.length + " 人的录像重叠" + (seconds < 1 ? "不足 1" : "约 " + Math.round(seconds)) + " 秒",
    };
  });
}
