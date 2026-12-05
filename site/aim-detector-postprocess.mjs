/**
 * Pure preprocessing, YOLOv8 decoding, class-aware NMS, and coordinate mapping
 * for the Aim Review 640x640 center-crop enemy/teammate ONNX detector.
 * Zero DOM / Worker / ORT dependency so it can be unit-tested directly in Node.
 */

export const DEFAULT_DETECTOR_INPUT_SIZE = 640;
export const DEFAULT_DETECTOR_LABELS = Object.freeze(['enemy', 'mate']);

/**
 * Compute exact 1:1 center-crop geometry for a decoded video frame.
 * When frameWidth/frameHeight >= inputSize (e.g. 1280x720 with inputSize=640),
 * extracts a native 1:1 pixel 640x640 square centered on the crosshair with zero downscaling.
 * When a dimension is smaller than inputSize, centers it inside the inputSize canvas (letterbox pad 114).
 */
export function computeCenterCropSpec(frameWidth, frameHeight, inputSize = DEFAULT_DETECTOR_INPUT_SIZE) {
  const fw = Math.max(1, Math.round(frameWidth));
  const fh = Math.max(1, Math.round(frameHeight));
  const sz = Math.max(32, Math.round(inputSize));

  const cropW = Math.min(fw, sz);
  const cropH = Math.min(fh, sz);
  const cropX = Math.floor((fw - cropW) * 0.5);
  const cropY = Math.floor((fh - cropH) * 0.5);

  // Place centered inside inputSize x inputSize (1:1 pixels, no scaling)
  const dstW = cropW;
  const dstH = cropH;
  const dstX = Math.floor((sz - dstW) * 0.5);
  const dstY = Math.floor((sz - dstH) * 0.5);

  return {
    inputSize: sz,
    frameWidth: fw,
    frameHeight: fh,
    cropX,
    cropY,
    cropW,
    cropH,
    dstX,
    dstY,
    dstW,
    dstH,
    scaleX: cropW / dstW,
    scaleY: cropH / dstH,
  };
}

/**
 * Convert an RGBA Uint8Array / Uint8ClampedArray of size (inputSize x inputSize x 4)
 * into a contiguous Float32Array in NCHW RGB [0, 1] layout.
 */
export function rgbaToNchwFloat32(rgba, inputSize = DEFAULT_DETECTOR_INPUT_SIZE) {
  const area = inputSize * inputSize;
  const out = new Float32Array(3 * area);
  const gOff = area;
  const bOff = area * 2;
  const inv255 = 1 / 255;
  for (let i = 0, p = 0; i < area; i++, p += 4) {
    out[i] = rgba[p] * inv255;
    out[gOff + i] = rgba[p + 1] * inv255;
    out[bOff + i] = rgba[p + 2] * inv255;
  }
  return out;
}

/** Intersection-over-Union for { x, y, w, h } boxes. */
export function computeBoxIoU(a, b) {
  const ax2 = a.x + a.w;
  const ay2 = a.y + a.h;
  const bx2 = b.x + b.w;
  const by2 = b.y + b.h;
  const ix1 = a.x > b.x ? a.x : b.x;
  const iy1 = a.y > b.y ? a.y : b.y;
  const ix2 = ax2 < bx2 ? ax2 : bx2;
  const iy2 = ay2 < by2 ? ay2 : by2;
  const iw = ix2 - ix1;
  const ih = iy2 - iy1;
  if (iw <= 0 || ih <= 0) return 0;
  const inter = iw * ih;
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 1e-6 ? inter / union : 0;
}

/**
 * Class-aware greedy Non-Maximum Suppression on candidate boxes.
 * Suppresses overlapping boxes of the same label while preserving distinct enemy/mate classes.
 */
