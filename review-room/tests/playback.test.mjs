import assert from "node:assert/strict";
import {test} from "node:test";
import {createPlaybackSync, frameStepTarget} from "../web/playback.mjs";

function fixture() {
  let now = 1100;
  const player = {
    paused: true, currentTime: 0, duration: 10, playbackRate: 1,
    play() { this.paused = false; return Promise.resolve(); },
    pause() { this.paused = true; },
  };
  const sync = createPlaybackSync({player, now: () => now, onPlayError: assert.fail});
  const playing = {
    clipId: "a", state: "playing", mediaTime: 2, playbackRate: 1,
    serverTime: 5050, version: 1, frameVersion: 1, action: "force_play",
  };
  return {player, sync, playing, fastForward: ms => { now += ms; }};
}

test("a lagging participant with an empty player chases the server time when media arrives", () => {
  const {player, sync, playing, fastForward} = fixture();
  sync.update(playing);
  // A 100 ms round trip with the server 4 s ahead.
  sync.calibrate({clientTime: 1000, serverTime: 5050});
  assert.equal(player.currentTime, 0);
  assert.equal(player.paused, true);

  // A slower clock sample must not override the nearest midpoint estimate.
  fastForward(300);
  sync.calibrate({clientTime: 1000, serverTime: 10050});
  fastForward(650);
  sync.sourceReady("a");
  assert.equal(player.currentTime, 3);
  assert.equal(player.paused, false);
});

test("heartbeats ignore small drift, nudge moderate drift both ways and seek large drift", () => {
  const {player, sync, playing} = fixture();
  sync.update(playing);
  sync.calibrate({clientTime: 1000, serverTime: 5050});
  sync.sourceReady("a");
  assert.equal(player.currentTime, 2.05);
  player.currentTime = 2;
  sync.update(playing, {heartbeat: true});
  assert.equal(player.currentTime, 2);
  assert.equal(player.playbackRate, 1);

  player.currentTime = 1.85;
  sync.update(playing, {heartbeat: true});
  assert.equal(player.currentTime, 1.85);
  assert.equal(player.playbackRate, 1.05);
  player.currentTime = 2.3;
  sync.update(playing, {heartbeat: true});
  assert.equal(player.currentTime, 2.3);
  assert.equal(player.playbackRate, 0.95);
  player.currentTime = 1.4;
  sync.update(playing, {heartbeat: true});
  assert.equal(player.currentTime, 2.05);
  assert.equal(player.playbackRate, 1);
});

test("seeks and paused frame steps take effect even below the drift threshold", () => {
  const {player, sync, playing} = fixture();
  sync.update(playing);
  sync.calibrate({clientTime: 1000, serverTime: 5050});
  sync.sourceReady("a");
  sync.update({...playing, version: 2, frameVersion: 2, action: "seek", mediaTime: 2.01});
  assert(Math.abs(player.currentTime - 2.06) < 1e-10);
  const paused = {...playing, version: 3, state: "paused", mediaTime: 2.05, action: "pause"};
  sync.update(paused);
  assert.equal(player.paused, true);
  assert.equal(player.currentTime, 2.05);
  const target = frameStepTarget(2.05, 1, 10);
  assert(Math.abs(target - 2.0666666666666664) < 1e-10);
  assert.equal(frameStepTarget(0, -1, 10), 0);
  assert.equal(frameStepTarget(10, 1, 10), 10);
  sync.update({...paused, version: 4, frameVersion: 3, action: "step", mediaTime: target});
  assert.equal(player.currentTime, target);
  sync.update(playing, {heartbeat: true});
  assert.equal(player.currentTime, target, "stale state must not overwrite the accepted version");
  assert.equal(player.paused, true);
});
