import { createMediaReadSource, acquirePreviewUrgent } from './media-read-source.mjs';
import { groupScoresAtTime } from './waveform-layers.mjs';
import {
  buildAimReviewAnalysis,
  createHudFiringTracker,
  detectContentBounds,
  detectHealthBarInRgba,
  downsampleGray,
  estimateBackgroundFlowGray,
  resolveFiringSchedule,
  rgbaToGray,
} from './aim-review-engine.mjs';
import {
  DEFAULT_DETECTOR_INPUT_SIZE,
  computeCenterCropSpec,
  createDetailCrop,
  confirmSmallBodyDetections,
  getDetailCropSpec,
  needsSmallBodyConfirmation,
} from './aim-detector-postprocess.mjs';

export const MAX_AIM_REVIEW_SECONDS = 12;
const MAX_ANALYZE_FPS = 60;
const ANALYZE_MAX_WIDTH = 1280;
const PREVIEW_MAX_WIDTH = 960;
const PREVIEW_JPEG_QUALITY = 0.8;
const DETECTOR_CROP_JPEG_QUALITY = 0.88;
const DETECTOR_TARGET_HZ = 15;
const DETECTOR_FIRING_PAD_SEC = 0.25;
const DETECTOR_MAX_KEYFRAMES = 120;
const DETECTOR_MAX_EXTRA_FIRING_FRAMES = 30;
const DETECTOR_MAX_DETAIL_PASSES = 30;

let sharedDetectorClient = null;
let workerUnsupported = false;

export function disposeAimDetectorClient() {
  const client = sharedDetectorClient;
  sharedDetectorClient = null;
  client?.dispose?.();
}

