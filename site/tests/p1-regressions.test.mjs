import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { createLiveAudioHistory } from '../live-audio-history.mjs';
import { createLiveMonitorEngine, LIVE_MONITOR_STATES } from '../live-monitor-engine.mjs';
import { DEFAULT_MODEL, defaultModelRegistry } from '../model-registry.mjs';
import {
  alignRecordingToLiveSession,
  mapLiveHistoryToMaster,
  selectAnchorRanges,
  ENVELOPE_STEP_SECONDS,
} from '../audio-aligner.mjs';
import { createAnalysisQueue } from '../analysis-queue.mjs';
import { candidatesFromScores, createBrowserAnalysis } from '../browser-analysis.mjs';
import { projectRecordingLibrary } from '../recording-library-projection.mjs';
import {
  resolveReviewPrimaryAction,
  dispatchReviewPrimaryAction,
} from '../split-workspace-controller.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const siteDir = path.resolve(__dirname, '..');

function loadWorkletProcessor() {
  const code = fs.readFileSync(path.join(siteDir, 'live-audio-processor.js'), 'utf8');
  let RegisteredCtor = null;
  const posted = [];
  class FakeAudioWorkletProcessor {
    constructor() {
      this.port = {
        onmessage: null,
        postMessage: (msg) => posted.push(msg),
      };
    }
  }
  const sandbox = {
    AudioWorkletProcessor: FakeAudioWorkletProcessor,
    sampleRate: 32000,
    registerProcessor: (_name, ctor) => {
      RegisteredCtor = ctor;
    },
    Float32Array,
    Math,
  };
  vm.runInNewContext(code, sandbox);
  assert.ok(RegisteredCtor, 'LiveAudioProcessor should register');
  return { ProcessorCtor: RegisteredCtor, posted };
}

test('#78: worklet reset on pause/resume prevents pre-pause audio from splicing into resumed windows', () => {
  const { ProcessorCtor, posted } = loadWorkletProcessor();
  const proc = new ProcessorCtor({ processorOptions: { targetRate: 32000, windowSeconds: 10, hopSeconds: 2 } });

  const blockSize = 128;
  const loudBlock = new Float32Array(blockSize).fill(0.8);
  const quietBlock = new Float32Array(blockSize).fill(0.01);

  // Feed 6 seconds of loud audio (0.8)
  const sixSecBlocks = (32000 * 6) / blockSize;
  for (let i = 0; i < sixSecBlocks; i++) proc.process([[loudBlock]]);

  // Pause & reset (as live-monitor-engine does on playback gate)
  proc.port.onmessage({ data: { type: 'pause', value: true } });
  proc.port.onmessage({ data: { type: 'reset' } });
  posted.length = 0;

  // Resume (reset + unpause) and feed 2 seconds of quiet audio (0.01)
  proc.port.onmessage({ data: { type: 'reset' } });
  proc.port.onmessage({ data: { type: 'pause', value: false } });
  const twoSecBlocks = (32000 * 2) / blockSize;
  for (let i = 0; i < twoSecBlocks; i++) proc.process([[quietBlock]]);

  const windows = posted.filter((m) => m.type === 'window');
  assert.equal(windows.length, 1, 'should emit exactly one 2s window after resume');
  assert.equal(windows[0].coveredSeconds, 2);

  let maxAbs = 0;
  for (let i = 0; i < windows[0].waveform.length; i++) {
    const a = Math.abs(windows[0].waveform[i]);
    if (a > maxAbs) maxAbs = a;
  }
  assert.ok(maxAbs <= 0.011, `expected no pre-pause 0.8 audio in resumed window, got maxAbs=${maxAbs}`);
});

