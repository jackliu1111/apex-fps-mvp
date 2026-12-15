import assert from "node:assert/strict";
import {test} from "node:test";
import {createLaserSender, createLaserState} from "../web/laser.mjs";

test("laser trails retain member colors, taper over lifetime, and expire cleanly within 500-800ms", () => {
  const state = createLaserState();
  const host = {id: "m1", color: "#f47e65", name: "Host", local: true};
  const guest = {id: "m2", color: "#6ec8dd", name: "Guest", local: false};

  state.addPoint(host, 0.2, 0.3, 1000);
  state.addPoint(host, 0.4, 0.5, 1100);
  state.addPoint(guest, 0.8, 0.2, 1050);

  const mid = state.snapshot(1200);
  assert.equal(mid.length, 2);
  const hostTrail = mid.find(t => t.id === "m1");
  const guestTrail = mid.find(t => t.id === "m2");
  assert.equal(hostTrail.color, "#f47e65");
  assert.equal(guestTrail.color, "#6ec8dd");
  assert.equal(guestTrail.name, "Guest");
  assert.equal(hostTrail.points.length, 2);
  assert(hostTrail.points[1].life > hostTrail.points[0].life, "newer trail points must have higher life");
  assert.equal(hostTrail.head.alpha, 1, "head dot stays full brightness during brief hold");

  // Stationary head dot begins fading past hold window and vanishes completely by ~650ms.
  const fading = state.snapshot(1500);
  const fadingHost = fading.find(t => t.id === "m1");
  assert(fadingHost.head && fadingHost.head.alpha > 0 && fadingHost.head.alpha < 1,
    "stationary head dot must fade smoothly before TTL");

  // Past 650ms after latest point (1100 + 650 = 1750): everything is expired -> 0 active trails.
  assert.deepEqual(state.snapshot(1760), []);
  assert.equal(state.hasActive(1760), false);
});

test("laser end fades head quickly and re-entry starts a fresh segment without a teleport line", () => {
  const state = createLaserState();
  const member = {id: "m2", color: "#6ec8dd", name: "Guest", local: false};

  state.addPoint(member, 0.1, 0.1, 1000);
  state.addPoint(member, 0.2, 0.2, 1050);
  state.endMember("m2", 1060);

  // Immediately after end, head fades faster than stationary hold, and vanishes after endFadeMs.
  const early = state.snapshot(1200)[0];
  assert(early.head && early.head.alpha > 0 && early.head.alpha < 1);
  const afterEndFade = state.snapshot(1380)[0];
  assert.equal(afterEndFade.head, null, "head dot must finish fading within endFadeMs");
  assert(afterEndFade.points.length > 0, "tail continues smooth fade-out until TTL");

  // Re-entering at the opposite corner while the old tail is still fading marks a segment gap.
  state.addPoint(member, 0.9, 0.85, 1400);
  const reentered = state.snapshot(1410)[0];
  const latest = reentered.points.at(-1);
  assert.equal(latest.x, 0.9);
  assert.equal(latest.y, 0.85);
  assert.equal(latest.gap, true, "re-entry after end must not draw a connecting stroke from old tail");
  assert.equal(reentered.head.alpha, 1);
});

test("laser state breaks trails across time pauses, ignores invalid coords, prunes offline peers and clears on clip change", () => {
  const state = createLaserState();
  const host = {id: "m1", color: "#f47e65", name: "Host", local: true};
  const guest = {id: "m2", color: "#6ec8dd", name: "Guest", local: false};

  // Invalid coordinates are ignored.
  state.addPoint(guest, -0.1, 0.5, 1000);
  state.addPoint(guest, 1.1, 0.5, 1000);
  state.addPoint(guest, Number.NaN, 0.5, 1000);
  assert.equal(state.hasActive(1000), false);

  state.addPoint(host, 0.5, 0.5, 1000);
  state.addPoint(guest, 0.3, 0.3, 1000);
  // Gap > 220ms creates a segment break so moving after pausing doesn't jump-connect.
  state.addPoint(guest, 0.7, 0.7, 1300);
  const guestTrail = state.snapshot(1310).find(t => t.id === "m2");
  assert.equal(guestTrail.points.at(-1).gap, true);

  // Offline remote member fades out while local member remains unaffected.
  state.pruneMembers(new Set(["m1"]), 1320);
  assert.equal(state.snapshot(1650).find(t => t.id === "m2")?.head ?? null, null);

  // Clip change clears all active trails immediately.
  state.clear();
  assert.deepEqual(state.snapshot(1330), []);
});

