import assert from "node:assert/strict";
import {test} from "node:test";
import {updatePlan, canResume, resumeMessage} from "../web/room-updates.mjs";

const first = {web: "A", service: "service-A", protocol: "1"};
const latest = {web: "B", service: "service-B", protocol: "1"};
const view = {room: "r", member: "a", target: "B", expires: 40, clip: "c", time: 18, rate: 1.5};
const paused = {clipId: "c", mediaTime: 18, playbackRate: 1.5, state: "paused"};

test("distinguish an old webpage from a room pinned to a previous server", () => {
  assert.equal(updatePlan("A", first, first).kind, "current");
  assert.equal(updatePlan("A", latest, first).kind, "available");
  assert.equal(updatePlan("B", latest, first).kind, "pinned");
  assert.equal(updatePlan("B", latest, latest).kind, "current");
  assert.equal(updatePlan("", latest, latest).kind, "unknown");
  assert.equal(updatePlan("A", null, first).kind, "unknown");
  assert.equal(updatePlan("A", latest, undefined).kind, "unknown");
  assert.equal(updatePlan("A", {...latest, protocol: "2"}, first).kind, "incompatible");
});

test("while playing, sharing, or holding private work an update is deferred", () => {
  for (const reason of ["正在播放", "正在传片", "选片未确认"]) {
    assert.deepEqual(updatePlan("A", latest, first, reason), {kind: "busy", message: reason});
  }
});

test("only the original recently authenticated seat can resume its local queue view", () => {
  const session = {room: "r", member: "a"};
  assert.ok(canResume(view, session, 20));
  assert.ok(!canResume(view, session, 41));
  assert.ok(!canResume(view, {...session, member: "b"}, 20));
  assert.ok(!canResume(view, {...session, room: "s"}, 20));
  assert.ok(!canResume(null, session, 20));
});

test("a stale page or a teammate's newer playback never gets a false success message", () => {
  assert.match(resumeMessage(view, "A", paused), /未加载/);
  assert.match(resumeMessage(view, "B", paused), /进度已保留/);
  assert.match(resumeMessage(view, "B", {...paused, clipId: "d"}), /跟随/);
  assert.match(resumeMessage(view, "B", {...paused, mediaTime: 30}), /跟随/);
  assert.match(resumeMessage(view, "B", {...paused, playbackRate: 1}), /跟随/);
  assert.match(resumeMessage({...view, watching: true}, "B", paused), /恢复监听.*开启/);
  assert.doesNotMatch(resumeMessage(view, "B", paused), /恢复监听/);
});
