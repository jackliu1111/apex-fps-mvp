import {test} from "node:test";
import assert from "node:assert/strict";
import {stageSelection} from "../web/manual-cut-staging.mjs";

test("an oversized selection is discarded before registration, a smaller edit gets a fresh operation", async () => {
  const removed = [];
  const directory = {async removeEntry(name) { removed.push(name); }};
  const artifact = {size: 2_000_000_001, fileHandle: {name: "selection.mp4"}};
  await assert.rejects(stageSelection(directory, artifact), {code: "clip_too_large"});
  assert.deepEqual(removed, ["selection.mp4"]);
  const edited = {...artifact, size: 2_000_000_000};
  const stored = await stageSelection(directory, edited);
  assert.ok(stored.operationId);
  assert.equal(stored.artifact, edited);
  assert.equal(removed.length, 1);
});