export function getAimDetectorClient() {
  if (workerUnsupported || typeof Worker === 'undefined') return null;
  if (sharedDetectorClient) return sharedDetectorClient;

  let worker;
  try {
    worker = new Worker(new URL('./aim-detector-worker.mjs', import.meta.url), { type: 'module' });
  } catch {
    workerUnsupported = true;
    return null;
  }

  let nextReqId = 1;
  let disposed = false;
  const pending = new Map();
  let client = null;

  const rejectAll = (err) => {
    for (const entry of pending.values()) {
      entry.reject(err);
    }
    pending.clear();
  };

  const teardown = (err, { notifyDispose = false } = {}) => {
    if (disposed) return;
    disposed = true;
    if (sharedDetectorClient === client) sharedDetectorClient = null;
    if (notifyDispose) {
      try { worker.postMessage({ type: 'dispose', id: nextReqId++ }); } catch {}
    }
    rejectAll(err);
    try { worker.terminate(); } catch {}
  };

  worker.onmessage = ({ data }) => {
    if (disposed || !data || typeof data !== 'object') return;
    const entry = pending.get(data.id);
    if (!entry) return;
    pending.delete(data.id);
    if (data.type === 'error') {
      entry.reject(new Error(data.message || 'Aim detector worker error'));
    } else {
      entry.resolve(data);
    }
  };

  worker.onerror = (event) => {
    teardown(new Error(event?.message || 'Aim detector worker failed'));
  };

  worker.onmessageerror = () => {
    teardown(new Error('Aim detector worker message error'));
  };

  const request = (payload, transfer = [], signal = null) => new Promise((resolve, reject) => {
    if (disposed) {
      reject(new Error('Aim detector worker disposed'));
      return;
    }
    if (signal?.aborted) {
      reject(signal.reason || new DOMException('Aborted', 'AbortError'));
      return;
    }
    const id = nextReqId++;
    const onAbort = () => {
      pending.delete(id);
      reject(signal.reason || new DOMException('Aborted', 'AbortError'));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    pending.set(id, {
      resolve: (val) => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      reject: (err) => {
        if (signal) signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    });
    try {
      worker.postMessage({ ...payload, id }, transfer);
    } catch (err) {
      if (signal) signal.removeEventListener('abort', onAbort);
      pending.delete(id);
      reject(err);
    }
  });

  let readyPromise = null;
  client = {
    init(signal = null) {
      if (!readyPromise) {
        readyPromise = request({ type: 'init' }, [], null).catch((err) => {
          readyPromise = null;
          teardown(err);
          throw err;
        });
      }
      if (!signal) return readyPromise;
      return new Promise((resolve, reject) => {
        if (signal.aborted) {
          reject(signal.reason || new DOMException('Aborted', 'AbortError'));
          return;
        }
        const onAbort = () => reject(signal.reason || new DOMException('Aborted', 'AbortError'));
        signal.addEventListener('abort', onAbort, { once: true });
        readyPromise.then(
          (res) => { signal.removeEventListener('abort', onAbort); resolve(res); },
          (err) => { signal.removeEventListener('abort', onAbort); reject(err); },
        );
      });
    },
    detect(rgbaBuffer, cropSpec, inputSize, signal = null) {
      return request(
        { type: 'detect', rgbaBuffer, cropSpec, inputSize },
        [rgbaBuffer],
        signal,
      );
    },
    dispose() {
      readyPromise = null;
      teardown(new DOMException('Aim detector disposed', 'AbortError'), { notifyDispose: true });
    },
  };

  sharedDetectorClient = client;
  return sharedDetectorClient;
}

/**
 * Clamp a selected clip [start, end] to at most MAX_AIM_REVIEW_SECONDS.
 * If the clip exceeds the cap and playhead sits inside it, center the window around playhead.
 */
export function resolveAimReviewWindow({ start, end, playhead = null, maxSeconds = MAX_AIM_REVIEW_SECONDS }) {
  const safeStart = Math.max(0, Number(start) || 0);
  const safeEnd = Math.max(safeStart, Number(end) || safeStart);
  const span = safeEnd - safeStart;
  if (span <= maxSeconds + 1e-6) {
    return { start: safeStart, end: safeEnd, truncated: false, originalSpan: span };
  }
  let winStart = safeStart;
  if (Number.isFinite(playhead) && playhead >= safeStart && playhead <= safeEnd) {
    winStart = Math.max(safeStart, Math.min(safeEnd - maxSeconds, playhead - maxSeconds * 0.5));
  }
  const winEnd = Math.min(safeEnd, winStart + maxSeconds);
  return { start: winStart, end: winEnd, truncated: true, originalSpan: span };
}

function canvasToJpegBlob(canvas, quality = PREVIEW_JPEG_QUALITY) {
  if (typeof canvas.convertToBlob === 'function') {
    return canvas.convertToBlob({ type: 'image/jpeg', quality });
  }
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('Failed to encode preview frame'))),
      'image/jpeg',
      quality,
    );
  });
}

function createWorkCanvas(width, height) {
  if (typeof document !== 'undefined') {
    const c = document.createElement('canvas');
    c.width = width;
    c.height = height;
    return c;
  }
  if (typeof OffscreenCanvas !== 'undefined') {
    return new OffscreenCanvas(width, height);
  }
  throw new Error('Canvas API is unavailable in this environment');
}

// Keep the ordinary cadence independent of extra firing observations.
export function createDetectorCropCadence() {
  const regularGap = 1 / (DETECTOR_TARGET_HZ + 0.5);
  let lastRegular = -Infinity;
  let hasMidpoint = false;
  return (t) => {
    if (t - lastRegular >= regularGap) {
      lastRegular = t;
      hasMidpoint = false;
      return 'regular';
    }
    if (!hasMidpoint && t - lastRegular >= regularGap * 0.5) {
      hasMidpoint = true;
      return 'midpoint';
    }
    return null;
  };
}

function thinEvenly(indices, count) {
  if (indices.length <= count) return indices;
  if (!count) return [];
  // Keep the legacy rounding order for long ordinary windows.
  const step = indices.length / count;
  return Array.from({ length: count }, (_, k) => indices[Math.floor(k * step)]);
}

