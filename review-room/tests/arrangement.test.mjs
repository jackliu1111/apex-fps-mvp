import test from "node:test";
import assert from "node:assert/strict";
import {arrangementSections, clipDrop, editStillApplies, filterQueue, moveClips, moveOne, moveGroup, nextInQueue} from "../web/arrangement-model.mjs";

const groups = [{id: "one", name: "首战"}, {id: "two", name: "决赛圈"}, {id: "empty", name: "待整理"}];
const clips = [{id: "a", groupId: "one"}, {id: "b", groupId: "one"}, {id: "c", groupId: "two"}, {id: "d"}, {id: "e"}];
const state = {groups, clips, activeClip: "b"};

test("ordered sections keep empty groups, distinct ungrouped bucket and each clip only once", () => {
  const sections = arrangementSections(state);
  assert.deepEqual(sections.map(s => [s.name, s.clips.map(c => c.id)]), [
    ["首战", ["a", "b"]], ["决赛圈", ["c"]], ["待整理", []], ["未分组", ["d", "e"]],
  ]);
  assert.equal(Object.hasOwn(groups[0], "clips"), false);
  assert.deepEqual(arrangementSections({clips: []}), []);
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

test("overlap groups loose clips, joins existing groups and sorts within the same group", () => {
  assert.deepEqual(clipDrop(state, ["e"], "", "d", .5), {
    effect:"create", change:{op:"create", name:"分组 1", clipIds:["d","e"]},
  });
  assert.deepEqual(clipDrop(state, ["c"], "one", "a", .5), {
    effect:"join", change:{op:"move", groupId:"one", clipIds:["c"], beforeId:"b"},
  });
  assert.deepEqual(clipDrop(state, ["a"], "one", "b", .5), {
    effect:"after", change:{op:"move", groupId:"one", clipIds:["a"]},
  });
  assert.deepEqual(clipDrop(state, ["b"], "one", "a", .5).change.beforeId, "a");
  assert.equal(clipDrop(state, ["b"], "one", "b", .5), null);
  assert.equal(clipDrop(state, ["c"], "one", "gone", .5), null);
  assert.equal(clipDrop(state, ["e"], "", "d", .1).effect, "before");
  assert.equal(clipDrop(state, ["d"], "", "e", .9).effect, "after");
  assert.deepEqual(clipDrop(state, ["a"], "").change, {op:"move", groupId:"", clipIds:["a"]});
  assert.deepEqual(clipDrop(state, ["a"], "empty").change, {op:"move", groupId:"empty", clipIds:["a"]});
});

test("discovery view never creates a manual group or moves between time buckets", () => {
  const view = {clips: clips.slice(3), groups: [], groupByDiscovery:true, discoveryGroups:[{clipIds:["d"]},{clipIds:["e"]}]};
  assert.equal(clipDrop(view, ["e"], "", "d", .5), null);
  assert.equal(clipDrop(view, ["e"], ""), null);
  view.discoveryGroups = [{clipIds:["d","e"]}];
  assert.equal(clipDrop(view, ["e"], "", "d", .45).effect, "before");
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

test("an upload while merging or dissolving a legacy group requires deliberate review", () => {
  const before = {...state, arrangementVersion: 3};
  const appended = {...state, arrangementVersion: 4, clips: [...clips, {id: "new"}]};
  assert.equal(editStillApplies(before, appended, {op: "merge", groupId: "one"}), false);
  assert.equal(editStillApplies(before, appended, {op: "dissolve", groupId: "one"}), false);
});

test("one confirmed deletion stays bound to the claimed author, even across unchanged layout revisions", () => {
  const before = {arrangementVersion: 3, clips: [{id: "a", uploader: "guest", displayName: "片段"}]};
  const change = {op: "delete", clipId: "a"};
  assert.equal(editStillApplies(before, {...before, clips: []}, change), false);
  for (const patch of [{uploader: "other"}, {displayName: "其他名称"}, {groupId: "two"}]) {
    const updated = {...before, clips: [{...before.clips[0], ...patch}]};
    assert.equal(editStillApplies(before, updated, change), false);
    assert.equal(editStillApplies(before, updated, {op: "delete_batch", clipIds: ["a"]}), false);
  }
  assert.equal(editStillApplies(before, {arrangementVersion: 4, clips: [{id: "extra"}, ...before.clips]}, change), true);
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

test("flat rooms never infer headings from filenames, upload times or old window metadata", () => {
  const items = [
    {id: "a", uploader: "me", uploadWindow: 123, name: "2026-01-01 00-01-00.mp4"},
    {id: "b", uploader: "me", uploadWindow: 123, autoCut: {startMs: 500000}},
    {id: "c", uploader: "peer", uploadWindow: 321, autoCut: {startMs: 0}},
  ];
  const sections = arrangementSections({clips: items, groups: []});
  assert.equal(sections.length, 1);
  assert(!sections[0].name);
  assert.deepEqual(sections[0].clips, items);
});

test("discovery view uses only the room's single level of sections and leaves manual order and next intact", () => {
  const snapshot = {...state, groupByDiscovery: true, nextClip: "e", discoveryGroups: [
    {discoveredAt: 1798329590000, clipIds: ["a", "c", "d"]},
    {discoveredAt: 1798329730000, clipIds: ["b"]},
    {discoveredAt: 0, clipIds: ["e"]},
  ]};
  const before = structuredClone(snapshot);
  const sections = arrangementSections(snapshot);
  assert.deepEqual(sections.map(s => s.clips.map(c => c.id)), [["a", "c", "d"], ["b"], ["e"]]);
  assert.match(sections[0].name, /第 1 局/);
  assert.match(sections[1].name, /第 2 局/);
  assert.equal(sections[2].name, "手动添加");
  assert.equal(new Set(sections.map(s => s.key)).size, 3);
  assert(sections.every(s => !s.id));
  assert.equal(nextInQueue(snapshot).id, "e");
  assert.deepEqual(snapshot, before);
  assert.deepEqual(arrangementSections({...snapshot, groupByDiscovery: false}).flatMap(s => s.clips), clips);
});

test("grouped keyboard moves respect the visible section without reassigning discovery", () => {
  const state = {clips: ["a","b","c","d"].map(id => ({id})), groups: [], groupByDiscovery: true,
    discoveryGroups: [{clipIds: ["a", "c"]}, {clipIds: ["b", "d"]}]};
  assert.deepEqual(moveOne(state, "a", 1), {op: "move", groupId: "", clipIds: ["a"], beforeId: "d"});
  assert.deepEqual(moveOne(state, "c", -1), {op: "move", groupId: "", clipIds: ["c"], beforeId: "a"});
  assert.equal(moveOne(state, "b", -1), null);
  assert.equal(moveOne(state, "c", 1), null);
  assert.equal(moveOne(state, "a", "b"), null);
});