test('#78 & #82: live-monitor-engine resets worklet on playback gate and transitions to ERROR on worker failure', async () => {
  const workletMessages = [];
  let workletPort = null;
  let lastWorker = null;
  let fakeNow = 100000;

  class FakeAudioContext {
    constructor() {
      this.audioWorklet = { addModule: async () => {} };
      this.destination = {};
    }
    async resume() {}
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} }; }
    async close() {}
  }
  class FakeAudioWorkletNode {
    constructor() {
      this.port = {
        onmessage: null,
        postMessage: (msg) => workletMessages.push(msg),
      };
      workletPort = this.port;
    }
    connect() {}
    disconnect() {}
  }
  class FakeWorker {
    constructor() {
      this.onmessage = null;
      this.onerror = null;
      lastWorker = this;
    }
    postMessage(msg) {
      this.lastMsg = msg;
    }
    terminate() {
      this.terminated = true;
    }
  }

  const fakeTrack = {
    label: 'System Audio',
    stop() {},
    addEventListener() {},
    removeEventListener() {},
  };
  const fakeStream = {
    getAudioTracks: () => [fakeTrack],
    getVideoTracks: () => [],
    getTracks: () => [fakeTrack],
  };

  const spec = defaultModelRegistry.get(DEFAULT_MODEL);
  const engine = createLiveMonitorEngine({
    mediaDevices: { getDisplayMedia: async () => fakeStream },
    AudioContext: FakeAudioContext,
    AudioWorkletNode: FakeAudioWorkletNode,
    Worker: FakeWorker,
    now: () => fakeNow,
    fetch: async () => ({
      ok: true,
      json: async () => ({
        modelId: spec.id,
        classes: ['Speech', 'Gunshot, gunfire', 'Machine gun'],
        sampleRate: spec.sampleRate,
        windowSeconds: spec.windowSeconds,
        framesPerWindow: spec.framesPerWindow,
        frameSeconds: spec.frameSeconds,
        sha256: 'abc',
        bytes: 100,
        modelFile: 'model.onnx',
      }),
    }),
  });

  await engine.start();
  assert.equal(engine.getState().status, LIVE_MONITOR_STATES.LISTENING);

  // Trigger playback gate pause and resume -> must send reset messages
  engine.setPlaybackGate(true);
  assert.equal(engine.getState().status, LIVE_MONITOR_STATES.PAUSED_LOOPBACK);
  assert.ok(workletMessages.some((m) => m.type === 'reset'), 'pause should send reset to worklet');

  workletMessages.length = 0;
  fakeNow += 5000;
  engine.setPlaybackGate(false);
  assert.equal(engine.getState().status, LIVE_MONITOR_STATES.LISTENING);
  assert.ok(workletMessages.some((m) => m.type === 'reset'), 'resume should send reset to worklet');

  // Trigger a window with coveredSeconds = 2, then simulate worker returning error
  fakeNow += 2000;
  workletPort.onmessage({
    data: {
      type: 'window',
      waveform: new Float32Array(320000),
      coveredSeconds: 2,
    },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(lastWorker && lastWorker.lastMsg, 'worker should receive inference request');

  lastWorker.onmessage({ data: { id: lastWorker.lastMsg.id, type: 'error', message: 'ONNX runtime crash' } });
  const errState = engine.getState();
  assert.equal(errState.status, LIVE_MONITOR_STATES.ERROR, 'worker error must transition engine status to ERROR');
  assert.equal(errState.error, 'ONNX runtime crash');
  assert.equal(errState.active, false);

  await engine.dispose();
});

test('#79: early live windows anchor frame timestamps from window end without +6s/+8s right-shift', () => {
  const startEpochMs = 100000;
  const wallEndMs = 104000; // 4s after start
  const frames = 250;
  const groupCount = 4;
  const frameGroupScores = new Float32Array(frames * groupCount);
  const frameGunshotScores = new Float32Array(frames * 2);

  // Place peak at real +3.0s -> 1.0s before wallEndMs -> frame index 225 (25 frames from end)
  for (let f = 224; f <= 226; f++) {
    frameGroupScores[f * groupCount + 0] = 0.95;
    frameGunshotScores[f * 2 + 0] = 0.95;
  }

  const mapped = mapLiveHistoryToMaster({
    liveHistory: {
      startEpochMs,
      envStepSeconds: ENVELOPE_STEP_SECONDS,
      envPeaks: new Float32Array(200),
      envRms: new Float32Array(200),
      scoreWindows: [{
        wallStartMs: startEpochMs,
        wallEndMs,
        scores: [0.95, 0],
        groupScores: [0.95, 0, 0, 0],
        frameGroupScores,
        frameGunshotScores,
        frameSeconds: 0.04,
      }],
    },
    duration: 20,
    masterStartEpochMs: startEpochMs,
  });

  // Find peak time in scoreTimeline (0.2s bins)
  const gs = mapped.scoreTimeline.groupScores;
  const gStride = mapped.scoreTimeline.groupCount;
  let bestGroupBin = -1;
  let bestGroupVal = 0;
  for (let b = 0; b < gs.length / gStride; b++) {
    if (gs[b * gStride] > bestGroupVal) {
      bestGroupVal = gs[b * gStride];
      bestGroupBin = b;
    }
  }
  const peakGroupTimeSec = bestGroupBin * mapped.scoreTimeline.frameSeconds;
  assert.ok(
    Math.abs(peakGroupTimeSec - 3.0) <= 0.25,
    `expected scoreTimeline peak near 3.0s, got ${peakGroupTimeSec}s`,
  );

  // Find peak time in frame-level gunshot scores (0.04s bins)
  let bestScoreBin = -1;
  let bestScoreVal = 0;
  for (let b = 0; b < mapped.scoreFrames; b++) {
    if (mapped.scores[b * 2] > bestScoreVal) {
      bestScoreVal = mapped.scores[b * 2];
      bestScoreBin = b;
    }
  }
  const peakScoreTimeSec = bestScoreBin * mapped.frameSeconds;
  assert.ok(
    Math.abs(peakScoreTimeSec - 3.0) <= 0.1,
    `expected frame gunshot score peak near 3.0s, got ${peakScoreTimeSec}s`,
  );
});

