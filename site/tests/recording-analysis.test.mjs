import assert from "node:assert/strict";
import {test} from "node:test";
import {analyzeRecording, recordingSummary} from "../recording-analysis.mjs";
import {DISPLAY_GROUPS} from "../lab-display-groups.mjs";

function completedRecording({duration = 100, audioOffset = 0, candidates = []} = {}) {
  const frameSeconds = 0.04;
  const scoreFrames = Math.ceil(duration / frameSeconds);
  const groupCount = DISPLAY_GROUPS.length;
  const step = Math.max(0.05, duration / 72000);
  return {
    status: "complete", duration, origin: 2.125, audioOffset, audioDuration: duration,
    model: "efficientsed", threshold: 0.2,
    selected: 1, outputAudioTrackIndex: 0, tracks: [{codec: "opus"}, {codec: "aac"}],
    candidates, frameSeconds, scoreFrames, grenadeScores: new Float32Array(scoreFrames),
    waveform: {step, peaks: new Array(Math.ceil(duration / step)).fill(0.231)},
    scoreTimeline: {groupCount, groupScoreFrames: scoreFrames, frameSeconds, audioOffset,
      audioDuration: duration, groupScores: new Float32Array(scoreFrames * groupCount)},
  };
}

test("the helper keeps both full-resolution candidate lists but no page decisions or media handles", () => {
  const raw = [{start: 12.1234567, end: 18}, {start: 40, end: 46}, {start: 85, end: 99}];
  const candidates = raw.map(clip => ({...clip, selected: false, excluded: true, provisional: false}));
  const record = completedRecording({audioOffset: 2, candidates});
  record.grenadeScores.fill(0.5, 1100, 1105);
  record.file = {name: "private.mkv"};
  record.tracks[0].input = {file: record.file};
  const summary = recordingSummary(record);
  assert.deepEqual(summary.rawCandidates, raw);
  assert.deepEqual(summary.roomCandidates, [{start: raw[0].start, end: 61}, raw[2]]);
  assert.equal(summary.strategy, "room-cut-v3");
  assert.equal(summary.origin, 2.125);
  assert.equal(summary.duration, 100);
  assert.equal(summary.analysisAudioTrackIndex, 1);
  assert.equal(summary.outputAudioTrackIndex, 0);
  assert.deepEqual(summary.tracks, [{codec: "opus"}, {codec: "aac"}]);
  assert.equal(summary.audioOffset, 2);
  assert.equal(summary.audioDuration, 100);
  assert.doesNotMatch(JSON.stringify(summary), /private.mkv|selected|excluded|provisional/);
  candidates[0].start = 1;
  assert.equal(summary.rawCandidates[0].start, raw[0].start);
});

test("a long recording keeps isolated peaks in video time even when audio starts later", () => {
  const record = completedRecording({duration: 3600, audioOffset: 1.8});
  const {groupScores, groupCount} = record.scoreTimeline;
  const gunshot = DISPLAY_GROUPS.findIndex(group => group.id === "gunshot");
  groupScores[gunshot] = 0.7774;
  groupScores[2 * groupCount + gunshot] = 0.05;
  groupScores[record.scoreFrames * groupCount - groupCount + gunshot] = 1;
  record.waveform.peaks[36] = 0.8914;
  const summary = recordingSummary(record);
  assert.equal(summary.waveform.length, 2000);
  assert.equal(summary.gunshot.length, 2000);
  assert.deepEqual(summary.waveform.slice(0, 3), [0.231, 0.891, 0.231]);
  assert.deepEqual(summary.gunshot.slice(0, 3), [0, 0.777, 0]);
  assert.equal(summary.gunshot.at(-1), 0);
  assert.deepEqual([summary.rawCandidates, summary.roomCandidates], [[], []]);
  assert.ok(Buffer.byteLength(JSON.stringify(summary)) < 46_000);
});

test("dense recordings use fewer display buckets without dropping a range or changing its timestamp", () => {
  const candidates = Array.from({length: 560}, (_, i) => ({start: i * 40 + 0.125, end: i * 40 + 10.875}));
  const record = completedRecording({duration: 22500, candidates});
  record.scoreTimeline.groupScores.fill(0.675);
  const summary = recordingSummary(record);
  assert.deepEqual(summary.rawCandidates, candidates);
  assert.deepEqual(summary.roomCandidates, candidates);
  assert.ok(summary.waveform.length > 0 && summary.waveform.length < 2000);
  assert.equal(summary.waveform.length, summary.gunshot.length);
  assert.ok(Buffer.byteLength(JSON.stringify(summary)) <= 46_000);
});

test("when ranges alone exceed the disk budget the helper receives every range and a usable overview", () => {
  const candidates = Array.from({length: 760}, (_, i) => ({start: i * 40 + 0.125, end: i * 40 + 10.875}));
  assert.ok(Buffer.byteLength(JSON.stringify([candidates, candidates])) > 50_000);
  const summary = recordingSummary(completedRecording({duration: 30440, candidates}));
  assert.deepEqual(summary.rawCandidates, candidates);
  assert.deepEqual(summary.roomCandidates, candidates);
  assert.equal(summary.waveform.length, 256);
  assert.equal(summary.gunshot.length, 256);
});

test("an interrupted analysis never publishes a partial result", async () => {
  await assert.rejects(analyzeRecording({signal: AbortSignal.abort()}), {name: "AbortError"});
  assert.throws(() => recordingSummary({status: "failed", error: "read failure"}), /read failure/);
});
