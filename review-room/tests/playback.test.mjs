import assert from "node:assert/strict";
import {test} from "node:test";
import {openAsBlob} from "node:fs";
import {frameRateFromSampleTimes, videoTrackInfo} from "../web/media-preflight.mjs";
import {createPlaybackSync, formatTime} from "../web/playback.mjs";
import {mountFilmstrip} from "../web/filmstrip.mjs";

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

function trackedFixture({quantize = v => v, onPlayError = assert.fail} = {}) {
  let now = 1100;
  let currentTime = 0;
  const seeks = [];
  let playCalls = 0;
  const player = {
    paused: true,
    seeking: false,
    duration: 10,
    playbackRate: 1,
    get currentTime() { return currentTime; },
    set currentTime(value) {
      seeks.push(value);
      currentTime = quantize(value);
    },
    play() {
      playCalls++;
      this.paused = false;
      return Promise.resolve();
    },
    pause() { this.paused = true; },
  };
  const sync = createPlaybackSync({player, now: () => now, onPlayError});
  const playing = {
    clipId: "a", state: "playing", mediaTime: 2, playbackRate: 1,
    serverTime: 5050, version: 1, frameVersion: 1, action: "force_play",
  };
  return {
    player, sync, playing, seeks,
    setCurrentTimeRaw(v) { currentTime = v; },
    get playCalls() { return playCalls; },
    fastForward: ms => { now += ms; },
  };
}

function afterSlowSeek(playbackRate = 1) {
  const clock = trackedFixture();
  const {sync, player, playing, seeks, fastForward, setCurrentTimeRaw} = clock;
  player.duration = 40;
  Object.assign(playing, {serverTime: 1100, mediaTime: 0.5627, playbackRate});
  sync.calibrate({clientTime: 1100, serverTime: 1100});
  sync.update(playing);
  sync.sourceReady("a");
  seeks.length = 0;
  function heartbeat(lag, ms = 3000) {
    fastForward(ms);
    setCurrentTimeRaw(sync.targetTime(player.duration) - lag);
    sync.update(playing, {heartbeat: true});
  }
  heartbeat(2.218 * playbackRate);
  assert.deepEqual(seeks, [0.5627 + 3 * playbackRate]);
  seeks.length = 0;
  return {...clock, heartbeat};
}

test("after a slow 4K jump the decoder can catch up without seeking again on each heartbeat", () => {
  const {heartbeat, sync, player, seeks} = afterSlowSeek();
  let lag = 0.622;
  for (let i = 0; i < 4; i++) {
    heartbeat(lag);
    assert.deepEqual(seeks, []);
    assert.equal(player.playbackRate, 1.05);
    lag -= 3 * (player.playbackRate - 1);
  }
  heartbeat(lag);
  assert.ok(Math.abs(sync.targetTime(player.duration) - player.currentTime) < 0.023);
  assert.deepEqual(seeks, []);
  assert.equal(player.playbackRate, 1);
});

test("time spent decoding does not use up the three opportunities to play faster", () => {
  for (const [rate, cost] of [[1, 0.761], [1, 0.78], [2, 0.622]]) {
    const {heartbeat, player, seeks} = afterSlowSeek(rate);
    let lag = cost * rate;
    while (lag > 0.12) {
      heartbeat(lag);
      assert.deepEqual(seeks, []);
      assert.equal(player.playbackRate, rate * 1.05);
      lag -= 3 * (player.playbackRate - rate);
    }
    heartbeat(lag);
    assert.deepEqual(seeks, []);
    assert.equal(player.playbackRate, rate);
  }
});

test("a clock sample and a heartbeat can observe the same frame after a slow jump", () => {
  const {sync, player, fastForward, setCurrentTimeRaw, seeks, heartbeat} = afterSlowSeek();
  fastForward(3000);
  setCurrentTimeRaw(sync.targetTime(player.duration) - 0.622);
  sync.resetClockSamples();
  sync.calibrate({clientTime: 7100, serverTime: 7100});
  assert.equal(player.playbackRate, 1.05);
  heartbeat(0.622, 0);
  assert.deepEqual(seeks, []);
  assert.equal(player.playbackRate, 1.05);
  heartbeat(0.622);
  assert.deepEqual(seeks, [sync.targetTime(player.duration)]);
});

