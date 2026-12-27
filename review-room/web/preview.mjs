import {icon} from "./icons.mjs";

// Miniature walkthrough of the real clip. This player is muted and never
// participates in a room's audio unlock, playback clock or transfer queue.
export function mountPreview() {
  const video = document.getElementById("preview");
  const toggle = document.getElementById("previewToggle");
  const seek = document.getElementById("previewSeek");
  const clock = document.getElementById("previewClock");
  const buttons = document.querySelectorAll("[data-scene]");
  const picture = video.parentElement;
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const slowAt = 3.45, pauseAt = 4.5, hold = 3600;
  let visible = false, onScreen = false, running = false, scene, frame, held = 0, last = 0;

  function updateTime() {
    const t = video.currentTime;
    seek.value = t;
    seek.style.setProperty("--position", 100 * t / Number(seek.max) + "%");
    const text = "00:0" + t.toFixed(1);
    if (clock.textContent !== text) clock.textContent = text;
  }

  function setScene(next) {
    if (next === scene) return;
    scene = next;
    picture.classList.toggle("drawing", next === "draw");
    for (const button of buttons) {
      button.setAttribute("aria-pressed", String(button.dataset.scene === next));
    }
    video.playbackRate = next === "slow" ? .5 : 1;
  }

  function showInk() {
    // Progress is driven by the same clock as the example pause button.
    const phase = (start, duration) => Math.min(1, Math.max(0, (held - start) / duration));
    picture.style.setProperty("--first", phase(100, 740));
    picture.style.setProperty("--second", phase(1120, 640));
    picture.style.setProperty("--fade", 1 - phase(hold - 320, 310));
  }

  function playMedia() {
    video.play().catch(error => {
      if (error.name !== "AbortError") setRunning(false);
    });
  }

  function tick(now) {
    if (scene === "draw") {
      held += Math.min(100, now - last);
      showInk();
      if (held >= hold) {
        setScene("play");
        playMedia();
      }
    } else if (scene === "slow" && video.currentTime >= pauseAt) {
      video.pause();
      held = 0;
      setScene("draw");
      showInk();
    } else if (scene === "play" && video.currentTime >= slowAt && video.currentTime < pauseAt) {
      setScene("slow");
    }
    last = now;
    updateTime();
    frame = requestAnimationFrame(tick);
  }

  function sync() {
    cancelAnimationFrame(frame);
    if (!visible || !onScreen || document.hidden) {
      video.pause();
      return;
    }
    if (!video.src) {
      video.preload = "auto";
      video.src = new URL("./replay.mp4", import.meta.url);
      start("draw");
      return;
    }
    if (!running) {
      video.pause();
      return;
    }
    last = performance.now();
    if (scene !== "draw") playMedia();
    frame = requestAnimationFrame(tick);
  }

  function setRunning(value) {
    running = value;
    icon(toggle.querySelector("i"), value ? "pause" : "play");
    toggle.setAttribute("aria-label", value ? "暂停示例" : "播放示例");
    sync();
  }

  function start(next) {
    setScene(next);
    video.currentTime = next === "draw" ? pauseAt : next === "slow" ? slowAt : 0;
    held = reduced.matches ? 2000 : 0;
    if (next === "draw") {
      video.pause();
      showInk();
    }
    updateTime();
    setRunning(next !== "draw" || !reduced.matches);
  }

  for (const button of buttons) button.onclick = () => start(button.dataset.scene);
  toggle.onclick = () => setRunning(!running);
  seek.oninput = () => {
    setRunning(false);
    video.currentTime = Number(seek.value);
    setScene(video.currentTime >= slowAt && video.currentTime < pauseAt ? "slow" : "play");
    updateTime();
  };
  video.onerror = () => {
    setRunning(false);
    picture.nextElementSibling.hidden = true;
    document.querySelector(".chapters").hidden = true;
  };
  video.onended = () => { if (visible && running) start("play"); };
  reduced.onchange = () => { if (reduced.matches) setRunning(false); };
  document.addEventListener("visibilitychange", sync);
  new IntersectionObserver(([entry]) => {
    onScreen = entry.isIntersecting;
    sync();
  }).observe(picture);

  return {
    show() {
      visible = true;
      sync();
    },
    hide() {
      visible = false;
      sync();
    }
  };
}
