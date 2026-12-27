import {createPlaybackSync, formatTime} from "./playback.mjs";

import {icon} from "./icons.mjs";
import {displayClipName} from "./clip-status.mjs";
import {discoveryName, nextInQueue} from "./arrangement-model.mjs";
import {mountFilmstrip} from "./filmstrip.mjs";
import {mountViewing} from "./viewing.mjs";

const byId = id => document.getElementById(id);
const now = () => performance.timeOrigin + performance.now();
const actionLabels = {
  play: "开始播放", force_play: "直接开播", pause: "暂停了播放",
  seek: "跳转了进度", step: "逐帧移动", set_rate: "调整了倍速",
  reorder_clips: "调整了清单顺序", select_clip: "切换了片段",
};

export function mountPlayback({player, send, localClip, showNotice}) {
  const controls = byId("playbackControls");
  const playToggle = byId("playToggle");
  const forcePlay = byId("forcePlay");
  const seek = byId("playbackSeek");
  const hint = byId("seekHint");
  const rate = byId("playbackRate");
  const volume = byId("localVolume");
  const mute = byId("localMute");
  const wait = byId("playbackWait");
  const waitForAll = byId("waitForAll");
  const requireAll = waitForAll.querySelector("input");
  requireAll.onchange = render;
  let playReady = false;
  const time = byId("playbackTime");
  const action = byId("playbackAction");
  const analysis = byId("analysisToggle");
  const tools = byId("analysisTools");
  const frames = mountFilmstrip(player);
  const frameNumber = byId("frameNumber");
  const speeds = Array.from(rate.options, option => {
    const button = document.createElement("button");
    button.textContent = option.textContent;
    button.value = option.value;
    button.onclick = () => command("set_rate", {playbackRate: Number(option.value)});
    return button;
  });
  byId("quickRates").append(...speeds);
  analysis.onclick = () => {
    tools.hidden = !tools.hidden;
    hint.hidden = true;
    render();
  };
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
    if (!connected || !clip) return;
    if (type === "play" || type === "force_play" || type === "seek" || type === "select_clip") {
      sync.cancelPendingPause();
    }
    send({type, clipId: clip.id, ...fields});
  }

  const updateView = mountViewing({command, showNotice, position: () => sync.targetTime(clip.duration)});

  function updateTime() {
    if (!clip) return;
    // The slider rounds to milliseconds. At 30 fps, 0.033 s would
    // otherwise still read as frame one after the first step.
    const position = scrubbing ? Number(seek.value) :
      localClip() === clip.id && player.readyState ? player.currentTime : sync.targetTime(clip.duration);
    if (!scrubbing) seek.value = position;
    seek.style.setProperty("--position", 100 * Number(seek.value) / clip.duration + "%");
    if (!tools.hidden) {
      const fps = clip.frameRate || 60;
      const frame = Math.min(Math.ceil(clip.duration * fps), 1 + Math.floor(position * fps + 0.0001));
      frameNumber.textContent = "第 " + frame + " 帧" + (clip.frameRate ? "" : " · 估算");
    }
    time.value = `${formatTime(Number(seek.value), !tools.hidden)} / ${formatTime(clip.duration, !tools.hidden)}`;
    seek.setAttribute("aria-valuetext", time.value);
  }

  function render() {
    controls.hidden = !clip;
    const playing = !!clip && sync.state.state === "playing";
    updateView(!!clip, playing && connected);
    byId("syncSummary").textContent = !connected || !clip ? "" : playing ? "同步播放中" : "已暂停";
    const title = byId("activeTitle");
    title.textContent = clip ? clip.displayName || displayClipName(clip.name) : "同步播放器";
    title.title = clip?.displayName ? clip.displayName + " · " + clip.name : clip?.name || "";
    const fps = byId("frameStepHint");
    fps.textContent = !clip ? "" : clip.frameRate ? Number(clip.frameRate.toFixed(3)) + " fps" : "60 fps · 估算";
    fps.title = clip?.frameRate ? "按视频轨道帧率逐帧，变帧率视频使用平均值" : "未读取到轨道帧率，按每秒 60 帧估算";
    if (!clip) tools.hidden = true;
    analysis.setAttribute("aria-expanded", String(!tools.hidden));
    analysis.title = tools.hidden ? "展开帧号、缩略图和倍速工具" : "收起精细复盘工具";
    frameNumber.hidden = tools.hidden;
    frames.update(!tools.hidden, playing || !connected);
    if (!clip) return;
    const pending = onlineMembers.filter(member => clip.progress?.[member.id] !== 1);
    const waiting = !playing && pending.length > 0;
    const ready = byId("readyButton");
    ready.textContent = connected ? (onlineMembers.length - pending.length) + "/" + onlineMembers.length + " 媒体就绪" : "正在重连";
    ready.classList.toggle("pending", !!pending.length || !connected);
    const playable = localClip() === clip.id;
    const missing = waiting && playable && (clip.interrupted || clip.cloudPurged);
    playReady = missing && !requireAll.checked;
    const label = playing ? "暂停" : playReady ? "已就绪的成员先播" : "播放";
    if (playToggle.getAttribute("aria-label") !== label) {
      playToggle.setAttribute("aria-label", label);
      icon(playToggle, playing ? "pause" : "play");
    }
    byId("previousClip").disabled = !previousClip || !connected;
    byId("nextClip").disabled = !nextClip || !connected;
    byId("stepBack").disabled = byId("stepForward").disabled = playing || !connected;
    playToggle.disabled = !connected || (waiting && !playReady);
    playToggle.title = playReady ? "已就绪的队友先播，其他人就绪后跟进" : label;
    waitForAll.hidden = !missing;
    forcePlay.hidden = !!playReady;
    forcePlay.disabled = !connected || pending.length === onlineMembers.length;
    wait.hidden = !waiting;
    if (waiting) {
      const who = pending.length === 1 ? pending[0].name : pending[0].name + " 等 " + pending.length + " 人";
      const hint = playable ? "正在等 " + who + " · 先播后，队友就绪时会自动跟进" :
        "本机尚未就绪 · 先播后，你将在就绪时自动跟进";
      wait.querySelector("span").textContent = playReady ? who + " 正在找回片段，可以先播" :
        pending.length === onlineMembers.length ? "正在准备视频，暂无成员就绪" : hint;
    }
    for (const button of speeds) {
      button.disabled = !connected;
      button.setAttribute("aria-pressed", String(Number(button.value) === sync.state.playbackRate));
    }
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
  player.onclick = () => {
    if (byId("brushCanvas").dataset.active !== "true" && byId("laserCanvas")?.dataset.active !== "true") {
      playToggle.click();
    }
  };
  playToggle.onclick = () => {
    if (!connected || !clip || !sync.state) return;
    if (sync.state.state === "playing") {
      if (sync.pausePending) {
        if (onlineMembers.every(member => clip.progress?.[member.id] === 1)) command("play");
        return;
      }
      command("pause", sync.pauseLocally() || undefined);
      player.dispatchEvent(new Event("pausepending"));
      updateTime();
      return;
    }
    command(playReady ? "force_play" : "play");
  };
  forcePlay.onclick = () => command("force_play");
  rate.onchange = () => command("set_rate", {playbackRate: Number(rate.value)});
  // A hover is private. Only change commits a seek to the shared clock.
  seek.onpointermove = event => {
    if (!clip || seek.disabled || event.pointerType === "touch") return;
    const rect = seek.getBoundingClientRect();
    const thumb = tools.hidden ? 12 : 4;
    const fraction = Math.min(1, Math.max(0, (event.clientX - rect.left - thumb / 2) / (rect.width - thumb)));
    hint.style.setProperty("--cursor", 100 * fraction + "%");
    hint.textContent = formatTime(clip.duration * fraction, !tools.hidden);
    hint.hidden = false;
  };
  seek.onpointerleave = () => { hint.hidden = true; };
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
    get current() { return sync.state; },
    get pausePending() { return sync.pausePending; },
    startClock() {
      sync.resetClockSamples();
      clearInterval(pingTimer);
      pingTimer = setInterval(() => send({type: "ping", clientTime: now()}), 15000);
      clockSamples = 3;
      nextSample();
    },
    onMessage(message) {
      if (message.type === "media_progress" && clip && message.progress[clip.id]) {
        // The clip is shared with the library. Keep the playback clock intact.
        render();
      } else if (message.type === "pong") {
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
      nextClip = nextInQueue(snapshot);
      const discovery = snapshot.discoveryGroups?.findIndex(group => group.clipIds.includes(selection?.id));
      const groupName = snapshot.groupByDiscovery && discovery >= 0
        ? discoveryName(snapshot.discoveryGroups[discovery], discovery)
        : snapshot.groups?.find(g => g.id === selection?.groupId)?.name;
      const owner = snapshot.members.find(m => m.id === selection?.uploader);
      const groupLabel = byId("activeGroup"), ownerLabel = byId("activeOwner");
      groupLabel.textContent = groupLabel.title = groupName || "";
      groupLabel.hidden = !groupName;
      ownerLabel.textContent = ownerLabel.title = owner?.name || selection?.uploaderName || "";
      ownerLabel.hidden = !ownerLabel.textContent;
      if (owner) ownerLabel.style.setProperty("--member-color", owner.color);
      else ownerLabel.style.removeProperty("--member-color");
      byId("previousClip").title = previousClip ?
        "全员切到上一段 · " + (previousClip.displayName || displayClipName(previousClip.name)) : "没有上一段";
      const nextTitle = nextClip && (nextClip.displayName || displayClipName(nextClip.name));
      byId("nextClip").title = nextTitle ? "全员切到下一段 · " + nextTitle : "没有下一段";
      if (clip?.id !== selection?.id) {
        hint.hidden = true;
        scrubbing = false;
        frames.reset();
      }
      byId("queueCount").textContent = String(snapshot.clips.length);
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
      hint.hidden = true;
      scrubbing = false;
      sync.cancelPendingPause();
      render();
    },
    clearRoom() {
      clearInterval(pingTimer);
      requireAll.checked = false;
      playReady = false;
      clip = null;
      byId("queueCount").textContent = "0";
      for (const id of ["activeGroup", "activeOwner"]) {
        const label = byId(id);
        label.hidden = true;
        label.textContent = label.title = "";
      }
      sync.clearRoom();
      action.hidden = true;
      clearTimeout(noticeTimer);
      render();
    },
    afterAudioGesture() { sync.resumeAfterAudioGesture(); },
  };
}