test("a stalled, leading or still drifting player returns to precise correction", () => {
  for (const lags of [[3], [-0.6], [0.9], [0.622, 0.622], [0.761, 0.71], [0.622, 0.472, 0.41, 0.405]]) {
    const {heartbeat, sync, player, seeks} = afterSlowSeek();
    for (const lag of lags) heartbeat(lag);
    assert.deepEqual(seeks, [sync.targetTime(player.duration)]);
    assert.equal(player.playbackRate, 1);
  }
  const slow = afterSlowSeek(0.5);
  slow.heartbeat(0.65);
  assert.deepEqual(slow.seeks, [slow.sync.targetTime(slow.player.duration)]);
});

test("heartbeats can wait up to nine seconds for an in-flight correction but a new seek cannot wait", () => {
  for (const interrupt of [true, false]) {
    const {player, sync, playing, seeks, fastForward} = afterSlowSeek();
    player.seeking = true;
    for (let i = 0; i < 2; i++) {
      fastForward(3000);
      sync.update(playing, {heartbeat: true});
      assert.deepEqual(seeks, []);
    }
    if (interrupt) {
      sync.update({...playing, version: 2, action: "seek", serverTime: 10100, mediaTime: 1});
      assert.deepEqual(seeks, [1]);
    } else {
      fastForward(3000);
      sync.update(playing, {heartbeat: true});
      assert.deepEqual(seeks, [sync.targetTime(player.duration)]);
    }
  }
});

test("a new seek, pause or rate change overrides recovery from a slow jump", () => {
  for (const action of ["seek", "pause", "set_rate"]) {
    const {sync, player, playing, heartbeat, seeks} = afterSlowSeek();
    heartbeat(0.622);
    const mediaTime = player.currentTime + (action === "set_rate" ? 0.5 : 0.01);
    const paused = action === "pause";
    sync.update({...playing, version: 2, action, mediaTime, serverTime: 7100,
      state: paused ? "paused" : "playing", playbackRate: action === "set_rate" ? 1.5 : 1});
    assert.deepEqual(seeks, [paused ? mediaTime + 0.000002 : mediaTime]);
    assert.equal(player.paused, paused);
    assert.equal(player.playbackRate, action === "set_rate" ? 1.5 : 1);
  }
});

test("initiator local pause freezes immediately, ignores in-flight heartbeats, and skips seek on matching echo", () => {
  const f = trackedFixture();
  f.sync.update(f.playing);
  f.sync.calibrate({clientTime: 1000, serverTime: 5050});
  f.sync.sourceReady("a");
  assert.equal(f.player.paused, false);

  f.setCurrentTimeRaw(2.134567);
  f.seeks.length = 0;
  const playsBefore = f.playCalls;

  const payload = f.sync.pauseLocally();
  assert.equal(f.player.paused, true);
  assert.equal(f.sync.pausePending, true);
  assert.deepEqual(payload, {mediaTime: 2.134567, frameVersion: 1});
  assert.equal(f.sync.targetTime(f.player.duration), 2.134567);
  assert.equal(f.seeks.length, 0);

  // In-flight playing heartbeat and improved clock sample during RTT must not unpause or seek.
  f.fastForward(60);
  f.sync.update(f.playing, {heartbeat: true});
  f.sync.calibrate({clientTime: 1140, serverTime: 5150});
  assert.equal(f.player.paused, true);
  assert.equal(f.playCalls, playsBefore);
  assert.equal(f.seeks.length, 0);

  // Matching pause echo from server resolves pending pause with zero seeks.
  const echoed = {...f.playing, version: 2, state: "paused", mediaTime: 2.134567, action: "pause"};
  f.sync.update(echoed);
  assert.equal(f.sync.pausePending, false);
  assert.equal(f.player.paused, true);
  assert.equal(f.player.currentTime, 2.134567);
  assert.equal(f.seeks.length, 0);

  // Frame stepping after local pause still seeks cleanly by one frame.
  const stepped = 2.134567 + 1 / 30;
  f.sync.update({...echoed, version: 3, frameVersion: 2, action: "step", mediaTime: stepped});
  assert.equal(f.seeks.length, 1);
  assert(Math.abs(f.player.currentTime - stepped) < 3e-6);
});

