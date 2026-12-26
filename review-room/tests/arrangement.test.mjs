import test from "node:test";
import assert from "node:assert/strict";
import {arrangementSections, editStillApplies, filterQueue, moveClips, moveOne, moveGroup, nextInQueue} from "../web/arrangement-model.mjs";

const groups = [{id: "one", name: "首战"}, {id: "two", name: "决赛圈"}, {id: "empty", name: "待整理"}];
const clips = [{id: "a", groupId: "one"}, {id: "b", groupId: "one"}, {id: "c", groupId: "two"}, {id: "d"}, {id: "e"}];
const state = {groups, clips, activeClip: "b"};

test("ordered sections keep empty groups, distinct ungrouped bucket and each clip only once", () => {
  const sections = arrangementSections(state);
  assert.deepEqual(sections.map(s => [s.name, s.clips.map(c => c.id)]), [
    ["首战", ["a", "b"]], ["决赛圈", ["c"]], ["待整理", []], ["未分组", ["d", "e"]],
  ]);
  assert.equal(Object.hasOwn(groups[0], "clips"), false);
  assert.deepEqual(arrangementSections({clips: []}), [{id: "", name: "未分组", clips: []}]);
});

test("explicit next overrides list position and never drifts to a deleted or current clip", () => {
  assert.equal(nextInQueue(state).id, "c");
  assert.equal(nextInQueue({...state, nextClip:"e"}).id, "e");
  assert.equal(nextInQueue({...state, nextClip:"b"}).id, "c");
  assert.equal(nextInQueue({...state, nextClip:"gone"}).id, "c");
  assert.equal(nextInQueue({...state, activeClip:"e"}), undefined);
  assert.equal(nextInQueue({...state, activeClip:"gone"}), undefined);
});

test("keyboard and sidebar drops use stable anchors and can cross group boundaries", () => {
  assert.deepEqual(moveOne(state, "b", -1), {op: "move", groupId: "one", clipIds: ["b"], beforeId: "a"});
  assert.deepEqual(moveOne(state, "c", "a"), {op: "move", groupId: "one", clipIds: ["c"], beforeId: "a"});
  assert.deepEqual(moveOne(state, "b", 1), {op: "move", groupId: "two", clipIds: ["b"]});
  assert.deepEqual(moveOne(state, "c", "d"), {op: "move", groupId: "", clipIds: ["c"], beforeId: "e"});
  assert.equal(moveOne(state, "e", 1), null);
  assert.equal(moveOne(state, "gone", 1), null);
  assert.equal(moveOne(state, "a", "a"), null);
});

test("multi-selection keeps program order and drops stale, invalid or redundant moves", () => {
  assert.deepEqual(moveClips(state, ["d", "a"], "two", "c"), {
    op: "move", groupId: "two", clipIds: ["a", "d"], beforeId: "c",
  });
  assert.deepEqual(moveClips(state, ["a", "d"], "empty"), {op: "move", groupId: "empty", clipIds: ["a", "d"]});
  assert.equal(moveClips(state, ["a"], "one", "b"), null);
  assert.equal(moveClips(state, ["a", "d"], "two", "a"), null);
  assert.equal(moveClips(state, ["d", "gone"], "two"), null);
  assert.equal(moveClips(state, ["d"], "gone"), null);
  assert.equal(moveClips(state, ["a"], "one", "c"), null);
  assert.equal(moveClips(state, [], "one"), null);
});

test("group reorder leaves ungrouped last and sends a position independent of display names", () => {
  assert.deepEqual(moveGroup(state, "two", -1), {op: "move_group", groupId: "two", beforeId: "one"});
  assert.deepEqual(moveGroup(state, "one", 1), {op: "move_group", groupId: "one", beforeId: "empty"});
  assert.deepEqual(moveGroup(state, "one", "empty"), {op: "move_group", groupId: "one"});
  assert.equal(moveGroup(state, "empty", 1), null);
  assert.equal(moveGroup(state, "one", -1), null);
  assert.equal(moveGroup(state, "", 1), null);
});

test("an editor survives unrelated uploads and never overwrites a remote rename", () => {
  const before = {...state, arrangementVersion: 3};
  const appended = {...state, arrangementVersion: 4, clips: [...clips, {id: "new"}]};
  const renamed = {...appended, groups: [{id: "one", name: "New"}], clips: [{id: "a", displayName: "new"}]};
  const removed = {...appended, groups: [], clips: []};
  for (const change of [{op: "rename", groupId: "one"}, {op: "rename_clip", clipId: "a"}]) {
    assert.equal(editStillApplies(before, appended, change), true);
    assert.equal(editStillApplies(before, renamed, change), false);
    assert.equal(editStillApplies(before, removed, change), false);
  }
});

