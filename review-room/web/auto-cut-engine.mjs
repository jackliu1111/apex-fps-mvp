import * as MB from "/assets/vendor/mediabunny.mjs";
import {createBrowserAnalysis} from "/cut/browser-analysis.mjs";
import {createBrowserConverter} from "/cut/browser-export.mjs";
import {createDirectoryWatcher} from "/cut/directory-watcher.mjs";
import {probeRecordingFile} from "/cut/recording-probe.mjs";
import {clipName, clipProblem, cutMetadata, newRecordingDirectory, openOutput, recordings, saveManifest} from "./auto-cut-files.mjs";
import {roomCandidates} from "./room-candidates.mjs";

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
  check();
  const output = await openOutput(root, {signal});
  check();
  let current, tail = Promise.resolve();
  const analysis = createBrowserAnalysis({MB, onChange(record) {
    if (!signal.aborted && record.status === "analyzing" && record.duration) {
      const percent = Math.floor(100 * record.processedUntil / record.duration);
      current.update("分析中 · " + percent + "%");
      current.send("analyzing", percent);
    }
  }});

  async function process({file, handle}, task) {
    check();
    current = task;
    const {update, send, time} = task;
    send("analyzing");
    update("读取音视频");
    const fresh = await handle.getFile();
    check();
    if (file.size !== fresh.size || file.lastModified !== fresh.lastModified) throw Error("原片变化，等待重新接入");
    const [record] = await analysis.importFiles([file]);
    await analysis.whenIdle();
    check();
    if (record.status !== "complete") throw Error(record.error || "分析未完成");
    const {duration, origin, outputAudioTrackIndex} = record;
    const candidates = roomCandidates(record);
    analysis.remove(record.id);

    const verify = async () => {
      const next = await handle.getFile();
      check();
      if (file.size !== next.size || file.lastModified !== next.lastModified) throw Error("原片变化，等待重新接入");
    };
    await verify();
    if (!candidates.length) {
      send("empty", 100);
      return update("未发现战斗");
    }
    const directoryHandle = await newRecordingDirectory(output, file.name, time);
    const manifest = {source: file.name, size: file.size, modified: file.lastModified,
      durationMs: Math.round(duration * 1000), time, outputAudioTrackIndex, strategy: "room-cut-v3", clips: []};
    const convert = createBrowserConverter({MB, preferPacketCopy: true, outputName: ({index, clip}) => clipName(file.name, index, clip)});
    const rejected = new Set();
    let finished = false, failed = 0, lastFailReason = "";
    function publishResult() {
      if (finished) {
        const nextStage = rejected.size ? "retry" : failed ? "failed" : "done";
        send(nextStage, 100, nextStage === "done" ? "" : lastFailReason);
      }
    }
    async function exportClip(index, clip) {
      const count = (index + 1) + "/" + candidates.length;
      send("cutting", 100 * index / candidates.length);
      update("剪辑 " + count);
      const result = await convert({batch: {audio: {trackIndex: outputAudioTrackIndex}}, source: {file, origin, directoryHandle}, clip, index, signal,
        onProgress: value => { if (!signal.aborted) {
          update("剪辑 " + count + " · " + Math.floor(value * 100) + "%");
          send("cutting", 100 * (index + value) / candidates.length);
        } }});
      const metadata = cutMetadata(time, clip, result.actualRange);
      const {exportMode, fallbackReason, measuredDuration, bytes} = result;
      const mode = exportMode === "copy" ? "原画剪辑" : "重编码 · " + fallbackReason;
      const problem = clipProblem(result);
      manifest.clips.push({name: result.name, index: index + 1, ...metadata.autoCut, exportMode, fallbackReason,
        bytes, measuredDurationMs: measuredDuration == null ? null : Math.round(measuredDuration * 1000),
        saved: result.saved, verificationError: problem});
      try {
        await saveManifest(directoryHandle, manifest, {signal});
      } catch (error) {
        check();
        failed++;
        lastFailReason = "剪辑记录写入失败";
        return job(result.name)((result.saved ? "成片已保存 · " : "") + lastFailReason + " · 未投递 · " + sanitizeCutFailureReason(error));
      }
      check();
      if (problem) {
        failed++;
        lastFailReason = sanitizeCutFailureReason(problem);
        return job(result.name)(mode + (result.saved ? " · 已保存 · " : " · ") + problem);
      }
      await verify();
      const row = job(result.name);
      const operationId = crypto.randomUUID();
      const submit = async () => {
        check();
        row("校验成片");
        try {
          await share(result.artifact, {...metadata, operationId}, signal);
          rejected.delete(index);
          row(mode + " · 已交给复盘清单");
        } catch (error) {
          rejected.add(index);
          lastFailReason = sanitizeCutFailureReason(error);
          if (!signal.aborted) row(mode + " · 已保存 · " + error.message, submit);
        }
        publishResult();
      };
      await submit();
    }
    for (const [index, clip] of candidates.entries()) {
      check();
      try {
        await exportClip(index, clip);
      } catch (error) {
        check();
        await verify();
        failed++;
        lastFailReason = sanitizeCutFailureReason(error);
        job("片段 " + (index + 1))("处理失败 · " + error.message);
      }
    }
    finished = true;
    publishResult();
    update("已保存 " + manifest.clips.length + " 段" + (failed ? " · 失败 " + failed + " 段" : ""));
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
    update("等待分析");
    tail = tail.then(() => process(item, {update, send, time})).catch(error => {
      if (signal.aborted) return;
      for (const record of [...analysis.records]) analysis.remove(record.id);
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
    onError: error => { if (!signal.aborted) status(error.message); },
  });
  signal.addEventListener("abort", () => { watcher.stop(); void analysis.dispose(); }, {once: true});
  await watcher.start({name: root.name, entries: () => recordings(root, signal),
    queryPermission: () => root.queryPermission({mode: "readwrite"})});
  return {pollNow: () => watcher.pollNow()};
}