test("initiator local pause converges via seek if server settles on a different frame, and peers converge on pause", () => {
  const initiator = trackedFixture();
  initiator.sync.update(initiator.playing);
  initiator.sync.calibrate({clientTime: 1000, serverTime: 5050});
  initiator.sync.sourceReady("a");
  initiator.setCurrentTimeRaw(2.134567);
  initiator.seeks.length = 0;

  initiator.sync.pauseLocally();
  const winner = {...initiator.playing, version: 2, state: "paused", mediaTime: 2.08, action: "pause"};
  initiator.sync.update(winner);
  assert.equal(initiator.sync.pausePending, false);
  assert.equal(initiator.seeks.length, 1);
  assert(Math.abs(initiator.player.currentTime - 2.08) < 3e-6);

  // A subsequent redundant pause snapshot at the same settled frame does not seek again.
  initiator.sync.update({...winner, version: 3, action: "pause"});
  assert.equal(initiator.seeks.length, 1);

  // A peer playing slightly ahead converges directly to the authoritative paused frame.
  const peer = trackedFixture();
  peer.sync.update(peer.playing);
  peer.sync.calibrate({clientTime: 1000, serverTime: 5050});
  peer.sync.sourceReady("a");
  peer.setCurrentTimeRaw(2.22);
  peer.seeks.length = 0;
  peer.sync.update(winner);
  assert.equal(peer.player.paused, true);
  assert.equal(peer.seeks.length, 1);
  assert(Math.abs(peer.player.currentTime - 2.08) < 3e-6);
});

test("local pause omits mediaTime when media is unready, seeking, or autoplay-blocked", async () => {
  // Unready player (before sourceReady)
  const unready = trackedFixture();
  unready.sync.update(unready.playing);
  assert.deepEqual(unready.sync.pauseLocally(), {});

  // Actively seeking player
  const seeking = trackedFixture();
  seeking.sync.update(seeking.playing);
  seeking.sync.calibrate({clientTime: 1000, serverTime: 5050});
  seeking.sync.sourceReady("a");
  seeking.player.seeking = true;
  assert.deepEqual(seeking.sync.pauseLocally(), {});
  assert.equal(seeking.player.paused, true);

  // Autoplay-blocked player (play rejected)
  let blockedErrors = 0;
  const blocked = trackedFixture({onPlayError: () => { blockedErrors++; }});
  blocked.player.play = () => Promise.reject(Object.assign(new Error("blocked"), {name: "NotAllowedError"}));
  blocked.sync.update(blocked.playing);
  blocked.sync.calibrate({clientTime: 1000, serverTime: 5050});
  blocked.sync.sourceReady("a");
  await Promise.resolve();
  assert.equal(blockedErrors, 1);
  assert.deepEqual(blocked.sync.pauseLocally(), {});
});

test("paused heartbeats, clock calibrations, and rate changes do not re-seek even when decoder quantizes currentTime", () => {
  // Simulate a decoder that quantizes currentTime to 10us boundaries (> MICROSECOND).
  const f = trackedFixture({quantize: v => Math.floor(v * 1e5) / 1e5});
  f.sync.calibrate({clientTime: 1000, serverTime: 5050});
  f.sync.sourceReady("a");

  const paused = {...f.playing, version: 2, state: "paused", mediaTime: 2 / 30, action: "pause"};
  f.sync.update(paused);
  assert.equal(f.seeks.length, 1);
  const settledTime = f.player.currentTime;

  // Periodic heartbeats, lower-RTT clock calibrations, and rate changes must be strict seek no-ops.
  f.fastForward(3000);
  f.sync.update(paused, {heartbeat: true});
  f.fastForward(3000);
  f.sync.update(paused, {heartbeat: true});
  f.sync.calibrate({clientTime: 7090, serverTime: 11095});
  f.sync.update({...paused, version: 3, action: "set_rate", playbackRate: 0.5});
  assert.equal(f.seeks.length, 1);
  assert.equal(f.player.currentTime, settledTime);
  assert.equal(f.player.playbackRate, 0.5);

  // Also verify no re-seek on heartbeats right after an initiator local pause (no +2us offset).
  f.sync.update({...paused, version: 4, state: "playing", mediaTime: 1, action: "play"});
  f.setCurrentTimeRaw(1.5);
  f.seeks.length = 0;
  f.sync.pauseLocally();
  const echoed = {...paused, version: 5, state: "paused", mediaTime: 1.5, action: "pause"};
  f.sync.update(echoed);
  f.sync.update(echoed, {heartbeat: true});
  f.sync.update({...echoed, version: 6, action: "set_rate", playbackRate: 1});
  assert.equal(f.seeks.length, 0);
  assert.equal(f.player.currentTime, 1.5);

  // Explicit step and seek still take effect.
  f.sync.update({...echoed, version: 7, frameVersion: 3, action: "step", mediaTime: 1.5 + 1 / 30});
  assert.equal(f.seeks.length, 1);
  f.sync.update({...echoed, version: 8, frameVersion: 4, action: "seek", mediaTime: 3.0});
  assert.equal(f.seeks.length, 2);
});