export function selectDetectorKeyframes(rawFrames, cropBlobs, { firingSpans, firingMode, firingOnly, isFiring }) {
  const fireKnown = firingMode !== 'none' && firingSpans.length > 0;
  const regular = [];
  const extra = [];

  for (let i = 0; i < rawFrames.length; i++) {
    const crop = cropBlobs[i];
    if (!crop) continue;
    if (crop.cadence === 'midpoint') {
      if (fireKnown && isFiring[i]) extra.push(i);
      continue;
    }
    const t = rawFrames[i].t;
    if (!firingOnly || !fireKnown || firingSpans.some(span =>
      t >= span.sourceStart - DETECTOR_FIRING_PAD_SEC && t <= span.sourceEnd + DETECTOR_FIRING_PAD_SEC)) {
      regular.push(i);
    }
  }

  const base = thinEvenly(regular, DETECTOR_MAX_KEYFRAMES);
  const spare = Math.min(DETECTOR_MAX_EXTRA_FIRING_FRAMES, DETECTOR_MAX_KEYFRAMES - base.length);
  return base.concat(thinEvenly(extra, spare)).sort((a, b) => a - b);
}

// The original 15 Hz lane owns its detail searches. A midpoint cannot move its
// 120 ms clock or consume one of its 30 slots.
export function canSearchRegularFrame(frame, firing, lastSearch, detailPasses) {
  return !frame.detectorMidpoint && firing && detailPasses < DETECTOR_MAX_DETAIL_PASSES &&
    frame.t - lastSearch >= 0.12;
}

export function selectDetectorConfirmations(rawFrames, cropBlobs, keyframes, isFiring, remaining) {
  const verify = [];
  for (const i of keyframes) {
    const frame = rawFrames[i];
    // A search result came from the enlarged crop alone. Never verify it by
    // running the same enlarged crop again.
    if (!isFiring[i] || !Array.isArray(frame.detections) || Array.isArray(frame.detailDetections)) continue;
    const roi = getDetailCropSpec(cropBlobs[i].spec);
    if (frame.detections.some(d => needsSmallBodyConfirmation(d, frame.detectorMidpoint, roi))) verify.push(i);
  }
  return thinEvenly(verify, remaining);
}

async function readDetectorCrop(blob, ctx, size) {
  const bitmap = await createImageBitmap(blob);
  try {
    ctx.drawImage(bitmap, 0, 0, size, size);
  } finally {
    bitmap.close?.();
  }
  return ctx.getImageData(0, 0, size, size).data;
}

/**
 * Run ONNX detection (plus firing-gated detail search & small-body confirmation)
 * over the selected keyframes. Shared by initial Pass 2 and on-demand backfill.
 */
