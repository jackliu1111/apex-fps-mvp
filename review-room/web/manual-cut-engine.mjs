import * as MB from "/assets/vendor/mediabunny.mjs";
import {createBrowserAnalysis} from "/cut/browser-analysis.mjs";
import {createBrowserConverter} from "/cut/browser-export.mjs";
import {clipName} from "./auto-cut-files.mjs";

export async function analyzeRecording(file, signal, progress) {
  signal.throwIfAborted();
  const analysis = createBrowserAnalysis({MB, onChange(record) {
    if (!signal.aborted && record.status === "analyzing" && record.duration) {
      progress(record.processedUntil / record.duration);
    }
  }});
  const cancel = () => { for (const record of analysis.records) analysis.stop(record.id); };
  signal.addEventListener("abort", cancel, {once: true});
  try {
    const [record] = await analysis.importFiles([file]);
    await analysis.whenIdle();
    signal.throwIfAborted();
    if (record.status !== "complete") throw Error(record.error || "分析未完成");
    const {origin, outputAudioTrackIndex, candidates} = record;
    return {file, origin, outputAudioTrackIndex, candidates};
  } finally {
    signal.removeEventListener("abort", cancel);
    await analysis.dispose();
  }
}

// Like the workspace, re-encode from the selected start instead of copying the
// preceding keyframe interval. Only this temporary file may enter the room.
const convert = createBrowserConverter({MB, outputName: ({index, clip}) => clipName("选片", index, clip)});

export async function trimSelection(record, index, directoryHandle, signal, onProgress) {
  const clip = record.candidates[index];
  const result = await convert({
    batch: {audio: {trackIndex: record.outputAudioTrackIndex}},
    source: {file: record.file, origin: record.origin, directoryHandle},
    clip, index, signal, onProgress,
  });
  try {
    signal.throwIfAborted();
    if (result.verificationError) throw Error(result.verificationError);
    if (!result.saved || !result.artifact) throw Error("临时剪辑未写入完成");
    if (!(result.measuredDuration > 0 && Math.abs(result.measuredDuration - (clip.end - clip.start)) <= 1)) {
      throw Error("剪辑时长校验失败");
    }
    return result.artifact;
  } catch (error) {
    await directoryHandle.removeEntry(result.name).catch(() => {});
    throw error;
  }
}