test("new groups can be named during uploads, but structural edits require deliberate review", () => {
  const before = {...state, arrangementVersion: 3};
  const appended = {...state, arrangementVersion: 4, clips: [...clips, {id: "new"}]};
  const moved = {...appended, clips: [{id: "d", groupId: "two"}, {id: "e"}]};
  const create = {op: "create", clipIds: ["d", "e"]};
  assert.equal(editStillApplies(before, appended, create), true);
  assert.equal(editStillApplies(before, moved, create), false);
  assert.equal(editStillApplies(before, {...appended, clips: [clips[4], clips[3]]}, create), false);
  assert.equal(editStillApplies(before, {...appended, clips: []}, create), false);
  assert.equal(editStillApplies(before, appended, {op: "merge", groupId: "one"}), false);
  assert.equal(editStillApplies(before, appended, {op: "dissolve", groupId: "one"}), false);
});

test("batch confirmation targets fixed clips across uploads, but expires if a target changes", () => {
  const before = {...state, arrangementVersion: 3};
  const change = {op: "delete_batch", clipIds: ["a", "d"]};
  const applies = clips => editStillApplies(before, {clips, arrangementVersion: 4}, change);
  assert.equal(applies([{id: "new"}, ...clips]), true);
  assert.equal(applies([...clips].reverse()), true);
  assert.equal(applies(clips.filter(c => c.id !== "a")), false);
  for (const patch of [{displayName: "其他名称"}, {groupId: "two"}, {uploader: "other"}]) {
    assert.equal(applies(clips.map(c => c.id === "d" ? {...c, ...patch} : c)), false);
  }
});

test("local filters retain hidden clips and playback without treating an offline seat as waiting", () => {
  const room = {
    members: [{id:"self",online:true},{id:"other",online:true},{id:"gone",online:false}],
    activeClip: "a",
    clips: clips.map((clip, index) => ({...clip, uploader: index % 2 ? "self" : "other",
      progress: {self: 1, other: index === 1 ? 0.5 : 1}, ready: [index !== 2], preferDirect: false})),
  };
  room.clips[3].interrupted = true;
  room.clips[4].preferDirect = true;
  room.clips[4].ready = [false];
  const before = structuredClone(room);
  const mine = filterQueue(room, "self", "mine");
  assert.deepEqual([...mine.visible], ["b","d"]);
  assert.deepEqual([mine.mine,mine.pending], [2,3]);
  assert.deepEqual([...filterQueue(room, "self", "pending").visible], ["b","c","d"]);
  assert.deepEqual([...filterQueue(room, "self", "all").visible], ["a","b","c","d","e"]);
  assert.deepEqual(room, before);
});

test("upload headings keep each member's clips in queue order and never create groups", () => {
  const first = new Date(2026, 11, 26, 11, 59, 55).getTime(), second = first + 310000;
  const items = [
    {id: "a", uploader: "me", uploadWindow: first, name: "2026-01-01 00-01-00.mp4"},
    {id: "b", uploader: "me", uploadWindow: first, autoCut: {startMs: 500000}},
    {id: "c", uploader: "peer", uploadWindow: first, autoCut: {startMs: 0}},
    {id: "d", uploader: "peer", uploadWindow: second, autoCut: {startMs: 0}},
  ];
  const sections = arrangementSections({clips: items, groups: []});
  assert.deepEqual(sections.map(s => s.name), ["12/26 11:59 上传", "12/26 12:05 上传"]);
  assert.deepEqual(sections.map(s => s.clips.map(c => c.id)), [["a", "b", "c"], ["d"]]);
  assert.equal(sections[0].id, "");
  assert.notEqual(sections[0].key, sections[1].key);
  assert(items.every(c => !c.groupId));
  assert.equal(moveClips({clips: items}, ["b"], sections[1].key), null);
  const manual = [{...items[2], groupId:"one"}, items[1], items[3], items[0]];
  const rearranged = arrangementSections({clips: manual, groups: [groups[0]]});
  assert.equal(rearranged[0].name, "首战");
  assert.deepEqual(rearranged.flatMap(s => s.clips), manual);
  assert.equal(new Set(rearranged.map(s => s.key ?? s.id)).size, 4);
});