test('#80: mid-recording live monitor start finds valid anchors and achieves exact alignment', async () => {
  const duration = 600;
  const step = ENVELOPE_STEP_SECONDS; // 0.02s
  const masterStartEpochMs = 1_000_000;
  const liveStartEpochMs = masterStartEpochMs + 400_000; // live starts at t=400s
  const liveDurationSec = 120; // live covers [400s..520s]

  // Build deterministic non-periodic high-variance audio envelope in [420s..500s]
  const masterTotalBins = Math.round(duration / step);
  const masterEnv = new Float32Array(masterTotalBins);
  for (let i = Math.round(420 / step); i < Math.round(500 / step); i++) {
    const t = i * step;
    masterEnv[i] = 0.25 + 0.2 * Math.sin(t * 1.7) * Math.cos(t * 0.53) + 0.15 * Math.sin(t * 4.3);
  }
  const liveStartBin = Math.round(400 / step);
  const liveBins = Math.round(liveDurationSec / step);
  const liveEnv = masterEnv.slice(liveStartBin, liveStartBin + liveBins);

  const anchors = selectAnchorRanges({
    liveEnv,
    liveStartEpochMs,
    coarseStartEpochMs: masterStartEpochMs,
    duration,
    stepSeconds: step,
  });
  assert.ok(anchors.length > 0 && anchors[0].startSec >= 390 && anchors[0].startSec <= 515,
    `expected anchor inside [390, 515], got ${anchors[0]?.startSec}`);

  const aligned = await alignRecordingToLiveSession({
    file: { lastModified: masterStartEpochMs + duration * 1000 },
    duration,
    liveHistory: {
      startEpochMs: liveStartEpochMs,
      envStepSeconds: step,
      envPeaks: liveEnv,
      envRms: liveEnv,
      scoreWindows: [],
    },
    extractSlice: async ({ startSec, spanSec }) => {
      const b0 = Math.round(startSec / step);
      const len = Math.round(spanSec / step);
      return masterEnv.slice(b0, b0 + len);
    },
  });

  assert.equal(aligned.confidence, 'exact', `expected exact alignment, got ${aligned.confidence} (corr=${aligned.correlation})`);
  assert.ok(aligned.correlation >= 0.95, `expected high correlation, got ${aligned.correlation}`);
  assert.ok(Math.abs(aligned.offsetMs) <= 40, `expected near-zero offset, got ${aligned.offsetMs}ms`);
});

test('#81: frame-level live scores avoid 30s inflation and partial live coverage does not mark recording 100% complete', async () => {
  // Part A: Sustained combat burst at t=20.0s..20.6s (0.6s burst) should produce ~10.6s candidate [15s, 25.6s], NOT 30s [5s, 35s]
  const frames = 250;
  const scoreWindows = [];
  for (let wEnd = 20; wEnd <= 30; wEnd += 2) {
    const frameGunshotScores = new Float32Array(frames * 2);
    // Mark frames around t=20.0s..20.6s
    for (let f = 0; f < frames; f++) {
      const t = wEnd - (frames - f) * 0.04;
      if (t >= 20.0 && t <= 20.6) {
        frameGunshotScores[f * 2] = 0.9;
      }
    }
    scoreWindows.push({
      wallStartMs: 100000 + (wEnd - 10) * 1000,
      wallEndMs: 100000 + wEnd * 1000,
      scores: [0.9, 0],
      frameGunshotScores,
      frameSeconds: 0.04,
    });
  }

  const mapped = mapLiveHistoryToMaster({
    liveHistory: {
      startEpochMs: 100000,
      envStepSeconds: ENVELOPE_STEP_SECONDS,
      envPeaks: new Float32Array(2000),
      envRms: new Float32Array(2000),
      scoreWindows,
    },
    duration: 40,
    masterStartEpochMs: 100000,
  });

  const candidates = candidatesFromScores({
    duration: 40,
    threshold: 0.2,
    frontier: Infinity,
    scores: mapped.scores,
    scoreFrames: mapped.scoreFrames,
    frameSeconds: mapped.frameSeconds,
    windowScores: mapped.windowScores,
  });

  assert.equal(candidates.length, 1);
  const span = candidates[0].end - candidates[0].start;
  assert.ok(span <= 12, `expected tight ~10s candidate around single gunshot, got ${span.toFixed(2)}s [${candidates[0].start}, ${candidates[0].end}]`);

  // Part B: 600s recording with only [570s, 580s] covered must NOT be marked complete / processedUntil=600
  const queue = createAnalysisQueue({
    prepare: async () => ({ duration: 600, selected: 0 }),
    analyze: async () => {},
  });
  const rec = await queue.importPrecomputed({ name: 'long.mp4' }, {
    apply(record) {
      record.windowScores = [{ start: 570, end: 580, scores: [0.85, 0.1] }];
      record.candidates = [];
    },
  });
  assert.notEqual(rec.status, 'complete', 'partial coverage must not mark recording complete');
  assert.equal(rec.status, 'unanalyzed');
  assert.equal(rec.processedUntil, 10);
  assert.equal(rec.partialCoverage, true);
});