async function runDetectorPass({
  rawFrames,
  cropBlobs,
  keyframes,
  isFiring,
  detectorClient,
  cropCtx,
  inputSize,
  onProgress = () => {},
  signal = null,
}) {
  const totalKf = keyframes.length;
  if (!totalKf) return 0;

  onProgress({ phase: 'detecting', fraction: 0.64, frameCount: 0, totalKeyframes: totalKf });
  let detailPasses = 0;
  let lastSearch = -Infinity;
  const regular = keyframes.filter(i => cropBlobs[i]?.cadence !== 'midpoint');
  const midpoints = keyframes.filter(i => cropBlobs[i]?.cadence === 'midpoint');
  const sampleOrder = regular.concat(midpoints);
  let completed = 0;

  for (let k = 0; k < sampleOrder.length; k++) {
    signal?.throwIfAborted();
    const i = sampleOrder[k];
    const frame = rawFrames[i];
    const entry = cropBlobs[i];
    if (!entry) continue;
    const { blob, spec, cadence } = entry;
    const rgba = await readDetectorCrop(blob, cropCtx, inputSize);
    if (cadence === 'midpoint') frame.detectorMidpoint = true;
    const trySearch = canSearchRegularFrame(frame, isFiring[i], lastSearch, detailPasses);
    const pixels = trySearch ? rgba.slice() : rgba;
    const result = await detectorClient.detect(pixels.buffer, spec, inputSize, signal);
    frame.detections = result.detections ?? [];
    completed++;
    if (trySearch && !frame.detections.some(d => d.label === 'enemy')) {
      const detail = createDetailCrop(rgba, spec);
      const retry = await detectorClient.detect(detail.rgba.buffer, detail.cropSpec, inputSize, signal);
      frame.detailDetections = retry.detections ?? [];
      frame.detections.push(...frame.detailDetections);
      lastSearch = frame.t;
      detailPasses++;
    }
    onProgress({
      phase: 'detecting',
      fraction: 0.64 + 0.25 * (k + 1) / totalKf,
      frameCount: k + 1,
      totalKeyframes: totalKf,
      detailPasses,
    });
  }

  const checks = selectDetectorConfirmations(rawFrames, cropBlobs, keyframes, isFiring,
    DETECTOR_MAX_DETAIL_PASSES - detailPasses);
  for (let k = 0; k < checks.length; k++) {
    signal?.throwIfAborted();
    const i = checks[k];
    const entry = cropBlobs[i];
    if (!entry) continue;
    const { blob, spec } = entry;
    const rgba = await readDetectorCrop(blob, cropCtx, inputSize);
    const detail = createDetailCrop(rgba, spec);
    const result = await detectorClient.detect(detail.rgba.buffer, detail.cropSpec, inputSize, signal);
    const frame = rawFrames[i];
    frame.detailDetections = result.detections ?? [];
    frame.detections = confirmSmallBodyDetections(frame.detections, frame.detailDetections,
      frame.detectorMidpoint, detail.cropSpec);
    detailPasses++;
    onProgress({
      phase: 'detecting',
      fraction: 0.89 + 0.08 * (k + 1) / checks.length,
      frameCount: totalKf,
      totalKeyframes: totalKf,
      detailPasses,
    });
  }

  return completed;
}

/**
 * Two-pass Aim Review extractor:
 * - Pass 1: Stream-decode via Mediabunny, run HUD firing tracker, hardened health-bar detection,
 *   background optical flow, and retain up to two compact 640x640 crops per ~67ms.
 * - Pass 2: Run local ONNX enemy/mate detector in a Web Worker ONLY on firing-span keyframes
 *   (±0.25s lead/tail), with automatic fallback to health-bar-only mode if detector is unavailable.
 */