function filmstripFixture() {
  const player = new EventTarget();
  player.src = "blob:https://example.test/clip-1";
  player.hidden = false;
  player.seeking = false;

  const children = [];
  const strip = {
    hidden: true,
    get childElementCount() { return children.length; },
    append(node) { children.push(node); },
    replaceChildren() { children.length = 0; },
  };
  const status = {textContent: ""};

  let nextTimerId = 1;
  const timers = new Map();
  const yields = [];
  const videos = [];

  const frames = mountFilmstrip(player, {
    strip,
    status,
    settleDelayMs: 180,
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      timers.set(id, {fn, ms});
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    yieldFrame(fn) {
      const entry = {fn, cancelled: false};
      yields.push(entry);
      return () => { entry.cancelled = true; };
    },
    createElement(tag) {
      if (tag === "video") {
        const seeks = [];
        const video = {
          muted: false,
          preload: "",
          duration: 14,
          videoWidth: 1920,
          videoHeight: 1080,
          _src: "",
          loaded: false,
          seeks,
          get src() { return this._src; },
          set src(value) { this._src = value; },
          get currentTime() { return seeks.at(-1) ?? 0; },
          set currentTime(value) { seeks.push(value); },
          removeAttribute(attr) { if (attr === "src") this._src = ""; },
          load() { this.loaded = true; },
        };
        videos.push(video);
        return video;
      }
      if (tag === "canvas") {
        return {
          width: 0,
          height: 0,
          getContext() { return {drawImage() {}}; },
        };
      }
      throw new Error("unexpected tag " + tag);
    },
  });

  function flushTimers(msFilter) {
    for (const [id, entry] of [...timers]) {
      if (msFilter === undefined || entry.ms === msFilter) {
        timers.delete(id);
        entry.fn();
      }
    }
  }
  function flushYields() {
    while (yields.length) {
      const entry = yields.shift();
      if (!entry.cancelled) entry.fn();
    }
  }
  return {player, strip, children, status, frames, videos, timers, yields, flushTimers, flushYields};
}

test("filmstrip defers hidden decoder past pause settle and cancels cleanly if playback resumes", () => {
  const f = filmstripFixture();
  f.frames.update(true, false);
  assert.equal(f.videos.length, 0, "must not spawn hidden decoder synchronously on pause");

  // Repeated paused updates (e.g. heartbeats) must not reset or duplicate the pending start.
  const timerCount = f.timers.size;
  f.frames.update(true, false);
  assert.equal(f.timers.size, timerCount);
  assert.equal(f.videos.length, 0);

  // Resuming playback before the settle window cancels extraction with zero decoder allocations.
  f.frames.update(true, true);
  f.flushTimers();
  assert.equal(f.videos.length, 0);
  assert.equal(f.status.textContent, "暂停后加载缩略图");
});

test("filmstrip waits for main player seeked, uses metadata preload, yields between frames, and defers during steps", () => {
  const f = filmstripFixture();
  f.player.seeking = true;
  f.frames.update(true, false);
  f.flushTimers();
  assert.equal(f.videos.length, 0, "must wait while main player is still seeking on pause");

  // Main player finishes its pause seek; after settle delay, hidden decoder starts with metadata preload.
  f.player.seeking = false;
  f.player.dispatchEvent(new Event("seeked"));
  assert.equal(f.videos.length, 0, "must still wait settle delay after main seeked");
  f.flushTimers(180);
  assert.equal(f.videos.length, 1);
  const hv = f.videos[0];
  assert.equal(hv.preload, "metadata");
  assert.equal(hv.src, f.player.src);

  // Metadata loads -> first frame seek starts; onseeked yields before requesting frame 2.
  hv.onloadedmetadata();
  assert.equal(hv.seeks.length, 1);
  hv.onseeked();
  assert.equal(f.children.length, 1);
  assert.equal(hv.seeks.length, 1, "must yield before starting the next hidden seek");

  // Main player starts a frame step while hidden video is yielding -> hidden seek must wait until seeked.
  f.player.seeking = true;
  f.player.dispatchEvent(new Event("seeking"));
  f.flushYields();
  assert.equal(hv.seeks.length, 1, "must defer hidden seek while main player is stepping");

  f.player.seeking = false;
  f.player.dispatchEvent(new Event("seeked"));
  f.flushYields();
  assert.equal(hv.seeks.length, 2);

  // Finish remaining frames cleanly and verify decoder cleanup.
  while (f.children.length < 14) {
    hv.onseeked();
    f.flushYields();
  }
  assert.equal(f.children.length, 14);
  assert.equal(f.status.textContent, "");
  assert.equal(hv.src, "");
  assert.equal(hv.loaded, true);
});
