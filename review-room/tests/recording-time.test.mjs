import assert from "node:assert/strict";
import test from "node:test";
import {formatClipTime, recordingTimeFromName, suggestGroups} from "../web/recording-time.mjs";

const at = Date.UTC(2026, 10, 13, 12, 18, 39);
function clip(id, seconds, duration = 60, uploader = id) {
  return {id, uploader, duration, recordingTime: {at: at + seconds * 1000, source: "filename_start"}};
}

test("time estimates distinguish named starts from replay saves, using the sender's zone", () => {
  const local = new Date(2026, 10, 13, 20, 18, 39).getTime();
  for (const name of ["2026-11-13 20-18-39.mkv", "OBS_2026-11-13_20-18-39.mp4", "Apex Legends 2026.11.13 - 20.18.39.01.mp4"]) {
    assert.deepEqual(recordingTimeFromName(name), {at: local, source: "filename_start"});
  }
  for (const name of ["Replay 2026-11-13 20-18-39.webm", "Apex Legends 2026.11.13 - 20.18.39.01.DVR.MP4"]) {
    assert.deepEqual(recordingTimeFromName(name), {at: local, source: "filename_end"});
  }
  assert.match(formatClipTime({recordingTime: recordingTimeFromName("Replay 2026-11-13 20-18-39.mkv")}), /11\/13 20:18:39.*文件名.*结束/);
  assert.equal(formatClipTime({}), "");
});

test("explicit offsets agree across zones and invalid calendar data is ignored", () => {
  for (const name of ["2026-11-13T12-18-39Z.mp4", "2026-11-13_20-18-39+0800.mkv", "2026-11-13T07:18:39-05:00.webm"]) {
    assert.deepEqual(recordingTimeFromName(name), {at, source: "filename_start"});
  }
  for (const name of ["2025-02-29 00-00-00.mp4", "2024-02-29 24-00-00.mkv", "2026-11-13T07:18:39-05:61.mp4",
    "2026-11-13T07:18:39+15:00.mp4", "a.mp4", "2026-11-13.mp4", "2026-11-13 12-00-00/hidden.mp4",
    "2026-11-13 12-00-00 2026-11-15 12-00-00.mkv", "2026-11-13 20-18-39.txt", "", null]) {
    assert.equal(recordingTimeFromName(name), undefined, name);
  }
  assert.ok(recordingTimeFromName("2024-02-29 00-00-00.mkv"));
});

test("local dates missing or repeated at a daylight saving transition are not guessed", () => {
  const previous = process.env.TZ;
  try {
    process.env.TZ = "America/New_York";
    assert.equal(recordingTimeFromName("2026-03-08 02-30-00.mp4"), undefined);
    assert.equal(recordingTimeFromName("2026-11-01 01-30-00.mp4"), undefined);
    assert.ok(recordingTimeFromName("2026-11-01T01-30-00-04:00.mp4"));
  } finally {
    if (previous == null) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test("exported clips inheriting the same source name and weak timestamps never group", () => {
  const base = "2026-11-13 20-18-39";
  for (const suffix of ["-01-3e4fe7a9-5697-41ab-95f3-03683a935b7a.mp4",
    "-02-3e4fe7a9-5697-41ab-95f3-03683a935b7a-2.webm", "-clip-1.mp4", "_export_2.mp4", "_片段01.mp4"]) {
    assert.equal(recordingTimeFromName(base + suffix), undefined);
  }
  for (const source of ["container", "modified", "upload", undefined]) {
    const clips = [clip("a", 0), {...clip("b", 0), recordingTime: {at, source}}];
    assert.deepEqual(suggestGroups({clips}), []);
  }
});

test("only substantial common overlap contributes, including mixed start and end timestamps", () => {
  const clips = [clip("a", 0, 42), clip("b", 4, 38), clip("c", 47, 51)];
  clips[2].recordingTime.source = "filename_end";
  const snapshot = structuredClone(clips);
  const suggestions = suggestGroups({clips});
  assert.equal(suggestions.length, 1);
  assert.deepEqual(suggestions[0].clipIds, ["a", "b", "c"]);
  assert.match(suggestions[0].reason, /重叠.*38 秒/);
  assert.ok(suggestions[0].name);
  assert.deepEqual(clips, snapshot);
  assert.deepEqual(suggestGroups({clips: [clip("a", 0, 20), clip("b", 18, 20)]}), []);
  assert.deepEqual(suggestGroups({clips: [clip("a", 0, 3600), clip("b", 24, 60)]}), []);
});

test("suggestions skip grouped, manually removed, rejected and same-uploader clips", () => {
  const clips = [clip("a", 0), clip("b", 2), clip("c", 3)];
  assert.deepEqual(suggestGroups({clips: [clips[0], {...clips[1], groupId: "confirmed"}]}), []);
  assert.deepEqual(suggestGroups({clips: [clips[0], {...clips[1], groupingLocked: true}]}), []);
  assert.deepEqual(suggestGroups({clips: [clip("a", 0, 30, "one"), clip("b", 1, 30, "one")]}), []);
  assert.deepEqual(suggestGroups({clips: clips.slice(0, 2), rejectedPairs: [["b", "a"]]}), []);
  const results = suggestGroups({clips, rejectedPairs: [["a", "c"]]});
  assert.equal(results.length, 1);
  assert.equal(results[0].clipIds.length, 2);
  assert.ok(results[0].clipIds.includes("b"));
});

test("no transitive bridges, duplicate members or duplicate clips across suggestions", () => {
  const clips = [clip("a", 0), clip("b", 20), clip("c", 40), clip("d", 120, 60, "a"), clip("e", 120, 60, "b")];
  const groups = suggestGroups({clips});
  assert.equal(groups.length, 2);
  assert.equal(groups[0].clipIds.length, 2);
  assert.ok(groups[0].clipIds.includes("b"));
  assert.deepEqual(groups[1].clipIds, ["d", "e"]);
  const overlaps = [clip("a", 0, 60, "one"), clip("b", 3, 60, "one"), clip("c", 1, 60, "two")];
  assert.deepEqual(suggestGroups({clips: overlaps}).map(g => g.clipIds), [["a", "c"]]);
  assert.deepEqual(suggestGroups({clips: overlaps.reverse()}).map(g => g.clipIds), [["c", "a"]]);
});

test("never exceed the room's six-viewpoint reject limit even with past uploaders", () => {
  const clips = Array.from({length: 9}, (_, i) => clip(String(i), i));
  const groups = suggestGroups({clips});
  const ids = groups.flatMap(g => g.clipIds);
  assert.ok(groups.length);
  assert.ok(groups.every(g => g.clipIds.length <= 6));
  assert.equal(ids.length, new Set(ids).size);
});

test("group suggestions exclude extra keyframe context", () => {
  const a = {...clip("a", 10, 10), autoCut: {startMs: 10000, endMs: 20000, requestedStartMs: 11000, requestedEndMs: 16000}};
  const b = {...clip("b", 10, 10), autoCut: {startMs: 10000, endMs: 20000, requestedStartMs: 16000, requestedEndMs: 20000}};
  assert.deepEqual(suggestGroups({clips: [a, b, clip("c", 11, 5)]}).map(g => g.clipIds), [["a", "c"]]);
});
