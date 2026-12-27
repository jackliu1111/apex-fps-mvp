import assert from "node:assert/strict";
import {test} from "node:test";
import {localChecks, needsCopy, recoveryOrder} from "../web/recovery.mjs";
import {readSavedFile} from "../web/handle-store.mjs";

test("a stalled file permission or metadata read yields to reselection without permission prompts", async () => {
  const silent = () => new Promise(() => {});
  let requests = 0;
  const ask = () => { requests++; };
  const permission = {queryPermission: silent, requestPermission: ask};
  const metadata = {queryPermission: async () => "granted", requestPermission: ask, getFile: silent};
  for (const handle of [permission, metadata]) assert.deepEqual(await readSavedFile(handle, {timeoutMs: 10}), {});
  assert.equal(requests, 0);
});

test("only a user gesture requests a saved file, without waiting for a second permission query", async () => {
  let requests = 0;
  const file = {name: "B.mp4"};
  const handle = {
    queryPermission: async () => "prompt",
    requestPermission: async () => { requests++; return "granted"; },
    getFile: async () => file,
  };
  assert.deepEqual(await readSavedFile(handle), {needsPermission: true});
  assert.equal(requests, 0);
  handle.queryPermission = () => assert.fail("a passive check would lose the user gesture");
  assert.deepEqual(await readSavedFile(handle, {prompt: true}), {file});
  assert.equal(requests, 1);
});

test("restore only when a live viewer is missing an interrupted or purged clip", () => {
  const clip = {progress: {a: 1, b: 0.7}};
  const viewers = [{id: "a"}, {id: "b"}];
  assert.ok(!needsCopy(clip, viewers));
  for (const reason of ["interrupted", "cloudPurged"]) {
    const broken = {...clip, [reason]: true};
    assert.ok(needsCopy(broken, viewers));
    assert.ok(!needsCopy(broken, [viewers[0]]));
  }
});

test("checking the current clip and pinned next clip first leaves the shared queue untouched", () => {
  const clips = ["a", "b", "c", "d"].map(id => ({id}));
  const ordered = recoveryOrder(clips, "c", "d");
  assert.deepEqual(ordered.map(c => c.id), ["c", "d", "a", "b"]);
  assert.deepEqual(clips.map(c => c.id), ["a", "b", "c", "d"]);
});

test("a changed selection gets the next free check even if a previous file failed", async () => {
  let active = "a";
  const queue = localChecks(() => active);
  const checking = [];
  const tasks = ["a", "b", "c", "d"].map(id => queue(id, async () => {
    checking.push(id);
    if (id === "a") throw new Error("missing file");
    return id;
  }));
  assert.deepEqual(checking, ["a", "b"]);
  active = "d";
  const results = await Promise.allSettled(tasks);
  assert.equal(results[0].status, "rejected");
  assert.deepEqual(checking, ["a", "b", "d", "c"]);
  assert.equal(results[3].value, "d");
});
