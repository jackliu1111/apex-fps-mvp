import * as MB from "/assets/vendor/mediabunny.mjs";
import {createRecordingCutter} from "/cut/recording-cut.mjs";
import {clipProblem, recordings} from "/cut/auto-cut-files.mjs";
import {createDirectoryWatcher} from "/cut/directory-watcher.mjs";
import {probeRecordingFile} from "/cut/recording-probe.mjs";
import {formatBytes, percent} from "./clip-status.mjs";

export function sanitizeCutFailureReason(error) {
  const code = error?.code || "";
  if (code === "dir_not_writable") return "输出目录不可写";
  if (code === "file_locked") return "目标文件被其他程序占用";
  if (code === "foreign_output_dir") return "ApexLocalCut 目录冲突";
  if (code === "outside_output_subdir") return "输出路径越界";
  if (code === "scope_not_configured") return "本地助手目录未就绪";
  if (error?.name === "QuotaExceededError") return "浏览器缓存空间不足";
  if (error?.name === "NoModificationAllowedError" || error?.name === "InvalidModificationError") {
    return "写盘被系统或安全软件占用";
  }
  const raw = String(error?.message || error || "").trim();
  if (!raw) return "处理异常";
  const cleaned = raw
    .replace(/[a-zA-Z]:\\[^\s"'<>|]*/g, "[路径]")
    .replace(/\\\\[^\s"'<>|]+/g, "[路径]")
    .replace(/\/(?:Users|home|var|tmp|private|mnt|Volumes|opt|etc|root)\/[^\s"'<>|]*/g, "[路径]")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.slice(0, 60) || "处理异常";
}

export async function startEngine({root, signal, status, job, share, stop, report}) {
  const check = () => signal.throwIfAborted();
  const needsNewWatcher = error => error.code === "room_folder_changed" || error.code === "offline_watching";
  check();
  let current, tail = Promise.resolve();
  const cutter = await createRecordingCutter({MB, root, signal, checkClip: clipProblem,
    onProgress({stage, percent, index, total, clipPercent}) {
      if (stage === "analyzing") {
        current.update("分析中 · " + percent + "%", {busy: true});
      } else {
        current.total = total;
        current.update(clipPercent >= 100 ? "正在保存第 " + index + "/" + total + " 段"
          : "剪辑 " + index + "/" + total + (clipPercent == null ? "" : " · " + clipPercent + "%"), {busy: true});
      }
      current.send(stage, percent);
    }});
  check();

  function mode(entry) {
    return entry.exportMode === "copy" ? "原画剪辑" : "重编码 · " + entry.fallbackReason;
  }

  async function process({file, handle}, task) {
    check();
    current = task;
    const {update, send, time} = task;
    send("analyzing");
    update("读取音视频", {busy: true});
    const rejected = new Set();
    let finished = false, failed = 0, lastFailReason = "";
    function publishResult() {
      if (finished) {
        const nextStage = rejected.size ? "retry" : failed ? "failed" : "done";
        send(nextStage, 100, nextStage === "done" ? "" : lastFailReason);
      }
    }
    function onFailure({stage, index, error, entry}) {
      failed++;
      lastFailReason = sanitizeCutFailureReason(error);
      if (stage === "manifest") {
        lastFailReason = "剪辑记录写入失败";
        return job(entry.name)((entry.saved ? "成片已保存 · " : "") + lastFailReason + " · 未投递 · " + sanitizeCutFailureReason(error));
      }
      if (stage === "verification") {
        return job(entry.name)(mode(entry) + (entry.saved ? " · 已保存 · " : " · ") + error.message);
      }
      job("片段 " + index)("处理失败 · " + error.message);
    }
    async function onSaved({entry, artifact, metadata}) {
      const {index} = entry;
      update("第 " + index + "/" + task.total + " 段已保存");
      send("cutting", 100 * index / task.total);
      const row = job(entry.name);
      const operationId = crypto.randomUUID();
      const submit = async () => {
        check();
        row("正在读取成片 · " + formatBytes(artifact.size), {busy: true});
        try {
          await share(artifact, {...metadata, operationId}, signal, bytes => {
            if (signal.aborted) return;
            row(bytes >= artifact.size ? "正在加入复盘清单" : "校验成片 · " + percent(bytes, artifact.size), {busy: true});
          });
          check();
          rejected.delete(index);
          row(mode(entry) + " · 已交给复盘清单");
        } catch (error) {
          if (signal.aborted) return;
          if (needsNewWatcher(error)) return stop(error.message, error.code);
          lastFailReason = sanitizeCutFailureReason(error);
          if (error.code === "saved_clip_changed") {
            rejected.delete(index);
            failed++;
            row("成片已更改，已停止发送。检查文件后可点「上传整段」。");
          } else {
            rejected.add(index);
            row(mode(entry) + " · 已保存 · " + error.message, {retry: submit});
          }
        }
        publishResult();
      };
      await submit();
    }
    const {manifest, status} = await cutter.save({file, handle, time, onFailure, onSaved});
    if (status === "empty") {
      send("empty", 100);
      return update("未发现战斗");
    }
    finished = true;
    publishResult();
    update("已保存 " + manifest.clips.filter(clip => clip.saved).length + " 段" + (failed ? " · 失败 " + failed + " 段" : ""));
  }

  function enqueue(item) {
    const discoveryMark = performance.now();
    const now = Date.now(), modified = item.file.lastModified;
    const completedAt = modified <= now && now - modified <= 90000 ? modified : now;
    const durationMs = Math.round(item.meta.duration * 1000);
    const id = crypto.randomUUID();
    const update = job(item.file.name, id);
    const time = {id, completedAt, start: completedAt - durationMs, source: "live_start"};
    function send(stage, percent = 0, reason = "") {
      if (!signal.aborted) {
        report({
          id,
          completedAt,
          discoveryMark,
          durationMs,
          stage,
          percent: Math.min(100, Math.floor(percent / 10) * 10),
          ...(reason ? {reason} : {}),
        });
      }
    }
    send("queued");
    update("等待分析", {busy: true});
    tail = tail.then(() => process(item, {update, send, time})).catch(error => {
      if (signal.aborted) return;
      send("failed", 0, sanitizeCutFailureReason(error));
      update(error.message);
    });
  }

  const watcher = createDirectoryWatcher({
    trackReplacements: true,
    probeFile: file => probeRecordingFile(file, MB),
    onReady: enqueue,
    onPermissionLost: () => stop("目录授权已失效，请重新选择"),
    onStatus: state => {
      if (signal.aborted || !state.watching) return;
      const ignored = state.tracked.find(entry => entry.state === "ignored");
      status(ignored ? "无法读取 · " + ignored.name : "正在监听 · " + root.name);
    },
    onError(error) {
      if (signal.aborted) return;
      if (needsNewWatcher(error)) {
        stop(error.message, error.code);
      } else {
        status(error.message);
      }
    },
  });
  signal.addEventListener("abort", () => watcher.stop(), {once: true});
  await watcher.start({name: root.name, entries: () => recordings(root, signal),
    queryPermission: () => root.queryPermission({mode: "readwrite"})});
  return {pollNow: () => watcher.pollNow()};
}
