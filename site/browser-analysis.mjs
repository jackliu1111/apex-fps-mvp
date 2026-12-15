import { createAudioPeaks, appendAudioPeaks } from './audio-peaks.mjs';
import { createAnalysisQueue } from './analysis-queue.mjs';
import { sequentialAudio } from './stream-audio.js';
import { createMediaReadSource } from './media-read-source.mjs';
import {
  CANDIDATE_PADDING_SECONDS,
  CANDIDATE_GAP_SECONDS,
  COMBAT_SETTLE_HORIZON_SECONDS,
  detectCombatRegions,
  mergeCandidateRanges,
} from './candidate-ranges.mjs';
import { DEFAULT_MODEL, assetRecoveryHint, defaultModelRegistry, serializeSpec, validateModelManifest, validateInferenceOutput } from './model-registry.mjs';
import { FrameOverlap } from './lab-scores.mjs';
import { DISPLAY_GROUPS, createDisplayGrouping } from './lab-display-groups.mjs';
import { createGroupScorePyramid, updateGroupScorePyramid } from './waveform-layers.mjs';

export function candidatesFromScores(record, threshold = record.threshold, frontier = record.frontier) {
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) throw new Error('阈值须在 0 到 1 之间');
  const frameCount = record.scoreFrames
    ?? (record.scores ? Math.floor(record.scores.length / 2) : (record.grenadeScores?.length || 0));
  const hasFrameScores = frameCount > 0 && Boolean(record.scores || record.grenadeScores);
  let regions = [];
  let settleHorizon = CANDIDATE_PADDING_SECONDS * 2 + CANDIDATE_GAP_SECONDS;

  if (hasFrameScores) {
    regions = detectCombatRegions({
      gunshotScores: record.scores || null,
      grenadeScores: record.grenadeScores || null,
      frameCount,
      frameSeconds: record.frameSeconds || 0.04,
      audioOffset: record.audioOffset ?? 0,
      audioDuration: record.audioDuration,
      duration: record.duration,
      threshold,
    });
    settleHorizon = COMBAT_SETTLE_HORIZON_SECONDS;
  } else if (record.windowScores) {
    for (const window of record.windowScores) {
      let peak = Number.isFinite(window.grenadeScore) ? window.grenadeScore : 0;
      for (const score of (window.scores || [])) {
        if (Number.isFinite(score) && score > peak) peak = score;
      }
      if (peak > threshold) regions.push({ start: window.start, end: window.end });
    }
  }
  // Merge the padded combat regions the user actually sees. A future combat region
  // may bridge back into this region, so keep it provisional until its settle horizon passes.
  return mergeCandidateRanges(regions.map((region) => ({
    key: `event-${region.start.toFixed(6)}`,
    start: Math.max(0, region.start - CANDIDATE_PADDING_SECONDS),
    end: Math.min(record.duration, region.end + CANDIDATE_PADDING_SECONDS),
    provisional: frontier <= (region.settleUntil ?? (region.end + settleHorizon)),
    selected: true, manual: false,
  })).filter((candidate) => candidate.end > candidate.start));
}

// Metadata/decoder capability selection only: never decode-scan all source tracks.
export async function chooseAudioTracks(input, tracks) {
  if (!tracks.length) throw new Error('录像中没有可用于分析的音轨');
  const primary = typeof input?.getPrimaryAudioTrack === 'function' ? await input.getPrimaryAudioTrack() : (tracks[0] || null);
  const primaryIndex = Math.max(0, tracks.findIndex((track) => track === primary || (primary && track.id === primary.id)));
  const order = [primaryIndex, ...tracks.map((_, index) => index).filter((index) => index !== primaryIndex)];
  for (const index of order) {
    let decodable = false;
    try {
      decodable = typeof tracks[index].canDecode === 'function' ? await tracks[index].canDecode() : true;
    } catch { /* A failed codec probe cannot block other decodable audio. */ }
    if (decodable) return {
      selected: index, outputAudioTrackIndex: primaryIndex,
      audioPolicy: { analysis: 'primary-decodable', selectedIndex: index, sourcePrimaryIndex: primaryIndex, fallback: index !== primaryIndex, message: '自动使用默认且可解码的音轨进行分析；未判断其是否为游戏声音。预览和导出沿用原片默认声音。' },
    };
  }
  throw new Error(`浏览器无法解码录像音轨（${tracks.map((track) => track.codec || '未知编码').join('、')}）`);
}

