export function formatTime(value, precise = false) {
  const units = precise ? 1000 : 100;
  const ticks = precise ? Math.round(value * units) : Math.floor(value * units);
  const minutes = Math.floor(ticks / (60 * units));
  const seconds = ((ticks % (60 * units)) / units).toFixed(precise ? 3 : 2);
  return minutes + ":" + seconds.padStart(precise ? 6 : 5, "0");
}

const SOFT_DRIFT = 0.12;
const HARD_DRIFT = 0.4;
const RATE_ADJUSTMENT = 0.05;
const MICROSECOND = 1e-6;

function clampTime(time, duration) {
  return Math.max(0, Math.min(time, duration));
}

export function createPlaybackSync({player, now, onPlayError}) {
  let state, sourceId, offset;
  let bestRTT = Infinity;
  let needsInitialSeek = true;
  let lastAppliedVersion = -1;
  let playBlocked = false;

  function targetTime(duration) {
    if (!state) return 0;
    const elapsed = state.state === "playing" && offset !== undefined
      ? Math.max(0, now() + offset - state.serverTime) / 1000
      : 0;
    return clampTime(state.mediaTime + elapsed * state.playbackRate, duration);
  }

  function apply() {
    if (!sourceId || sourceId !== state?.clipId || !Number.isFinite(player.duration)) return;
    const playing = state.state === "playing";
    if (playing && offset === undefined) return;

    // Chromium truncates seek times to microseconds. At 2/30 s it can display
    // the previous frame. Seek just inside the frame without changing the
    // shared clock or accumulating an offset on subsequent steps.
    const position = targetTime(player.duration);
    const target = !playing && position > 0
      ? Math.min(player.duration, position + 2 * MICROSECOND)
      : position;
    const delta = target - player.currentTime;
    const drift = Math.abs(delta);
    const newSeek = state.version !== lastAppliedVersion && state.action === "seek";
    const precise = needsInitialSeek || newSeek || !playing || drift > HARD_DRIFT;
    const rate = !precise && drift >= SOFT_DRIFT
      ? state.playbackRate * (1 + Math.sign(delta) * RATE_ADJUSTMENT)
      : state.playbackRate;

    if (!playing || target >= player.duration) player.pause();
    if (precise && drift > MICROSECOND) player.currentTime = target;
    if (player.playbackRate !== rate) player.playbackRate = rate;
    needsInitialSeek = false;
    lastAppliedVersion = state.version;

    if (playing && target < player.duration && player.paused && !playBlocked) {
      const clipId = sourceId;
      player.play().catch(error => {
        if (error.name === "AbortError" || sourceId !== clipId || state?.state !== "playing") return;
        playBlocked = true;
        onPlayError(error);
      });
    }
  }

  return {
    get state() { return state; },
    clearRoom() {
      state = sourceId = undefined;
      lastAppliedVersion = -1;
      playBlocked = false;
      player.pause();
    },
    update(next, {heartbeat = false} = {}) {
      if (state && (next.version < state.version || (next.version === state.version && !heartbeat))) return;
      state = next;
      apply();
    },
    resetClockSamples() {
      bestRTT = Infinity;
    },
    calibrate({clientTime, serverTime}) {
      const received = now();
      const rtt = received - clientTime;
      if (!Number.isFinite(rtt) || !Number.isFinite(serverTime) || rtt < 0 || rtt >= bestRTT) return;
      bestRTT = rtt;
      offset = serverTime - (received + clientTime) / 2;
      apply();
    },
    sourceReady(id) {
      sourceId = id;
      needsInitialSeek = true;
      apply();
    },
    resumeAfterAudioGesture() {
      playBlocked = false;
      apply();
    },
    targetTime,
  };
}
