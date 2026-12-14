// Only use the current local blob. This decoder never seeks the synced player.
// Keep completed frames through playback, and free the decoder on every exit.
export function mountFilmstrip(player) {
  const strip = document.getElementById("filmstrip");
  const status = document.getElementById("stripStatus");
  const total = 14;
  const width = 160, height = 90;
  let job, source, failed = false;

  function stop() {
    if (!job) return;
    const {video, timer} = job;
    job = null;
    clearTimeout(timer);
    video.onloadedmetadata = video.onseeked = video.onerror = null;
    video.removeAttribute("src");
    video.load();
  }

  function reset() {
    stop();
    strip.replaceChildren();
    status.textContent = "";
    source = null;
    failed = false;
  }

  function update(expanded, playing) {
    const url = player.src.startsWith("blob:") && !player.hidden ? player.src : null;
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
    if (failed || job || strip.childElementCount === total) return;
    const video = document.createElement("video");
    const task = job = {video};
    video.muted = true;
    video.preload = "auto";
    function fail() {
      if (job !== task) return;
      stop();
      failed = true;
      status.textContent = "缩略图暂不可用，仍可拖动定位";
    }
    function next() {
      if (job !== task) return;
      clearTimeout(task.timer);
      if (strip.childElementCount === total) {
        status.textContent = "";
        stop();
        return;
      }
      task.timer = setTimeout(fail, 8000);
      if (!Number.isFinite(video.duration) || !video.duration) return fail();
      video.currentTime = video.duration * ((strip.childElementCount + 0.5) / total);
    }
    video.onloadedmetadata = next;
    video.onseeked = () => {
      if (job !== task) return;
      try {
        const frame = document.createElement("canvas");
        frame.width = width;
        frame.height = height;
        const scale = Math.max(width / video.videoWidth, height / video.videoHeight);
        const w = video.videoWidth * scale, h = video.videoHeight * scale;
        frame.getContext("2d").drawImage(video, (width-w)/2, (height-h)/2, w, h);
        strip.append(frame);
        next();
      } catch { fail(); }
    };
    video.onerror = fail;
    status.textContent = "正在生成缩略图";
    task.timer = setTimeout(fail, 8000);
    video.src = source;
  }
  return {update, reset};
}
