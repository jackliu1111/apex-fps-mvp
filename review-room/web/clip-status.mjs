import {chunkRange} from "./transfer.mjs";

export function displayClipName(name) {
  const selection = /^选片__F(\d{2,})__(\d{2,}-[0-5]\d-[0-5]\d)_(\d{2,}-[0-5]\d-[0-5]\d)(?:__v(\d{2,}))?\.(?:mp4|webm)$/.exec(name);
  if (selection) {
    const [, index, start, end, copy] = selection;
    const clock = value => value.replace(/^00-/, "").replaceAll("-", ":");
    const suffix = copy ? " (" + Number(copy) + ")" : "";
    return "选片 " + Number(index) + suffix + " · " + clock(start) + "–" + clock(end);
  }
  return name.replace(/[-_][a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}(?=\.(mp4|mkv|webm)$)/i, "");
}

export function clipDuration(seconds) {
  const time = Math.floor(seconds);
  const two = n => String(n).padStart(2, "0");
  return (time >= 3600 ? Math.floor(time / 3600) + ":" : "") +
    two(Math.floor(time / 60) % 60) + ":" + two(time % 60);
}

export function uploadedBytes(clip) {
  let bytes = 0;
  clip.ready.forEach((ready, index) => {
    if (!ready) return;
    const [start, end] = chunkRange(clip, index);
    bytes += end - start;
  });
  return bytes;
}

export function formatBytes(bytes) {
  if (bytes >= 1e9) return (bytes / 1e9).toFixed(2) + " GB";
  if (bytes >= 1e6) return (bytes / 1e6).toFixed(1) + " MB";
  if (bytes >= 1e3) return Math.floor(bytes / 1e3) + " KB";
  return Math.round(bytes) + " B";
}

export function percent(bytes, size) {
  const tenths = Math.floor(bytes * 1000 / size);
  return bytes > 0 && !tenths ? "<0.1%" : tenths / 10 + "%";
}

export function arrival(previous, received, cached, now) {
  const sample = measureRate(previous?.sample, received, now);
  const rate = sample.rate;
  const before = previous?.sample.rate;
  const stable = !!before && !!rate && Math.abs(rate - before) < before * 0.4;
  return {received, cached, sample, stable};
}

export function rateLabel(bytesPerSecond, remaining) {
  if (!bytesPerSecond || remaining <= 0) return "";
  const seconds = Math.ceil(remaining / bytesPerSecond);
  const eta = seconds < 60 ? seconds + " 秒" : Math.ceil(seconds / 60) + " 分钟";
  return formatBytes(bytesPerSecond) + "/s · 约 " + eta;
}

// Observations measure bytes committed to disk, not the count of HTTP
// requests. Rendering the same snapshot twice must not extend an estimate.
export const rateLifetime = 8000;

export function measureRate(previous, bytes, now) {
  if (!previous || bytes < previous.bytes) return {bytes, at: now};
  if (bytes === previous.bytes) return previous;
  // Keep the actual last commit even for sub-250 ms bursts. Otherwise the
  // idle timeout could count a rapid first chunk as a fresh sample.
  const basis = previous.basis || previous;
  const elapsed = now - basis.at;
  if (elapsed < 250) return {bytes, at: now, rate: previous.rate, basis};
  const latest = (bytes - basis.bytes) * 1000 / elapsed;
  const rate = !previous.rate || elapsed >= rateLifetime
    ? latest : previous.rate * 0.5 + latest * 0.5;
  return {bytes, at: now, rate};
}

export function transferEstimate(sample, remaining, now) {
  if (remaining <= 0) return "";
  if (now - sample.at >= rateLifetime) return "等待新分片";
  return rateLabel(sample.rate, remaining);
}

// With direct delivery, individual viewers can finish without the server
// receiving a single chunk. Exclude the source from the transfer fraction.
export function recipientProgress(clip, online) {
  const targets = online.filter(m => m.id !== clip.uploader);
  if (!targets.length) return null;
  return targets.reduce((total, m) => total + (clip.progress[m.id] || 0), 0) / targets.length;
}

export function memberTransfer(clip, member, {available, downloading, connected, deferred, original, cached, route}) {
  const progress = clip.progress[member.id] || 0;
  const bytes = Math.round(clip.size * progress);
  if (!connected) return {status: "等待重连"};
  if (original || (member.id === (clip.sender ?? clip.uploader) && clip.hasSource && (clip.sender == null || progress === 1))) return {status: "本地原文件", ready: true};
  if (cached || progress === 1) return {status: "本地缓存", ready: true};
  if (deferred) return {status: "缓存空间不足"};
  if (clip.cloudPurged) return {status: "中转缓存已清理（待补传）", bytes};
  if (clip.interrupted && member.id === clip.uploader) return {status: "待重选原文件"};
  if (clip.interrupted && bytes >= available) return {status: "上传中断", bytes};
  if (clip.preferDirect) {
    if (!route || route === "connecting") return {status: "正在连接", bytes};
    if (route === "direct") return {status: "P2P 直连", bytes, measuring: true};
    return {status: "服务器中转", bytes, measuring: downloading};
  }
  if (bytes >= available) return {status: "等待上传", bytes};
  return {status: downloading ? "下载" : "等待下载", bytes, measuring: downloading};
}
