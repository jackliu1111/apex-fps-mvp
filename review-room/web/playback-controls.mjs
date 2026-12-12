import {createPlaybackSync} from "./playback.mjs";

import {icon} from "./icons.mjs";
import {displayClipName} from "./clip-status.mjs";
import {mountViewing} from "./viewing.mjs";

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
  let previousClip, nextClip, pingTimer;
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

  const updateView = mountViewing({command, showNotice, position: () => sync.targetTime(clip.duration)});

  function updateTime() {
    if (!clip) return;
    if (!scrubbing) {
      const position = localClip() === clip.id && player.readyState
        ? player.currentTime
        : sync.targetTime(clip.duration);
      seek.value = position;
    }
    seek.style.setProperty("--position", 100 * Number(seek.value) / clip.duration + "%");
    time.value = `${formatTime(Number(seek.value))} / ${formatTime(clip.duration)}`;
  }

  function render() {
    controls.hidden = !clip;
    const playing = !!clip && sync.state.state === "playing";
    updateView(!!clip, playing && connected);
    byId("syncSummary").textContent = !connected ? "" : !clip ? "等待添加视频" : playing ? "同步播放中" : "已暂停";
    const title = byId("activeTitle");
    title.textContent = clip ? displayClipName(clip.name) : "等待添加视频";
    title.title = clip?.name || "";
    const fps = byId("frameStepHint");
    fps.textContent = !clip ? "" : clip.frameRate ? Number(clip.frameRate.toFixed(3)) + " fps" : "60 fps · 估算";
    fps.title = clip?.frameRate ? "按视频轨道帧率逐帧，变帧率视频使用平均值" : "未读取到轨道帧率，按每秒 60 帧估算";
    if (!clip) return;
    const waiting = !playing && onlineMembers.some(member => clip.progress?.[member.id] !== 1);
    const label = playing ? "暂停" : "播放";
    if (playToggle.getAttribute("aria-label") !== label) {
      playToggle.setAttribute("aria-label", label);
      icon(playToggle, playing ? "pause" : "play");
    }
    byId("previousClip").disabled = !previousClip || !connected;
    byId("nextClip").disabled = !nextClip || !connected;
    byId("stepBack").disabled = byId("stepForward").disabled = playing || !connected;
    playToggle.disabled = waiting || !connected;
    const playable = localClip() === clip.id;
    forcePlay.disabled = !connected;
    wait.hidden = !waiting;
    wait.querySelector("span").textContent = playable ? "正在等待队友媒体就绪" : "本机媒体就绪后将自动跟进播放";
    rate.disabled = seek.disabled = !connected;
    rate.value = String(sync.state.playbackRate);
    seek.max = clip.duration;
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

  byId("previousClip").onclick = () => command("select_clip", {clipId: previousClip.id});
  byId("nextClip").onclick = () => command("select_clip", {clipId: nextClip.id});
  byId("stepBack").onclick = () => command("step", {direction: -1});
  byId("stepForward").onclick = () => command("step", {direction: 1});
  playToggle.onclick = () => command(sync.state.state === "playing" ? "pause" : "play");
  forcePlay.onclick = () => command("force_play");
  rate.onchange = () => command("set_rate", {playbackRate: Number(rate.value)});
  seek.oninput = () => { scrubbing = true; updateTime(); };
  seek.onchange = () => {
    command("seek", {mediaTime: Number(seek.value)});
    scrubbing = false;
  };
  volume.oninput = () => {
    player.volume = Number(volume.value);
    volume.style.setProperty("--position", player.volume * 100 + "%");
  };
  mute.onclick = () => {
    player.muted = !player.muted;
    mute.setAttribute("aria-pressed", String(player.muted));
    mute.setAttribute("aria-label", player.muted ? "取消静音" : "静音");
    icon(mute, player.muted ? "muted" : "volume");
  };

  player.addEventListener("clipchange", () => {
    sync.sourceReady(null);
    render();
  });
  player.addEventListener("loadedmetadata", () => {
    sync.sourceReady(localClip());
    updateTime();
  });
  player.addEventListener("timeupdate", updateTime);

  return {
    startClock() {
      sync.resetClockSamples();
      clearInterval(pingTimer);
      pingTimer = setInterval(() => send({type: "ping", clientTime: now()}), 15000);
      clockSamples = 3;
      nextSample();
    },
    onMessage(message) {
      if (message.type === "pong") {
        byId("latency").textContent = Math.round(Math.max(0, now() - message.clientTime)) + " ms";
        sync.calibrate(message);
        nextSample();
      } else if (message.type === "playback_heartbeat") {
        updateAuthority(message.playback, true);
        render();
      }
    },
    updateSnapshot(snapshot) {
      const index = snapshot.clips.findIndex(item => item.id === snapshot.activeClip);
      const selection = snapshot.clips[index];
      previousClip = snapshot.clips[index - 1];
      nextClip = snapshot.clips[index + 1];
      if (clip?.id !== selection?.id) scrubbing = false;
      clip = selection;
      onlineMembers = snapshot.members.filter(member => member.online);
      connected = true;
      updateAuthority(snapshot.playback);
      render();
    },
    disconnect() {
      clearInterval(pingTimer);
      byId("latency").textContent = "—";
      connected = false;
      scrubbing = false;
      render();
    },
    clearRoom() {
      clearInterval(pingTimer);
      clip = null;
      sync.clearRoom();
      action.hidden = true;
      clearTimeout(noticeTimer);
      render();
    },
    afterAudioGesture() { sync.resumeAfterAudioGesture(); },
  };
}
