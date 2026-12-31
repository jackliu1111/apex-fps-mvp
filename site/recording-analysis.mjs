import {createBrowserAnalysis} from "./browser-analysis.mjs";
import {roomCandidates} from "./room-candidates.mjs";
import {waveformColumns} from "./audio-peaks.mjs";
import {groupScoreColumns} from "./waveform-layers.mjs";
import {DISPLAY_GROUPS} from "./lab-display-groups.mjs";

const gunshotIndex = DISPLAY_GROUPS.findIndex(group => group.id === "gunshot");
const maxBuckets = 2000;
const minOverviewBuckets = 256;
const analysisBytes = 50_000 - 4000; // Reserve space for the helper's source version and delivery references.
const peak = value => Math.round((value ?? 0) * 1000) / 1000;

export function recordingSummary(record) {
  if (record.status !== "complete") throw Error(record.error || "分析未完成");
  const {duration, origin, selected, outputAudioTrackIndex, audioOffset, audioDuration, model, threshold} = record;
  const summary = {
    duration, origin, analysisAudioTrackIndex: selected, outputAudioTrackIndex,
    tracks: record.tracks.map(track => ({codec: track.codec ?? ""})),
    audioOffset, audioDuration, model, threshold, strategy: "room-cut-v3",
    rawCandidates: record.candidates.map(({start, end}) => ({start, end})),
    roomCandidates: roomCandidates(record),
    waveform: [], gunshot: [],
  };

  // Two peaks per bucket, each at most six bytes including a comma. Never round or trim candidates.
  const room = analysisBytes - new TextEncoder().encode(JSON.stringify(summary)).length;
  const width = Math.min(maxBuckets, record.waveform.peaks.length, Math.max(minOverviewBuckets, Math.floor(room / 12)));
  summary.waveform = waveformColumns(record.waveform, 0, duration, width).map(peak);
  summary.gunshot = groupScoreColumns(record.scoreTimeline, 0, duration, width).map(scores => peak(scores?.[gunshotIndex]));
  return summary;
}

export function createRecordingAnalyzer({MB, signal = new AbortController().signal, onProgress = () => {}}) {
  signal.throwIfAborted();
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
    signal.throwIfAborted();
    const [record] = await analysis.importFiles([file]);
    try {
      await analysis.whenIdle();
      signal.throwIfAborted();
      return recordingSummary(record);
    } finally {
      if (!disposing) analysis.remove(record.id);
    }
  }
  return {analyze, dispose};
}

export async function analyzeRecording({MB, file, signal, onProgress}) {
  const analyzer = createRecordingAnalyzer({MB, signal, onProgress});
  try {
    return await analyzer.analyze(file);
  } finally {
    await analyzer.dispose();
  }
}
