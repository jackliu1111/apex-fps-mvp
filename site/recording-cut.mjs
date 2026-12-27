import {createBrowserAnalysis} from "./browser-analysis.mjs";
import {createBrowserConverter} from "./browser-export.mjs";
import {clipName, cutMetadata, newRecordingDirectory, openOutput, savedClipProblem, saveManifest} from "./auto-cut-files.mjs";
import {roomCandidates} from "./room-candidates.mjs";

// The one-recording entry point has no delivery callback or room state.
export async function saveLocalRecording({MB, root, file, handle, time, signal, onProgress}) {
  const cutter = await createRecordingCutter({MB, root, signal, onProgress});
  try {
    return await cutter.save({file, handle, time});
  } finally {
    await cutter.dispose();
  }
}

// The directory watcher serializes calls to save() and reuses the analysis worker.
export async function createRecordingCutter({MB, root, signal = new AbortController().signal,
  onProgress = () => {}, checkClip = savedClipProblem}) {
  const check = () => signal.throwIfAborted();
  check();
  const output = await openOutput(root, {signal});
  check();
  const analysis = createBrowserAnalysis({MB, onChange(record) {
    if (!signal.aborted && record.status === "analyzing" && record.duration) {
      onProgress({stage: "analyzing", percent: Math.floor(100 * record.processedUntil / record.duration)});
    }
  }});
  let disposing;
  function dispose() {
    signal.removeEventListener("abort", dispose);
    return disposing ??= analysis.dispose();
  }
  signal.addEventListener("abort", dispose, {once: true});

  async function analyze(file) {
    const [record] = await analysis.importFiles([file]);
    try {
      await analysis.whenIdle();
      check();
      if (record.status !== "complete") throw Error(record.error || "分析未完成");
      const {duration, origin, outputAudioTrackIndex} = record;
      return {duration, origin, outputAudioTrackIndex, candidates: roomCandidates(record)};
    } finally {
      if (!disposing) analysis.remove(record.id);
    }
  }

  async function save({file, handle, time, onFailure, onSaved}) {
    const verify = async () => {
      check();
      if (!handle) return;
      const next = await handle.getFile();
      check();
      if (file.size !== next.size || file.lastModified !== next.lastModified) throw Error("原片变化，等待重新接入");
    };
    const {id, completedAt, start, source = "live_start"} = time ?? {};
    if (typeof id !== "string" || !id.trim() || !Number.isFinite(completedAt) || (start != null && !Number.isFinite(start))) {
      throw Error("缺少录像任务编号或时间无效");
    }
    await verify();
    const {duration, origin, outputAudioTrackIndex, candidates} = await analyze(file);
    await verify();
    const durationMs = Math.round(duration * 1000);
    const manifest = {source: file.name, size: file.size, modified: file.lastModified, durationMs,
      time: {id, completedAt, start: start ?? completedAt - durationMs, source},
      outputAudioTrackIndex, strategy: "room-cut-v3", clips: []};
    const failures = [];
    if (!candidates.length) return {status: "empty", manifest, failures, directoryHandle: null};
    const directoryHandle = await newRecordingDirectory(output, file.name, manifest.time);
    const convert = createBrowserConverter({MB, preferPacketCopy: true, outputName: ({index, clip}) => clipName(file.name, index, clip)});
    const total = candidates.length;
    for (const [i, clip] of candidates.entries()) {
      check();
      const index = i + 1;
      function fail(stage, error, entry) {
        failures.push({stage, index, message: error.message || String(error), saved: !!entry?.saved, name: entry?.name});
        onFailure?.({stage, index, error, entry});
      }
      onProgress({stage: "cutting", index, total, percent: 100 * i / total});
      let result;
      try {
        result = await convert({batch: {audio: {trackIndex: outputAudioTrackIndex}}, source: {file, origin, directoryHandle},
          clip, index: i, signal, onProgress: value => {
            if (!signal.aborted) onProgress({stage: "cutting", index, total, clipPercent: Math.floor(value * 100),
              percent: 100 * (i + value) / total});
          }});
      } catch (error) {
        await verify();
        fail("cutting", error);
        continue;
      }
      const metadata = cutMetadata(manifest.time, clip, result.actualRange);
      const {name, exportMode, fallbackReason, measuredDuration, bytes, saved} = result;
      const verificationError = checkClip(result);
      const entry = {name, index, ...metadata.autoCut, exportMode, fallbackReason,
        bytes, measuredDurationMs: measuredDuration == null ? null : Math.round(measuredDuration * 1000),
        saved, verificationError};
      manifest.clips.push(entry);
      try {
        await saveManifest(directoryHandle, manifest, {signal});
      } catch (error) {
        await verify();
        fail("manifest", error, entry);
        continue;
      }
      await verify();
      if (verificationError) {
        fail("verification", new Error(verificationError), entry);
        continue;
      }
      await onSaved?.({entry, artifact: result.artifact, metadata});
    }
    check();
    return {status: failures.length ? "failed" : "done", manifest, failures, directoryHandle};
  }
  return {save, dispose};
}