test("laser sender throttles at 30-60Hz with trailing flush, deduplicates micro-jitter, and sends idempotent laser_end", () => {
  let clock = 1000;
  let scheduled = null;
  const sent = [];
  const sender = createLaserSender({
    send: msg => sent.push(msg),
    intervalMs: 22,
    minDelta: 0.002,
    now: () => clock,
    setTimer(fn, delay) {
      const id = {fn, delay, cleared: false};
      scheduled = id;
      return id;
    },
    clearTimer(id) {
      if (id) id.cleared = true;
      if (scheduled === id) scheduled = null;
    },
  });

  // First point emits immediately (leading edge).
  sender.move("clip1", {x: 0.2, y: 0.3});
  assert.deepEqual(sent, [{type: "laser_move", clipId: "clip1", x: 0.2, y: 0.3}]);

  // Micro-jitter below minDelta is deduplicated during active movement.
  clock = 1050;
  sender.move("clip1", {x: 0.2005, y: 0.3005});
  assert.equal(sent.length, 1);

  // Clicking or nudging the same spot again after the hold window re-emits so peers wake up too.
  clock = 1250;
  sender.move("clip1", {x: 0.2005, y: 0.3005});
  assert.equal(sent.length, 2);

  // Rapid burst within 22ms schedules one trailing flush of the latest position.
  clock = 1280;
  sender.move("clip1", {x: 0.3, y: 0.4}); // >22ms since 1250 -> leading edge emits!
  assert.equal(sent.length, 3);

  clock = 1285;
  sender.move("clip1", {x: 0.35, y: 0.42}); // within 22ms -> queued
  clock = 1293;
  sender.move("clip1", {x: 0.41, y: 0.49}); // replaces queued trailing point
  assert.equal(sent.length, 3);
  assert(scheduled && scheduled.delay === 17, `expected 17ms remaining delay, got ${scheduled?.delay}`);

  // Firing trailing timer flushes only the latest point (0.41, 0.49).
  clock = 1302;
  scheduled.fn();
  assert.deepEqual(sent.at(-1), {type: "laser_move", clipId: "clip1", x: 0.41, y: 0.49});

  // Ending cancels pending timer, flushes the final queued endpoint, and sends laser_end once.
  clock = 1310;
  sender.move("clip1", {x: 0.5, y: 0.5}); // queued
  assert(scheduled !== null);
  sender.end();
  assert.equal(scheduled, null, "end() must cancel pending move timer");
  assert.deepEqual(sent.slice(-2), [
    {type: "laser_move", clipId: "clip1", x: 0.5, y: 0.5},
    {type: "laser_end", clipId: "clip1"},
  ]);

  // Duplicate end() is a no-op.
  const countAfterEnd = sent.length;
  sender.end();
  assert.equal(sent.length, countAfterEnd);

  // Reset on clip change cancels pending timer without emitting stale laser_end.
  clock = 1400;
  sender.move("clip1", {x: 0.1, y: 0.1});
  clock = 1405;
  sender.move("clip1", {x: 0.2, y: 0.2});
  const countBeforeReset = sent.length;
  sender.reset();
  assert.equal(scheduled, null);
  assert.equal(sent.length, countBeforeReset);
});