export async function extractAimReviewSession({
  MB,
  file,
  origin = null,
  start,
  end,
  playhead = null,
  sourceName = '',
  scoreTimeline = null,
  firingOnly = true,
  onProgress = () => {},
  signal = null,
}) {
  if (!file) throw new Error('Missing source recording file');
  signal?.throwIfAborted();

  const win = resolveAimReviewWindow({ start, end, playhead });
  if (!(win.end > win.start)) {
    throw new Error('Selected clip range is empty');
  }

  const releaseUrgent = acquirePreviewUrgent();
  let input = null;
  let iterator = null;
  const cropBlobs = [];

  try {
    // Kick off detector worker warmup in parallel with video decode
    const detectorClient = getAimDetectorClient();
    const detectorInitPromise = detectorClient
      ? detectorClient.init(null).catch(() => null)
      : Promise.resolve(null);

    const readSource = createMediaReadSource({ MB, file, priority: 'preview' });
    input = new MB.Input({ source: readSource, formats: MB.ALL_FORMATS });
    const video = await input.getPrimaryVideoTrack();
    signal?.throwIfAborted();
    if (!video || !(await video.canDecode())) {
      throw new Error('Browser cannot decode video frames from this recording');
    }

    const sourceOrigin = Number.isFinite(origin) ? origin : Math.max(0, await video.getFirstTimestamp());
    const aspect = video.displayHeight / Math.max(1, video.displayWidth);
    const analyzeW = Math.min(ANALYZE_MAX_WIDTH, Math.max(640, video.displayWidth));
    const analyzeH = Math.max(2, Math.round((analyzeW * aspect) / 2) * 2);
    const previewW = Math.min(PREVIEW_MAX_WIDTH, analyzeW);
    const previewH = Math.max(2, Math.round((previewW * aspect) / 2) * 2);

    const analyzeCanvas = createWorkCanvas(analyzeW, analyzeH);
    const analyzeCtx = analyzeCanvas.getContext('2d', { willReadFrequently: true });
    const previewCanvas = createWorkCanvas(previewW, previewH);
    const previewCtx = previewCanvas.getContext('2d');

    const inputSize = DEFAULT_DETECTOR_INPUT_SIZE;
    let cropSpec;
    const cropCanvas = detectorClient ? createWorkCanvas(inputSize, inputSize) : null;
    const cropCtx = cropCanvas ? cropCanvas.getContext('2d', { willReadFrequently: true }) : null;

    const sink = new MB.CanvasSink(video, {
      width: analyzeW,
      height: analyzeH,
      fit: 'contain',
      poolSize: 2,
    });

    const absStart = sourceOrigin + win.start;
    const absEnd = sourceOrigin + win.end;
    iterator = sink.canvases(absStart, absEnd);

    const rawFrames = [];
    const previewBlobs = [];
    const minFrameGap = 1 / (MAX_ANALYZE_FPS + 2);
    const cropCadence = createDetectorCropCadence();
    let lastAcceptedTime = -Infinity;
    let prevDownGray = null;
    let prevBarCenter = null;
    let missedStreak = 0;
    let contentBounds = null;
    const hudTracker = createHudFiringTracker();

    onProgress({ phase: 'decoding', fraction: 0, frameCount: 0 });

    for await (const wrapped of iterator) {
      signal?.throwIfAborted();
      const relSourceTime = Math.max(0, wrapped.timestamp - sourceOrigin);
      if (relSourceTime < win.start - 0.02) continue;
      if (relSourceTime > win.end + 0.02) break;
      if (relSourceTime - lastAcceptedTime < minFrameGap) continue;
      lastAcceptedTime = relSourceTime;

      analyzeCtx.drawImage(wrapped.canvas, 0, 0, analyzeW, analyzeH);
      previewCtx.drawImage(wrapped.canvas, 0, 0, previewW, previewH);

      const imageData = analyzeCtx.getImageData(0, 0, analyzeW, analyzeH);
      const rgba = imageData.data;

      // Refine non-black active content bounds across the first few frames (handles pillarboxed 21:9 / letterbox)
      if (rawFrames.length < 4) {
        const b = detectContentBounds(rgba, analyzeW, analyzeH);
        if (!contentBounds) {
          contentBounds = b;
        } else {
          const nextTop = Math.min(contentBounds.top, b.top);
          const nextBottom = Math.max(contentBounds.bottom, b.bottom);
          contentBounds = {
            left: Math.min(contentBounds.left, b.left),
            right: Math.max(contentBounds.right, b.right),
            top: nextTop,
            bottom: nextBottom,
            height: Math.max(1, nextBottom - nextTop),
          };
        }
        cropSpec = computeCenterCropSpec(analyzeW, analyzeH, inputSize, contentBounds);
      }

      const hud = hudTracker.update(rgba, analyzeW, analyzeH, relSourceTime, contentBounds);

      // Reset continuity anchor if target was lost for >6 consecutive frames so early flash cannot poison track
      if (missedStreak > 6) prevBarCenter = null;
      let det = detectHealthBarInRgba(rgba, analyzeW, analyzeH, prevBarCenter);
      if (!det && prevBarCenter) {
        // Retry unconstrained in case target jumped fast across screen
        det = detectHealthBarInRgba(rgba, analyzeW, analyzeH, null);
      }
      if (det) {
        prevBarCenter = [det.bar[0] + det.bar[2] * 0.5, det.bar[1] + det.bar[3] * 0.5];
        missedStreak = 0;
      } else {
        missedStreak++;
      }

      const fullGray = rgbaToGray(rgba, analyzeW, analyzeH);
      const downGray = downsampleGray(fullGray, analyzeW, analyzeH, 4);
      let dgX = 0;
      let dgY = 0;
      let flowInliers = 0;
      if (prevDownGray) {
        const flow = estimateBackgroundFlowGray(prevDownGray, downGray, det ? det.bbox : null);
        dgX = flow.dgX;
        dgY = flow.dgY;
        flowInliers = flow.inliers;
      }
      prevDownGray = downGray;

      // Reuse already-computed EfficientSED 40ms gunshot prediction score if available
      let gunScore = 0;
      let hasAudioScore = false;
      if (scoreTimeline) {
        const info = groupScoresAtTime(scoreTimeline, relSourceTime);
        if (info.status === 'ok' && info.scores && Number.isFinite(info.scores[0])) {
          gunScore = info.scores[0];
          hasAudioScore = true;
        }
      }

      const blob = await canvasToJpegBlob(previewCanvas, PREVIEW_JPEG_QUALITY);
      signal?.throwIfAborted();

      // Both cadences use the same native analysis pixels and crop JPEG quality.
      let cropBlob = null;
      const cadence = cropCadence(relSourceTime);
      if (cropCtx && cadence) {
        if (cropSpec.dstX > 0 || cropSpec.dstY > 0) {
          cropCtx.fillStyle = 'rgb(114, 114, 114)';
          cropCtx.fillRect(0, 0, inputSize, inputSize);
        }
        cropCtx.drawImage(
          analyzeCanvas,
          cropSpec.cropX,
          cropSpec.cropY,
          cropSpec.cropW,
          cropSpec.cropH,
          cropSpec.dstX,
          cropSpec.dstY,
          cropSpec.dstW,
          cropSpec.dstH,
        );
        cropBlob = await canvasToJpegBlob(cropCanvas, DETECTOR_CROP_JPEG_QUALITY);
        signal?.throwIfAborted();
      }
      cropBlobs.push(cropBlob ? { blob: cropBlob, spec: cropSpec, cadence } : null);

      rawFrames.push({
        t: relSourceTime,
        det,
        detections: null,
        dgX,
        dgY,
        flowInliers,
        gunScore,
        hasAudioScore,
        hudValid: hud.hudValid,
        ammoTick: hud.ammoTick,
        weaponSwap: hud.weaponSwap,
      });
      previewBlobs.push(blob);

      const decodeFrac = Math.max(0, Math.min(1, (relSourceTime - win.start) / Math.max(0.01, win.end - win.start)));
      const overallFrac = detectorClient ? decodeFrac * 0.62 : decodeFrac * 0.96;
      if (rawFrames.length % 2 === 0) {
        onProgress({ phase: 'analyzing', fraction: overallFrac, frameCount: rawFrames.length });
        // Yield briefly so UI progress & Cancel stay responsive
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }

    signal?.throwIfAborted();

    let estFps = 60;
    if (rawFrames.length >= 2) {
      const span = rawFrames[rawFrames.length - 1].t - rawFrames[0].t;
      if (span > 0.05) {
        estFps = Math.max(10, Math.min(120, (rawFrames.length - 1) / span));
      }
    }

    // Pass 2: Firing-gated strided ONNX enemy detection in Web Worker (graceful fallback on error)
    let backfillCrops = null;
    let cachedSchedule = null;
    let detectedRegularCount = 0;

    if (detectorClient && cropCtx && rawFrames.length > 0) {
      const ready = await detectorInitPromise;
      signal?.throwIfAborted();

      if (ready) {
        const { firingSpans, firingMode, isFiring } = resolveFiringSchedule(rawFrames, estFps);
        cachedSchedule = { firingSpans, firingMode, isFiring };
        const keyframes = selectDetectorKeyframes(rawFrames, cropBlobs, {
          firingSpans,
          firingMode,
          firingOnly,
          isFiring,
        });

        if (keyframes.length > 0) {
          try {
            await runDetectorPass({
              rawFrames,
              cropBlobs,
              keyframes,
              isFiring,
              detectorClient,
              cropCtx,
              inputSize,
              onProgress,
              signal,
            });
            detectedRegularCount = keyframes.filter(i => cropBlobs[i]?.cadence !== 'midpoint').length;
          } catch (err) {
            if (err?.name === 'AbortError' || signal?.aborted) throw err;
            // Graceful fallback: keep any completed detections or fall back to health-bar tracking
          }
        }

        // Retain only un-detected regular crops so toggling "Firing only" OFF later
        // can backfill AI enemy detection on non-firing frames without re-decoding video.
        if (firingOnly && detectedRegularCount < DETECTOR_MAX_KEYFRAMES) {
          const retained = new Array(rawFrames.length).fill(null);
          let pendingCount = 0;
          for (let i = 0; i < cropBlobs.length; i++) {
            const entry = cropBlobs[i];
            if (entry && entry.cadence === 'regular' && rawFrames[i].detections === null) {
              retained[i] = entry;
              pendingCount++;
            }
          }
          if (pendingCount > 0) backfillCrops = retained;
        }
      }
    }

    const releaseDetectorCrops = () => {
      if (backfillCrops) {
        backfillCrops.length = 0;
        backfillCrops = null;
      }
    };

    const hasPendingBackfill = () => Boolean(backfillCrops && detectorClient && cropCtx);

    const detectRemainingFrames = async ({ signal: backfillSignal = null, onProgress: onBackfillProgress = () => {} } = {}) => {
      if (!backfillCrops || !detectorClient || !cropCtx || !cachedSchedule) return 0;
      const budget = Math.max(0, DETECTOR_MAX_KEYFRAMES - detectedRegularCount);
      if (!budget) {
        releaseDetectorCrops();
        return 0;
      }
      const candidates = [];
      for (let i = 0; i < backfillCrops.length; i++) {
        if (backfillCrops[i] && rawFrames[i].detections === null) candidates.push(i);
      }
      const remaining = thinEvenly(candidates, budget);
      if (!remaining.length) {
        releaseDetectorCrops();
        return 0;
      }
      const added = await runDetectorPass({
        rawFrames,
        cropBlobs: backfillCrops,
        keyframes: remaining,
        isFiring: cachedSchedule.isFiring,
        detectorClient,
        cropCtx,
        inputSize,
        onProgress: onBackfillProgress,
        signal: backfillSignal,
      });
      detectedRegularCount += added;
      releaseDetectorCrops();
      return added;
    };

    const rawInput = {
      rawFrames,
      width: analyzeW,
      height: analyzeH,
      contentBounds,
      fps: estFps,
      clipStart: win.start,
      clipEnd: win.end,
      sourceName,
    };

    const analysis = buildAimReviewAnalysis({
      ...rawInput,
      firingOnly,
    });

    onProgress({ phase: 'ready', fraction: 1, frameCount: rawFrames.length });

    return {
      analysis,
      rawInput,
      previewBlobs,
      previewWidth: previewW,
      previewHeight: previewH,
      window: win,
      hasPendingBackfill,
      detectRemainingFrames,
      releaseDetectorCrops,
    };
  } finally {
    cropBlobs.length = 0;
    try { await iterator?.return?.(); } catch {}
    try { input?.dispose?.(); } catch {}
    releaseUrgent();
  }
}
