import * as MB from "/assets/vendor/mediabunny.mjs";
import {createBrowserAnalysis} from "/cut/browser-analysis.mjs";
import {createBrowserConverter, UnsupportedOutputCodecError} from "/cut/browser-export.mjs";
import {clipName} from "./auto-cut-files.mjs";
import {roomCandidates} from "./room-candidates.mjs";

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
    const {origin, duration, outputAudioTrackIndex} = record;
    return {file, origin, duration, outputAudioTrackIndex, candidates: roomCandidates(record)};
  } finally {
    signal.removeEventListener("abort", cancel);
    await analysis.dispose();
  }
}

const convert = createBrowserConverter({MB, outputName: ({index, clip, format}) => clipName("选片", index, clip, format)});

export async function trimSelection(record, index, directoryHandle, signal, onProgress) {
  const clip = record.candidates[index];
  const encode = format => convert({
    batch: {audio: {trackIndex: record.outputAudioTrackIndex}, output: {format}},
    source: {file: record.file, origin: record.origin, directoryHandle},
    clip, index, signal, onProgress,
  });
  const result = await encode("mp4").catch(error => {
    if (!(error instanceof UnsupportedOutputCodecError)) throw error;
    return encode("webm");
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
