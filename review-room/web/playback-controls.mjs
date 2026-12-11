import {createPlaybackSync, frameStepTarget} from "./playback.mjs";

const byId = id => document.getElementById(id);
const now = () => performance.timeOrigin + performance.now();
const actionLabels = {
  play: "开始播放", force_play: "直接开播", pause: "暂停了播放",
  seek: "跳转了进度", step: "逐帧移动", set_rate: "调整了倍速",
  reorder_clips: "调整了清单顺序", select_clip: "切换了片段",
};

function formatTime(value) {
  const hundredths = Math.floor(value * 100);
  const minutes = Math.floor(hundredths / 6000);
  const seconds = ((hundredths % 6000) / 100).toFixed(2).padStart(5, "0");
  return `${minutes}:${seconds}`;
}

export function mountPlayback({player, send, localClip, showNotice}) {
  const controls = byId("playbackControls");
  const playToggle = byId("playToggle");
  const forcePlay = byId("forcePlay");
  const seek = byId("playbackSeek");
  const rate = byId("playbackRate");
  const volume = byId("localVolume");
  const mute = byId("localMute");
  const wait = byId("playbackWait");
  const time = byId("playbackTime");
  const action = byId("playbackAction");
  let clip, onlineMembers = [], connected = false, scrubbing = false, clockSamples = 0, noticeTimer;

  const sync = createPlaybackSync({
    player,
    now,
    onPlayError(error) {
      if (error.name === "NotAllowedError") {
        byId("audioWarning").hidden = false;
      } else {
        showNotice("当前视频无法播放");
      }
    },
  });

  function command(type, fields) {
    if (connected && clip) send({type, clipId: clip.id, ...fields});
  }

  function updateTime() {
    if (!clip) return;
    if (!scrubbing) {
      const position = localClip() === clip.id && player.readyState
        ? player.currentTime
        : sync.targetTime(clip.duration);
      seek.value = position;
    }
    time.value = `${formatTime(Number(seek.value))} / ${formatTime(clip.duration)}`;
  }

  function render() {
    controls.hidden = !clip;
    if (!clip) return;
    const playing = sync.state.state === "playing";
    const waiting = !playing && onlineMembers.some(member => clip.progress?.[member.id] !== 1);
    playToggle.textContent = playing ? "暂停" : "播放";
    playToggle.disabled = waiting || !connected;
    forcePlay.disabled = !connected;
    wait.hidden = !waiting;
    rate.disabled = seek.disabled = !connected;
    rate.value = String(sync.state.playbackRate);
    seek.max = clip.duration;
    byId("frameStepHint").hidden = playing;
    updateTime();
  }

  function nextSample() {
    if (clockSamples > 0) {
      clockSamples--;
      send({type: "ping", clientTime: now()});
    }
  }

  function updateAuthority(authority, heartbeat = false) {
    const previous = sync.state;
    sync.update(authority, {heartbeat});
    if (previous && authority.version > previous.version && actionLabels[authority.action]) {
      action.textContent = `${authority.actor} · ${actionLabels[authority.action]}`;
      action.hidden = false;
      clearTimeout(noticeTimer);
      noticeTimer = setTimeout(() => { action.hidden = true; }, 2200);
    }
  }

  playToggle.onclick = () => command(sync.state.state === "playing" ? "pause" : "play");
  forcePlay.onclick = () => command("force_play");
  rate.onchange = () => command("set_rate", {playbackRate: Number(rate.value)});
  seek.oninput = () => { scrubbing = true; updateTime(); };
  seek.onchange = () => {
    command("seek", {mediaTime: Number(seek.value)});
    scrubbing = false;
  };
  volume.oninput = () => { player.volume = Number(volume.value); };
  mute.onclick = () => {
    player.muted = !player.muted;
    mute.setAttribute("aria-pressed", String(player.muted));
    mute.textContent = player.muted ? "取消静音" : "静音";
  };

  player.addEventListener("clipchange", () => sync.sourceReady(null));
  player.addEventListener("loadedmetadata", () => {
    sync.sourceReady(localClip());
    updateTime();
  });
  player.addEventListener("timeupdate", updateTime);

  document.addEventListener("keydown", event => {
    if (event.defaultPrevented || !connected || sync.state?.state !== "paused" || !clip ||
        (event.key !== "ArrowLeft" && event.key !== "ArrowRight") ||
        event.target?.closest?.("input, select, textarea, [contenteditable]:not([contenteditable='false'])") ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    const direction = event.key === "ArrowLeft" ? -1 : 1;
    command("step", {mediaTime: frameStepTarget(sync.state.mediaTime, direction, clip.duration)});
  });

  return {
    startClock() {
      sync.resetClockSamples();
      clockSamples = 3;
      nextSample();
    },
    onMessage(message) {
      if (message.type === "pong") {
        sync.calibrate(message);
        nextSample();
      } else if (message.type === "playback_heartbeat") {
        updateAuthority(message.playback, true);
        render();
      }
    },
    updateSnapshot(snapshot) {
      const selection = snapshot.clips.find(item => item.id === snapshot.activeClip);
      if (clip?.id !== selection?.id) scrubbing = false;
      clip = selection;
      onlineMembers = snapshot.members.filter(member => member.online);
      connected = true;
      updateAuthority(snapshot.playback);
      render();
    },
    disconnect() {
      connected = false;
      scrubbing = false;
      render();
    },
    clearRoom() {
      clip = null;
      sync.clearRoom();
      action.hidden = true;
      clearTimeout(noticeTimer);
      render();
    },
    afterAudioGesture() { sync.resumeAfterAudioGesture(); },
  };
}
