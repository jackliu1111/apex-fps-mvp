import assert from "node:assert/strict";
import {test} from "node:test";
import {openAsBlob} from "node:fs";
import {frameRateFromSampleTimes, videoTrackInfo} from "../web/media-preflight.mjs";
import {createPlaybackSync, formatTime} from "../web/playback.mjs";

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
  assert(Math.abs(player.currentTime - 2.05) < 3e-6);
  const target = 2.0666666666666664;
  sync.update({...paused, version: 4, frameVersion: 3, action: "step", mediaTime: target});
  const seekTime = player.currentTime;
  assert(Math.abs(seekTime - target) < 3e-6);
  assert.equal(sync.targetTime(player.duration), target);
  sync.update(playing, {heartbeat: true});
  assert.equal(player.currentTime, seekTime, "stale state must not overwrite the accepted version");
  assert.equal(player.paused, true);
});

test("paused seeks reach the intended frame after the decoder truncates to microseconds", () => {
  const {player, sync, playing} = fixture();
  sync.sourceReady("a");
  let version = 0;
  for (const mediaTime of [0, 1/30, 2/30, 5/30, 62/30, 123/30, player.duration]) {
    const step = {...playing, state: "paused", mediaTime, version: ++version, action: "step"};
    sync.update(step);
    assert.equal(sync.targetTime(player.duration), mediaTime);
    assert(Math.floor(player.currentTime * 1e6) >= Math.round(mediaTime * 1e6));
    assert(player.currentTime - mediaTime < 3e-6);
    if (mediaTime === 0 || mediaTime === player.duration) assert.equal(player.currentTime, mediaTime);
    const seekTime = player.currentTime;
    sync.update({...step, action: "set_rate", playbackRate: 0.5, version: ++version});
    assert.equal(player.currentTime, seekTime, "unrelated actions must preserve the displayed frame");
  }
});

test("preflight reads the video track cadence independently of audio or container duration", async () => {
  for (const path of ["../../tests/fixtures/recordings-v1/B.mp4", "../../site/demo-apex-clip.mp4"]) {
    const file = await openAsBlob(new URL(path, import.meta.url));
    const info = await videoTrackInfo(file, "video/mp4");
    assert.equal(info.frameRate, 30);
    assert.equal(info.h264, true);
  }
});

test("Matroska and WebM use video DefaultDuration and ignore the audio track", async () => {
  // Metadata only. An unknown-length Segment contains audio and video tracks.
  for (const fps of [30, 120, 144]) {
    const duration = Math.round(1e9 / fps);
    const bytes = Uint8Array.of(
      0x18, 0x53, 0x80, 0x67, 0xff, 0x16, 0x54, 0xae, 0x6b, 0x9a,
      0xae, 0x8b, 0x83, 0x81, 2, 0x23, 0xe3, 0x83, 0x84, 0, 255, 0, 0,
      0xae, 0x8b, 0x83, 0x81, 1, 0x23, 0xe3, 0x83, 0x84,
      duration >> 24, duration >> 16, duration >> 8, duration,
    );
    for (const type of ["video/webm", "video/x-matroska"]) {
      const {frameRate} = await videoTrackInfo(new Blob([bytes]), type);
      assert(Math.abs(frameRate - fps) < 0.001);
    }
    const truncated = await videoTrackInfo(new Blob([bytes.slice(0, -1)]), "video/x-matroska");
    assert.equal(truncated.frameRate, undefined);
  }
});

test("MP4 time runs weight variable frame durations by their sample counts", () => {
  // stts metadata only: three 20 ms frames, then one 40 ms frame.
  const runs = new DataView(new ArrayBuffer(24));
  runs.setUint32(4, 2);
  runs.setUint32(8, 3);
  runs.setUint32(12, 20);
  runs.setUint32(16, 1);
  runs.setUint32(20, 40);
  assert.equal(frameRateFromSampleTimes(1000, runs), 40);
  assert.equal(frameRateFromSampleTimes(0, runs), undefined);
  assert.equal(frameRateFromSampleTimes(1000, new DataView(runs.buffer, 0, 23)), undefined);
  runs.setUint32(20, 0);
  assert.equal(frameRateFromSampleTimes(1000, runs), undefined);
});

test("unreadable timing metadata preserves the legacy fallback", async () => {
  for (const type of ["video/mp4", "video/webm", "video/x-matroska"]) {
    const info = await videoTrackInfo(new Blob([new Uint8Array(22)]), type);
    assert.equal(info.frameRate, undefined);
  }
});

test("precision tools distinguish consecutive 144 fps frames and carry rounded minutes", () => {
  assert.equal(formatTime(1 / 144, true), "0:00.007");
  assert.equal(formatTime(2 / 144, true), "0:00.014");
  assert.equal(formatTime(59.9999, true), "1:00.000");
  assert.equal(formatTime(1 / 144), "0:00.00");
});