export function modelManifestUrl(model, registry = defaultModelRegistry) {
  return registry.get(model).manifestUrl;
}

export function createBrowserAnalysis({
  MB,
  models = defaultModelRegistry,
  Worker: WorkerImpl,
  fetch: fetchImpl = (...args) => globalThis.fetch(...args),
  infer: inferImpl,
  openAudioStream = sequentialAudio,
  onChange = () => {},
  onCandidates = () => {},
  onPrepared = async () => {},
  onWaveform = () => {},
}) {
  const metadata = new Map();
  let worker = null, workerModel = null, workerReadyKey = null, nextRequest = 0, activeRequest = null;
  const workerModelKey = (spec, manifest) => `${spec.id}:${spec.onnxUrl}:${manifest?.sha256 || ''}:${manifest?.modelFile || ''}`;
  function releaseWorker() {
    worker?.terminate(); worker = null; workerModel = null; workerReadyKey = null;
  }
  async function modelMetadata(model, signal) {
    const spec = models.get(model);
    const url = spec.manifestUrl;
    if (!metadata.has(model)) {
      const response = await fetchImpl(url, { signal });
      if (!response.ok) {
        throw new Error(`模型清单无法读取（HTTP ${response.status}）：${url}。${assetRecoveryHint(response.status)}`);
      }
      const value = await response.json();
      const validated = validateModelManifest(spec, value);
      metadata.set(model, { spec, manifest: value, validated });
    }
    signal.throwIfAborted();
    return metadata.get(model);
  }
  function inferWithWorker(waveform, spec, signal, progress, manifest) {
    signal.throwIfAborted();
    if (worker && workerModel !== spec.id) releaseWorker();
    if (!worker) {
      const WorkerCtor = WorkerImpl || globalThis.Worker;
      worker = new WorkerCtor(new URL('./inference-worker.js', import.meta.url), { type: 'module' });
      workerModel = spec.id;
      worker.onmessage = ({ data }) => {
        if (data.type === 'status') {
          if (data.phase === 'inference' && activeRequest?.modelKey) workerReadyKey = activeRequest.modelKey;
          activeRequest?.progress({
            ...(data.phase ? { phase: data.phase } : {}),
            message: data.message,
            modelLoadProgress: data.progress,
          });
          return;
        }
        if (data.id !== activeRequest?.id) return;
        if (data.type === 'error') activeRequest.reject(new Error(data.message));
        else {
          if (activeRequest?.modelKey) workerReadyKey = activeRequest.modelKey;
          activeRequest.resolve(data);
        }
      };
      worker.onerror = (event) => { activeRequest?.reject(new Error(event.message || '模型 Worker 失败')); releaseWorker(); };
    }
    return new Promise((resolve, reject) => {
      const id = ++nextRequest;
      const finish = (callback, value) => {
        signal.removeEventListener('abort', abort);
        if (activeRequest?.id === id) activeRequest = null;
        callback(value);
      };
      const abort = () => { releaseWorker(); finish(reject, signal.reason); };
      activeRequest = { id, modelKey: workerModelKey(spec, manifest), progress, resolve: (value) => finish(resolve, value), reject: (error) => finish(reject, error) };
      signal.addEventListener('abort', abort, { once: true });
      try {
        worker.postMessage({
          id,
          waveform,
          model: spec.id,
          spec: serializeSpec(spec),
          manifest: { sha256: manifest.sha256, bytes: manifest.bytes, modelFile: manifest.modelFile },
        }, [waveform.buffer]);
      } catch (error) { releaseWorker(); finish(reject, error); }
    });
  }
  function infer(waveform, spec, manifest, signal, progress) {
    if (inferImpl) return inferImpl(waveform, { model: spec.id, spec, manifest, signal, progress });
    return inferWithWorker(waveform, spec, signal, progress, manifest);
  }
  const queue = createAnalysisQueue({
    onChange, onCandidates, onPrepared, release: releaseWorker,
    async prepare(record, { signal }) {
      const started = performance.now();
      const readSource = createMediaReadSource({ MB, file: record.file, priority: 'prepare' });
      const input = new MB.Input({ source: readSource, formats: MB.ALL_FORMATS });
      try {
        record.phase = 'video';
        onChange(record);
        const video = await input.getPrimaryVideoTrack(); signal.throwIfAborted();
        if (!video) throw new Error('文件不包含视频轨道');
        const origin = Math.max(0, await video.getFirstTimestamp());
        const duration = await video.computeDuration() - origin;
        if (!Number.isFinite(duration) || duration <= 0) throw new Error('无法确定有效视频时长');
        signal.throwIfAborted();
        record.phase = 'audioTracks';
        onChange(record);
        const tracks = await input.getAudioTracks(); signal.throwIfAborted();
        const audio = await chooseAudioTracks(input, tracks); signal.throwIfAborted();
        return { input, readSource, video, tracks, origin, duration, ...audio, importMs: performance.now() - started };
      } catch (error) { input.dispose(); throw error; }
    },
    async analyze(record, { signal, publish, progress }) {
      const started = performance.now();
      const check = () => signal.throwIfAborted();
      record.readSource?.setPriority?.('analysis');
      const spec = models.get(record.model);
      const track = record.tracks[record.selected];
      progress({ phase: 'audio' });
      const audioOrigin = Math.max(0, await track.getFirstTimestamp()); check();
      const duration = await track.computeDuration() - audioOrigin; check();
      if (!Number.isFinite(duration) || duration <= 0) throw new Error('音轨没有有效采样');
      record.audioDuration = duration; record.audioOffset = audioOrigin - record.origin;
      const metrics = record.timings = { decodeMs: 0, readMs: 0, initializeMs: 0, frontendMs: 0, inferenceMs: 0, audioSetupMs: performance.now() - started, audioWaitMs: 0, inferenceRoundTripMs: 0, postprocessAndRenderMs: 0, timingVersion: 3 };
      record.analysisStarted = started; record.windows = 0; record.processedUntil = 0; record.frontier = -Infinity;
      record.scores = null; record.grenadeScores = null; record.scoreFrames = 0; record.frameSeconds = spec.frameSeconds || 0.04; record.windowScores = null;
      record.alignment = null;
      const groupCount = DISPLAY_GROUPS.length;
      record.scoreTimeline = null;
      record.waveform = createAudioPeaks(record.duration, record.selected);
      onWaveform(record, record.waveform);
      const frameSeconds = spec.frameSeconds || 0.04;
      const frameCount = Math.max(1, Math.ceil((duration - 1e-9) / frameSeconds));
      const windows = Math.ceil(Math.max(0, duration - spec.windowSeconds) / spec.strideSeconds) + 1;
      const preallocatedScores = new Float32Array(frameCount * 2);
      const preallocatedGrenadeScores = new Float32Array(frameCount);
      const preallocatedGroupScores = new Float32Array(frameCount * groupCount);
      const preallocatedGroupPyramid = createGroupScorePyramid(preallocatedGroupScores, frameCount, groupCount, frameSeconds);
      const previousStable = record.candidates.filter((candidate) => !candidate.provisional);
      let stream, ahead;
      function publishProgress(frontier, processedUntil) {
        const next = candidatesFromScores(record, record.threshold, frontier);
        // During retry, later previously stable suggestions stay reviewable until this pass reaches them.
        const retained = Number.isFinite(frontier) ? previousStable.filter((candidate) => candidate.end > processedUntil && !next.some((item) => item.key === candidate.key)) : [];
        publish(mergeCandidateRanges([...next, ...retained]), { phase: 'inference', frontier, processedUntil });
        if (metrics.firstReviewableMs === undefined && next.some((candidate) => !candidate.provisional)) metrics.firstReviewableMs = performance.now() - started;
      }
      try {
        stream = openAudioStream(MB, track, audioOrigin, duration, spec.sampleRate, check, metrics, (block) => appendAudioPeaks(record.waveform, block, record.origin, record.duration));
        const prefetch = () => stream.next().then((value) => { onWaveform(record, record.waveform); return { value }; }, (error) => { onWaveform(record, record.waveform); return { error }; });
        ahead = prefetch();
        progress({ phase: 'audio', message: `正在分析第 1 / ${windows} 个窗口`, totalWindows: windows });
        const firstAudioWaitStarted = performance.now();
        let decoded = await ahead;
        ahead = null;
        metrics.audioWaitMs += performance.now() - firstAudioWaitStarted;
        if (decoded.error) throw decoded.error;
        check();

        if (!metadata.has(record.model)) progress({ phase: 'model' });
        const { manifest, validated } = await modelMetadata(record.model, signal);
        const indices = validated.gunshotIndices;
        const grenadeIndices = validated.grenadeIndices || [];
        const modelKey = workerModelKey(spec, manifest);
        record.modelInfo = {
          id: spec.id,
          model: manifest.model,
          sha256: manifest.sha256,
          sampleRate: spec.sampleRate,
          scoreType: spec.scoreType,
          frameSeconds: spec.frameSeconds ?? null,
        };
        const overlap = new FrameOverlap(manifest.classes.length, frameCount, spec.framesPerWindow, spec.hopFrames);
        const groupFrame = createDisplayGrouping(manifest.classes);

        for (let index = 0; index < windows; index++) {
          check();
          if (index > 0) {
            progress({ message: `正在分析第 ${index + 1} / ${windows} 个窗口`, totalWindows: windows });
            const audioWaitStarted = performance.now();
            decoded = await ahead;
            ahead = null;
            metrics.audioWaitMs += performance.now() - audioWaitStarted;
            if (decoded.error) throw decoded.error;
            check();
          }
          const inferenceStarted = performance.now();
          if (index === 0 && !inferImpl && workerReadyKey !== modelKey) {
            if (record.phase !== 'model') progress({ phase: 'model' });
          } else if (record.phase !== 'inference') {
            progress({ phase: 'inference' });
          }
          const inference = infer(decoded.value, spec, manifest, signal, progress);
          ahead = index + 1 < windows ? prefetch() : null;
          const result = await inference; check();
          const { values, dims, timings = {} } = result;
          metrics.inferenceRoundTripMs += performance.now() - inferenceStarted;
          for (const key of ['readMs', 'initializeMs', 'frontendMs', 'inferenceMs']) metrics[key] += timings[key] || 0;
          const postprocessStarted = performance.now();
          validateInferenceOutput(spec, manifest, { values, dims });
          const block = overlap.push(values, index + 1 === windows);
          const classCount = manifest.classes.length;
          for (let frame = 0; frame < block.frameCount; frame++) {
            const dst = (block.startFrame + frame) * 2;
            const src = frame * classCount;
            preallocatedScores[dst] = block.values[src + indices[0]];
            preallocatedScores[dst + 1] = block.values[src + indices[1]];
            let grenadeMax = 0;
            for (let g = 0; g < grenadeIndices.length; g++) {
              const v = block.values[src + grenadeIndices[g]];
              if (v > grenadeMax) grenadeMax = v;
            }
            preallocatedGrenadeScores[block.startFrame + frame] = grenadeMax;
            groupFrame(block.values.subarray(src, src + classCount), preallocatedGroupScores, (block.startFrame + frame) * groupCount);
          }
          updateGroupScorePyramid(preallocatedGroupPyramid, block.startFrame, block.frameCount);
          if (!record.scores) record.scores = preallocatedScores;
          if (!record.grenadeScores) record.grenadeScores = preallocatedGrenadeScores;
          record.scoreFrames = overlap.cursor;
          if (!record.scoreTimeline) {
            record.scoreTimeline = {
              groupScores: preallocatedGroupScores,
              groupScoreFrames: overlap.cursor,
              groupScorePyramid: preallocatedGroupPyramid,
              groupCount,
              frameSeconds,
              audioOffset: record.audioOffset,
              audioDuration: duration,
            };
          } else {
            record.scoreTimeline.groupScoreFrames = overlap.cursor;
          }
          record.windows = index + 1;
          const frontier = (record.scoreFrames - 1) * frameSeconds + record.audioOffset;
          publishProgress(frontier, Math.min(record.duration, Math.max(0, (index * spec.strideSeconds + spec.windowSeconds) + record.audioOffset)));
          metrics.postprocessAndRenderMs += performance.now() - postprocessStarted;
        }
        if (overlap.cursor !== frameCount) throw new Error('分数时间轴有缺口');
      } finally {
        await ahead; // Settle the one prefetched read before returning its iterator.
        await stream?.close();
      }
      check();
      publishProgress(Infinity, record.duration);
      metrics.totalMs = performance.now() - started;
      progress({ message: '分析完成', modelLoadProgress: null });
    },
  });
  queue.recompute = (id, threshold) => {
    const record = queue.get(id);
    const hasScores = ((record?.scores || record?.grenadeScores) && record.scoreFrames > 0) || record?.windowScores?.length;
    if (!hasScores) throw new Error('该录像尚无可重算的预测分数');
    const next = candidatesFromScores(record, threshold, record.frontier);
    record.threshold = threshold; record.candidates = next;
    onCandidates(record, next); onChange(record);
    return next;
  };
  const rawImportPrecomputed = queue.importPrecomputed;
  queue.importPrecomputed = (file, precomputed = {}, existingId) => rawImportPrecomputed(file, {
    model: precomputed.model || DEFAULT_MODEL,
    threshold: precomputed.threshold ?? 0.2,
    apply(record) {
      if (precomputed.scores && precomputed.scores.length >= 2) {
        record.scores = precomputed.scores instanceof Float32Array
          ? new Float32Array(precomputed.scores)
          : Float32Array.from(precomputed.scores);
      } else {
        record.scores = null;
      }
      if (precomputed.grenadeScores && precomputed.grenadeScores.length >= 1) {
        record.grenadeScores = precomputed.grenadeScores instanceof Float32Array
          ? new Float32Array(precomputed.grenadeScores)
          : Float32Array.from(precomputed.grenadeScores);
      } else {
        record.grenadeScores = null;
      }
      if (record.scores || record.grenadeScores) {
        record.scoreFrames = precomputed.scoreFrames
          ?? (record.scores ? Math.floor(record.scores.length / 2) : record.grenadeScores.length);
        record.frameSeconds = precomputed.frameSeconds || 0.04;
      } else {
        record.scoreFrames = 0;
      }
      record.audioDuration = precomputed.audioDuration ?? record.duration;
      record.audioOffset = precomputed.audioOffset ?? 0;
      record.windowScores = Array.isArray(precomputed.windowScores) ? structuredClone(precomputed.windowScores) : [];
      record.windows = record.windowScores.length;
      record.alignment = precomputed.alignment ? structuredClone(precomputed.alignment) : null;
      record.modelInfo = precomputed.modelInfo || { model: record.model, scoreType: 'frame', sampleRate: 16000, frameSeconds: 0.04, source: 'live-monitor' };
      record.scoreTimeline = precomputed.scoreTimeline || null;
      record.waveform = precomputed.waveform || createAudioPeaks(record.duration, record.selected);
      if (Number.isFinite(precomputed.coveredSeconds)) record.coveredSeconds = precomputed.coveredSeconds;
      if (Number.isFinite(precomputed.coverageRatio)) record.coverageRatio = precomputed.coverageRatio;
      if (typeof precomputed.isFullCoverage === 'boolean') record.partialCoverage = !precomputed.isFullCoverage;
      onWaveform(record, record.waveform);
      record.candidates = candidatesFromScores(record, record.threshold, Infinity);
    },
  }, existingId);
  return queue;
}
