import { createMediaReadSource, acquirePreviewUrgent } from './media-read-source.mjs';
import { groupScoresAtTime } from './waveform-layers.mjs';
import {
  buildAimReviewAnalysis,
  createHudFiringTracker,
  detectContentBounds,
  detectHealthBarInRgba,
  downsampleGray,
  estimateBackgroundFlowGray,
  rgbaToGray,
} from './aim-review-engine.mjs';

export const MAX_AIM_REVIEW_SECONDS = 12;
const MAX_ANALYZE_FPS = 60;
const ANALYZE_MAX_WIDTH = 1280;
const PREVIEW_MAX_WIDTH = 960;
const PREVIEW_JPEG_QUALITY = 0.8;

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

/**
 * Stream-decode the selected range [start, end] via Mediabunny, run V1 health-bar localization
 * and background optical flow frame-by-frame (releasing each decoded frame immediately),
 * and return an ephemeral in-memory AimReviewSession (analysis + compact JPEG preview blobs).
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

  try {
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

      rawFrames.push({
        t: relSourceTime,
        det,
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

      const frac = Math.max(0, Math.min(0.96, (relSourceTime - win.start) / Math.max(0.01, win.end - win.start)));
      if (rawFrames.length % 2 === 0) {
        onProgress({ phase: 'analyzing', fraction: frac, frameCount: rawFrames.length });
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
    try { await iterator?.return?.(); } catch {}
    try { input?.dispose?.(); } catch {}
    releaseUrgent();
  }
}
