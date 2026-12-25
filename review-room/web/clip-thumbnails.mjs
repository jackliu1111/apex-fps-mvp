import {mediaType} from "./media-preflight.mjs";

// Decode from the local source or a complete OPFS file. Serializing captures
// prevents a full list of 4K clips from opening a decoder for each row at once.
export function createThumbnails() {
  const queue = new Map();
  let current;
  function next() {
    if (current || !queue.size) return;
    const [canvas, file] = queue.entries().next().value;
    queue.delete(canvas);
    const video = document.createElement("video");
    const isHelperUrl = Boolean(file.__isLocalHelperCache && file.url);
    if (isHelperUrl) video.crossOrigin = "anonymous";
    const url = isHelperUrl ? file.url : URL.createObjectURL(file.slice(0, file.size, mediaType(file.name)));
    const timer = setTimeout(release, 8000);
    current = {canvas, release};

    function release() {
      if (canvas.hidden) canvas.dataset.failed = "true";
      clearTimeout(timer);
      video.onloadedmetadata = video.onseeked = video.onerror = null;
      video.removeAttribute("src");
      video.load();
      if (!isHelperUrl) URL.revokeObjectURL(url);
      current = null;
      next();
    }

    video.muted = true;
    video.preload = "auto";
    video.onloadedmetadata = () => {
      video.currentTime = Math.min(1, video.duration * 0.2);
    };
    video.onseeked = () => {
      try {
        const scale = Math.max(canvas.width / video.videoWidth, canvas.height / video.videoHeight);
        const width = video.videoWidth * scale, height = video.videoHeight * scale;
        canvas.getContext("2d").drawImage(video, (canvas.width - width) / 2, (canvas.height - height) / 2, width, height);
        canvas.hidden = false;
      } catch {
        // OPFS can evict the snapshot between seek and paint. Keep its number.
      } finally {
        release();
      }
    };
    video.onerror = release;
    video.src = url;
  }
  return {
    add(canvas, file) {
      if (!file || !canvas.hidden || current?.canvas === canvas || canvas.dataset.failed) return;
      queue.set(canvas, file);
      next();
    },
    cancel(canvas) {
      queue.delete(canvas);
      if (current?.canvas === canvas) current.release();
      delete canvas.dataset.failed;
    },
    close() {
      queue.clear();
      current?.release();
    },
  };
}
