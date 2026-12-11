const SOFT_DRIFT = 0.12;
const HARD_DRIFT = 0.4;
const RATE_ADJUSTMENT = 0.05;

function clampTime(time, duration) {
  return Math.max(0, Math.min(time, duration));
}

export function frameStepTarget(time, direction, duration) {
  return clampTime(time + direction / 60, duration);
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

    const target = targetTime(player.duration);
    const delta = target - player.currentTime;
    const drift = Math.abs(delta);
    const newSeek = state.version !== lastAppliedVersion && state.action === "seek";
    const precise = needsInitialSeek || newSeek || !playing || drift > HARD_DRIFT;
    const rate = !precise && drift >= SOFT_DRIFT
      ? state.playbackRate * (1 + Math.sign(delta) * RATE_ADJUSTMENT)
      : state.playbackRate;

    if (!playing || target >= player.duration) player.pause();
    if (precise && delta !== 0) player.currentTime = target;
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
