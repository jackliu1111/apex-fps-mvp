import {icon} from "./icons.mjs";

// The native progress bar owns the value. Brief trails follow newly received
// bytes only. Cached bytes, stalled transfers and the empty room stay still.
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
const canvas = document.getElementById("flow");
const motion = document.getElementById("motion");
const meter = document.getElementById("receiveMeter");
const context = canvas.getContext("2d");
let paused = false, current = "", previous = 0, frame, lastPacket = 0, lastPaint = 0;
let start = 0;
const dots = Array.from({length: 46}, (_, i) => ({
  phase: i * .618 % 1, distance: Math.sin(i * 17.7), radius: .85 + i % 4 * .28,
}));

export function motionEnabled() {
  return !document.hidden && !reduced.matches && document.documentElement.dataset.motion !== "off";
}

function stop(hideButton = true) {
  cancelAnimationFrame(frame);
  frame = null;
  canvas.hidden = true;
  if (hideButton) motion.hidden = true;
}

function paint(now) {
  const fade = Math.min(1, 1 - (now - lastPacket - 160) / 560);
  if (fade <= 0 || !motionEnabled() || paused) return stop();
  frame = requestAnimationFrame(paint);
  if (now - lastPaint < 30) return;
  lastPaint = now;
  const width = canvas.clientWidth, height = canvas.clientHeight;
  if (!width || !height) return stop();
  const scale = Math.min(devicePixelRatio, 2);
  if (canvas.width !== Math.round(width * scale) || canvas.height !== Math.round(height * scale)) {
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    context.setTransform(scale, 0, 0, scale, 0, 0);
  }
  context.clearRect(0, 0, width, height);
  // Smooth the worker's 180 ms samples without going past the last byte.
  const progress = Math.min(1, Math.max(0, (now - lastPacket) / 160));
  const end = Math.max(0, width * (start + (meter.value - start) * progress) - 3);
  const length = Math.min(end, 145);
  for (const dot of dots) {
    const t = (dot.phase + now / 1050) % 1;
    const radius = dot.radius;
    const x = end - (1 - t) * length;
    const y = height / 2 + dot.distance * (1 - t) * .43 * height;
    context.globalAlpha = fade * Math.min(1, length / 80) * Math.sin(Math.PI * t) * .86;
    context.fillStyle = dot.distance > .15 ? "#4569f4" : "#809afa";
    context.beginPath();
    context.ellipse(x, y, radius * 1.7, radius, 0, 0, Math.PI * 2);
    context.fill();
  }
}

export function updateFlow(id, received = 0, cached = 0, size = 1) {
  if (current !== id || received < previous) {
    stop();
    current = id;
    previous = 0;
  }
  const advanced = received > previous && received > cached;
  if (advanced) start = Math.max(previous, cached) / size;
  previous = received;
  if (!id || !context || received >= size) return stop();
  if (!advanced || !motionEnabled()) return;
  motion.hidden = false;
  if (paused) return;
  lastPacket = performance.now();
  if (frame == null) {
    canvas.hidden = false;
    frame = requestAnimationFrame(paint);
  }
}

motion.onclick = () => {
  paused = !paused;
  motion.querySelector("span").textContent = paused ? "开启动效" : "暂停动效";
  icon(motion.querySelector("i"), paused ? "play" : "pause");
  if (paused) stop(false);
};
reduced.onchange = () => { if (reduced.matches) stop(); };
document.addEventListener("visibilitychange", () => { if (document.hidden) stop(); });