export function classAwareNms(boxes, iouThreshold = 0.45, maxDetections = 32) {
  if (!boxes.length) return [];
  const sorted = boxes.slice().sort((a, b) => b.score - a.score);
  const kept = [];
  for (let i = 0; i < sorted.length; i++) {
    const cand = sorted[i];
    let suppressed = false;
    for (let j = 0; j < kept.length; j++) {
      if (kept[j].label === cand.label && computeBoxIoU(kept[j], cand) > iouThreshold) {
        suppressed = true;
        break;
      }
    }
    if (!suppressed) {
      kept.push(cand);
      if (kept.length >= maxDetections) break;
    }
  }
  return kept;
}

/**
 * Decode raw YOLOv8 ONNX output tensor ([1, 4+C, N] or [1, N, 4+C]) into
 * full-frame pixel coordinate detections: Array<{ x, y, w, h, score, label }>.
 */
export function decodeYoloDetections(outputData, dims, {
  cropSpec,
  labels = DEFAULT_DETECTOR_LABELS,
  confThreshold = 0.20,
  iouThreshold = 0.45,
  maxDetections = 32,
  minBoxW = 4,
  minBoxH = 6,
} = {}) {
  if (!outputData || !Array.isArray(dims) || dims.length < 3 || !cropSpec) return [];

  const d1 = dims[1];
  const d2 = dims[2];
  const numClasses = labels.length;
  const expectedChannels = 4 + numClasses;

  // Detect channel-first [1, 4+C, N] vs channel-last [1, N, 4+C]
  const channelFirst = d1 === expectedChannels || (d1 < d2 && d1 >= 5);
  const numBoxes = channelFirst ? d2 : d1;
  const numCh = channelFirst ? d1 : d2;
  const classCount = Math.min(numClasses, Math.max(0, numCh - 4));
  if (numBoxes <= 0 || classCount <= 0) return [];

  const {
    cropX,
    cropY,
    dstX = 0,
    dstY = 0,
    scaleX = 1,
    scaleY = 1,
    frameWidth,
    frameHeight,
  } = cropSpec;

  const candidates = [];

  for (let i = 0; i < numBoxes; i++) {
    let bestCls = -1;
    let bestScore = confThreshold;

    if (channelFirst) {
      for (let c = 0; c < classCount; c++) {
        const sc = outputData[(4 + c) * numBoxes + i];
        if (sc >= bestScore) {
          bestScore = sc;
          bestCls = c;
        }
      }
    } else {
      const base = i * numCh;
      for (let c = 0; c < classCount; c++) {
        const sc = outputData[base + 4 + c];
        if (sc >= bestScore) {
          bestScore = sc;
          bestCls = c;
        }
      }
    }

    if (bestCls < 0) continue;

    let cx;
    let cy;
    let bw;
    let bh;
    if (channelFirst) {
      cx = outputData[i];
      cy = outputData[numBoxes + i];
      bw = outputData[2 * numBoxes + i];
      bh = outputData[3 * numBoxes + i];
    } else {
      const base = i * numCh;
      cx = outputData[base];
      cy = outputData[base + 1];
      bw = outputData[base + 2];
      bh = outputData[base + 3];
    }

    const rawX1 = cropX + (cx - bw * 0.5 - dstX) * scaleX;
    const rawY1 = cropY + (cy - bh * 0.5 - dstY) * scaleY;
    const rawX2 = cropX + (cx + bw * 0.5 - dstX) * scaleX;
    const rawY2 = cropY + (cy + bh * 0.5 - dstY) * scaleY;

    const x1 = Math.max(0, Math.min(frameWidth, rawX1));
    const y1 = Math.max(0, Math.min(frameHeight, rawY1));
    const x2 = Math.max(0, Math.min(frameWidth, rawX2));
    const y2 = Math.max(0, Math.min(frameHeight, rawY2));
    const w = x2 - x1;
    const h = y2 - y1;
    if (w < minBoxW || h < minBoxH) continue;

    candidates.push({
      x: Number(x1.toFixed(1)),
      y: Number(y1.toFixed(1)),
      w: Number(w.toFixed(1)),
      h: Number(h.toFixed(1)),
      score: Number(bestScore.toFixed(4)),
      label: labels[bestCls],
    });
  }

  return classAwareNms(candidates, iouThreshold, maxDetections);
}
