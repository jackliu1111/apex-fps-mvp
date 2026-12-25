// Only use the current local blob. This decoder never seeks the synced player.
// Keep completed frames through playback, and free the decoder on every exit.
const SETTLE_DELAY_MS = 180;

export function mountFilmstrip(player, options = {}) {
  const strip = options.strip ?? document.getElementById("filmstrip");
  const status = options.status ?? document.getElementById("stripStatus");
  const createElement = options.createElement ?? (tag => document.createElement(tag));
  const settleDelayMs = options.settleDelayMs ?? SETTLE_DELAY_MS;
  const scheduleTimeout = options.setTimeout ?? globalThis.setTimeout;
  const cancelTimeout = options.clearTimeout ?? globalThis.clearTimeout;
  const yieldFrame = options.yieldFrame ?? (callback => {
    if (typeof requestAnimationFrame === "function") {
      const id = requestAnimationFrame(() => callback());
      return () => cancelAnimationFrame(id);
    }
    const id = scheduleTimeout(callback, 16);
    return () => cancelTimeout(id);
  });

  const total = 14;
  const width = 160, height = 90;
  let job, pendingStart, source, failed = false;

  function detachPlayerWait(target) {
    if (!target) return;
    if (target.onPlayerSeeking) {
      player.removeEventListener("seeking", target.onPlayerSeeking);
      target.onPlayerSeeking = null;
    }
    if (target.onPlayerSeeked) {
      player.removeEventListener("seeked", target.onPlayerSeeked);
      target.onPlayerSeeked = null;
    }
  }

  function clearPendingStart() {
    if (!pendingStart) return;
    const wait = pendingStart;
    pendingStart = null;
    cancelTimeout(wait.timer);
    detachPlayerWait(wait);
  }

  function stop() {
    clearPendingStart();
    if (!job) return;
    const task = job;
    job = null;
    cancelTimeout(task.timer);
    task.cancelYield?.();
    detachPlayerWait(task);
    task.video.onloadedmetadata = task.video.onseeked = task.video.onerror = null;
    task.video.removeAttribute("src");
    task.video.load();
  }

  function reset() {
    stop();
    strip.replaceChildren();
    status.textContent = "";
    source = null;
    failed = false;
  }

  function startJob() {
    if (failed || job || !source || strip.childElementCount === total) return;
    const video = createElement("video");
    const task = job = {video};
    if (!source.startsWith("blob:")) video.crossOrigin = "anonymous";
    video.muted = true;
    video.preload = "metadata";

    function fail() {
      if (job !== task) return;
      stop();
      failed = true;
      status.textContent = "缩略图暂不可用，仍可拖动定位";
    }

    function seekNext() {
      if (job !== task) return;
      cancelTimeout(task.timer);
      if (strip.childElementCount === total) {
        status.textContent = "";
        stop();
        return;
      }
      if (player.seeking) {
        if (!task.onPlayerSeeked) {
          task.onPlayerSeeked = () => {
            detachPlayerWait(task);
            scheduleNext(true);
          };
          player.addEventListener("seeked", task.onPlayerSeeked, {once: true});
        }
        return;
      }
      task.timer = scheduleTimeout(fail, 8000);
      if (!Number.isFinite(video.duration) || !video.duration) return fail();
      video.currentTime = video.duration * ((strip.childElementCount + 0.5) / total);
    }

    function scheduleNext(yieldFirst) {
      if (job !== task) return;
      task.cancelYield?.();
      task.cancelYield = null;
      if (!yieldFirst) return seekNext();
      task.cancelYield = yieldFrame(() => {
        if (job !== task) return;
        task.cancelYield = null;
        seekNext();
      });
    }

    video.onloadedmetadata = () => scheduleNext(false);
    video.onseeked = () => {
      if (job !== task) return;
      cancelTimeout(task.timer);
      try {
        const frame = createElement("canvas");
        frame.width = width;
        frame.height = height;
        const scale = Math.max(width / video.videoWidth, height / video.videoHeight);
        const w = video.videoWidth * scale, h = video.videoHeight * scale;
        frame.getContext("2d").drawImage(video, (width - w) / 2, (height - h) / 2, w, h);
        strip.append(frame);
        if (strip.childElementCount === total) {
          status.textContent = "";
          stop();
          return;
        }
        scheduleNext(true);
      } catch { fail(); }
    };
    video.onerror = fail;
    status.textContent = "正在生成缩略图";
    task.timer = scheduleTimeout(fail, 8000);
    video.src = source;
  }

  function scheduleStart() {
    const wait = pendingStart = {};

    function waitSeeked() {
      cancelTimeout(wait.timer);
      detachPlayerWait(wait);
      wait.onPlayerSeeked = arm;
      player.addEventListener("seeked", wait.onPlayerSeeked, {once: true});
    }

    function arm() {
      if (pendingStart !== wait) return;
      if (player.seeking) return waitSeeked();
      cancelTimeout(wait.timer);
      detachPlayerWait(wait);
      wait.onPlayerSeeking = () => {
        if (pendingStart === wait) waitSeeked();
      };
      player.addEventListener("seeking", wait.onPlayerSeeking, {once: true});
      wait.timer = scheduleTimeout(() => {
        if (pendingStart !== wait) return;
        clearPendingStart();
        startJob();
      }, settleDelayMs);
    }

    status.textContent = "正在生成缩略图";
    arm();
  }

  function isLocalMediaSrc(src) {
    return typeof src === "string" && (
      src.startsWith("blob:") ||
      /^https?:\/\/(127\.0\.0\.1|localhost):\d+\/local-api\/cache\//.test(src)
    );
  }

  function update(expanded, playing) {
    const url = isLocalMediaSrc(player.src) && !player.hidden ? player.src : null;
    if (!expanded) {
      if (!strip.hidden) reset();
      strip.hidden = true;
      return;
    }
    if (source !== url) reset();
    strip.hidden = false;
    source = url;
    if (playing || !source) {
      stop();
      status.textContent = !source ? "等待本机媒体就绪" :
        strip.childElementCount === total ? "" : "暂停后加载缩略图";
      return;
    }
    if (failed || job || pendingStart || strip.childElementCount === total) return;
    scheduleStart();
  }
  return {update, reset};
}
