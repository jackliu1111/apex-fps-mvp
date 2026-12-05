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

let sharedDetectorClient = null;
let sharedDetectorFailed = false;

function getAimDetectorClient() {
  if (sharedDetectorFailed || typeof Worker === 'undefined') return null;
  if (sharedDetectorClient) return sharedDetectorClient;

  let worker;
  try {
    worker = new Worker(new URL('./aim-detector-worker.mjs', import.meta.url), { type: 'module' });
  } catch {
    sharedDetectorFailed = true;
    return null;
  }

  let nextReqId = 1;
  const pending = new Map();

  const rejectAll = (err) => {
    for (const entry of pending.values()) {
      entry.reject(err);
    }
    pending.clear();
  };

  worker.onmessage = ({ data }) => {
    if (!data || typeof data !== 'object') return;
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
    sharedDetectorFailed = true;
    sharedDetectorClient = null;
    rejectAll(new Error(event?.message || 'Aim detector worker failed'));
    try { worker.terminate(); } catch {}
  };

  const request = (payload, transfer = [], signal = null) => new Promise((resolve, reject) => {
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
  sharedDetectorClient = {
    init(signal = null) {
      if (!readyPromise) {
        readyPromise = request({ type: 'init' }, [], null).catch((err) => {
          readyPromise = null;
          sharedDetectorFailed = true;
          sharedDetectorClient = null;
          try { worker.terminate(); } catch {}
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
  };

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

function selectDetectorKeyframes(rawFrames, cropBlobs, { firingSpans, firingMode, firingOnly, fps }) {
  const N = rawFrames.length;
  if (!N) return [];

  const gateByFiring = Boolean(firingOnly) && firingMode !== 'none' && firingSpans.length > 0;
  const candidates = [];

  for (let i = 0; i < N; i++) {
    if (!cropBlobs[i]) continue;
    if (!gateByFiring) {
      candidates.push(i);
      continue;
    }
    const t = rawFrames[i].t;
    let inWindow = false;
    for (let s = 0; s < firingSpans.length; s++) {
      const span = firingSpans[s];
      if (t >= span.sourceStart - DETECTOR_FIRING_PAD_SEC && t <= span.sourceEnd + DETECTOR_FIRING_PAD_SEC) {
        inWindow = true;
        break;
      }
    }
    if (inWindow) candidates.push(i);
  }

  // Cap total keyframes for bounded browser latency on very long ungated/continuous bursts
  if (candidates.length <= DETECTOR_MAX_KEYFRAMES) {
    return candidates;
  }
  const step = candidates.length / DETECTOR_MAX_KEYFRAMES;
  const thinned = [];
  for (let k = 0; k < DETECTOR_MAX_KEYFRAMES; k++) {
    thinned.push(candidates[Math.min(candidates.length - 1, Math.floor(k * step))]);
  }
  return thinned;
}

/**
 * Two-pass Aim Review extractor:
 * - Pass 1: Stream-decode via Mediabunny, run HUD firing tracker, hardened health-bar detection,
 *   background optical flow, and retain compact 640x640 center-crop Blobs at ~15Hz.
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
    const cropSpec = computeCenterCropSpec(analyzeW, analyzeH, inputSize);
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
    const minCropGap = 1 / (DETECTOR_TARGET_HZ + 0.5);
    let lastAcceptedTime = -Infinity;
    let lastCropTime = -Infinity;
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
            right: Math.max(contentBounds.right, b.right),
            top: nextTop,
            bottom: nextBottom,
            height: Math.max(1, nextBottom - nextTop),
          };
        }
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

      // Retain compact 1:1 640x640 center-crop Blob at ~15Hz for Pass 2 detector inference
      let cropBlob = null;
      if (cropCtx && (relSourceTime - lastCropTime >= minCropGap)) {
        lastCropTime = relSourceTime;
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
      cropBlobs.push(cropBlob);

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
    if (detectorClient && cropCtx && rawFrames.length > 0) {
      const ready = await detectorInitPromise;
      signal?.throwIfAborted();

      if (ready) {
        const { firingSpans, firingMode } = resolveFiringSchedule(rawFrames, estFps);
        const keyframes = selectDetectorKeyframes(rawFrames, cropBlobs, {
          firingSpans,
          firingMode,
          firingOnly,
          fps: estFps,
        });

        const totalKf = keyframes.length;
        if (totalKf > 0) {
          onProgress({ phase: 'detecting', fraction: 0.64, frameCount: 0, totalKeyframes: totalKf });
          try {
            for (let k = 0; k < totalKf; k++) {
              signal?.throwIfAborted();
              const frameIdx = keyframes[k];
              const blob = cropBlobs[frameIdx];
              if (!blob) continue;

              const bmp = await createImageBitmap(blob);
              try {
                cropCtx.drawImage(bmp, 0, 0, inputSize, inputSize);
              } finally {
                try { bmp.close?.(); } catch {}
              }
              const cropImg = cropCtx.getImageData(0, 0, inputSize, inputSize);
              const res = await detectorClient.detect(cropImg.data.buffer, cropSpec, inputSize, signal);
              rawFrames[frameIdx].detections = Array.isArray(res?.detections) ? res.detections : [];

              const detFrac = 0.64 + 0.33 * ((k + 1) / totalKf);
              onProgress({
                phase: 'detecting',
                fraction: detFrac,
                frameCount: k + 1,
                totalKeyframes: totalKf,
              });
            }
          } catch (err) {
            if (err?.name === 'AbortError' || signal?.aborted) throw err;
            // Graceful fallback: keep any completed detections or fall back to health-bar tracking
          }
        }
      }
    }

    const rawInput = {
      rawFrames,
      width: analyzeW,
      height: analyzeH,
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
    };
  } finally {
    cropBlobs.length = 0;
    try { await iterator?.return?.(); } catch {}
    try { input?.dispose?.(); } catch {}
    releaseUrgent();
  }
}