test('#82: pushEnvelope resyncs wall-clock gaps without 12s drift', () => {
  const hist = createLiveAudioHistory({ maxHistorySeconds: 3600 });
  const oneSecEnv = new Float32Array(50 * 2).fill(0.1); // 50 buckets @ 20ms = 1000ms
  hist.pushEnvelope(oneSecEnv, 1000);
  hist.pushEnvelope(oneSecEnv, 15000);
  const summary = hist.summary();
  assert.equal(summary.latestEpochMs, 15000, `expected latestEpochMs=15000, got ${summary.latestEpochMs}`);
});

test('#83, #84, #85: static HTML/CSS/JS invariants for toolbar wrapping, overlay clamping, and aria-modal', () => {
  const html = fs.readFileSync(path.join(siteDir, 'index.html'), 'utf8');
  assert.match(
    html,
    /id="sidebar-intake-popover"[^>]*role="dialog"[^>]*aria-modal="true"/,
    '#85: #sidebar-intake-popover must declare aria-modal="true"',
  );

  const css = fs.readFileSync(path.join(siteDir, 'selection-timeline.css'), 'utf8');
  assert.match(css, /\.timeline-toolbar\s*\{[^}]*flex-wrap:\s*wrap;/s, '#83: .timeline-toolbar must allow wrapping');
  assert.match(css, /#review-page \.player-panel\.review-workbench\s*\{[^}]*min-width:\s*0;/s, '#83: .review-workbench must constrain min-width: 0');

  const timelineJs = fs.readFileSync(path.join(siteDir, 'selection-timeline.mjs'), 'utf8');
  assert.match(timelineJs, /clip\.end\s*>\s*low\s*&&\s*clip\.start\s*<\s*high/, '#84: paintSelection must check visibility overlap');
  assert.match(timelineJs, /Math\.min\(100,\s*percent\(clip\.start\)\)/, '#84: leftPct must clamp upper bound to 100%');
});

test('#86: failed import projects error details and remove action, and dispatch removes it from queue', async () => {
  const queue = createAnalysisQueue({
    prepare: async () => {
      throw new Error('Unsupported or corrupt container');
    },
    analyze: async () => {},
  });

  const [record] = await queue.importFiles([{ name: 'corrupt.mp4', size: 123, lastModified: 1700000000000 }]);
  assert.equal(record.status, 'failed');
  assert.equal(record.error, 'Unsupported or corrupt container');

  const snapshot = projectRecordingLibrary({
    sources: [],
    records: queue.records,
    batches: [],
    activeSourceId: `runtime:${record.id}`,
  });

  assert.equal(snapshot.items.length, 1);
  const item = snapshot.items[0];
  assert.equal(item.status, 'failed');
  assert.equal(item.error, 'Unsupported or corrupt container');
  assert.equal(item.primaryAction, 'remove');
  assert.equal(item.canRemove, true);

  const action = resolveReviewPrimaryAction(item);
  assert.equal(action.kind, 'remove');
  assert.equal(action.labelKey, 'library_action_remove');

  const res = await dispatchReviewPrimaryAction({ item, record, queue, action });
  assert.equal(res.dispatched, true);
  assert.equal(res.kind, 'remove');
  assert.equal(queue.records.length, 0, 'failed record should be removed from queue');
});
