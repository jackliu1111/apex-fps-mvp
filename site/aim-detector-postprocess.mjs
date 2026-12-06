/**
 * Pure preprocessing, YOLOv8 decoding, class-aware NMS, and coordinate mapping
 * for the Aim Review 640x640 center-crop enemy/teammate ONNX detector.
 * Zero DOM / Worker / ORT dependency so it can be unit-tested directly in Node.
 */

export const DEFAULT_DETECTOR_INPUT_SIZE = 640;
// Conservative cutoff in 1:1 analysis pixels: eight cells at the finest 8px detector stride.
export const SMALL_BODY_HEIGHT_PX = 64;
export const DEFAULT_DETECTOR_LABELS = Object.freeze(['enemy', 'mate']);

/**
 * Compute exact 1:1 center-crop geometry for a decoded video frame.
 * When frameWidth/frameHeight >= inputSize (e.g. 1280x720 with inputSize=640),
 * extracts a native 1:1 pixel 640x640 square centered on the crosshair with zero downscaling.
 * When a dimension is smaller than inputSize, centers it inside the inputSize canvas (letterbox pad 114).
 */
export function computeCenterCropSpec(frameWidth, frameHeight, inputSize = DEFAULT_DETECTOR_INPUT_SIZE, bounds = null) {
  const fw = Math.max(1, Math.round(frameWidth));
  const fh = Math.max(1, Math.round(frameHeight));
  const sz = Math.max(32, Math.round(inputSize));

  const left = bounds?.left ?? 0;
  const top = bounds?.top ?? 0;
  const viewWidth = (bounds?.right ?? fw) - left;
  const viewHeight = (bounds?.bottom ?? fh) - top;
  const cropW = Math.min(viewWidth, sz);
  const cropH = Math.min(viewHeight, sz);
  const cropX = left + Math.floor((viewWidth - cropW) * 0.5);
  const cropY = top + Math.floor((viewHeight - cropH) * 0.5);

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

/** The detail pass samples only the center half of the model image. Map it back to frame pixels. */
export function getDetailCropSpec(spec) {
  const size = spec.inputSize;
  const inset = Math.floor(size / 4);
  return {
    ...spec, cropX: spec.cropX + (inset - spec.dstX) * spec.scaleX,
    cropY: spec.cropY + (inset - spec.dstY) * spec.scaleY, dstX: 0, dstY: 0,
    cropW: size * spec.scaleX / 2, cropH: size * spec.scaleY / 2,
    dstW: size, dstH: size, scaleX: spec.scaleX / 2, scaleY: spec.scaleY / 2,
  };
}

/** Upsample the middle half of a prepared detector input for a second small-target pass. */
export function createDetailCrop(rgba, spec) {
  const size = spec.inputSize;
  const inset = Math.floor(size / 4);
  const pixels = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) {
    const row = (inset + (y >> 1)) * size + inset;
    for (let x = 0; x < size; x++) {
      const src = (row + (x >> 1)) * 4;
      const dst = (y * size + x) * 4;
      pixels[dst] = rgba[src];
      pixels[dst + 1] = rgba[src + 1];
      pixels[dst + 2] = rgba[src + 2];
      pixels[dst + 3] = 255;
    }
  }
  return { rgba: pixels, cropSpec: getDetailCropSpec(spec) };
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

function insideDetailCrop(box, detailSpec) {
  return box.x >= detailSpec.cropX && box.y >= detailSpec.cropY &&
    box.x + box.w <= detailSpec.cropX + detailSpec.cropW &&
    box.y + box.h <= detailSpec.cropY + detailSpec.cropH;
}

export function needsSmallBodyConfirmation(body, midpoint, detailSpec) {
  return body.label === 'enemy' && body.h < SMALL_BODY_HEIGHT_PX &&
    (midpoint || body.score >= 0.80) && insideDetailCrop(body, detailSpec);
}

function containsBoxCenter(a, b) {
  const x = b.x + b.w * 0.5;
  const y = b.y + b.h * 0.5;
  return x >= a.x && x <= a.x + a.w && y >= a.y && y <= a.y + a.h;
}

function competesForSameBody(a, b) {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  if (w <= 0 || h <= 0) return false;
  const overlap = w * h;
  const areaA = a.w * a.h;
  const areaB = b.w * b.h;
  if (overlap >= 0.50 * Math.min(areaA, areaB)) return true;
  return overlap >= 0.20 * (areaA + areaB - overlap) &&
    (containsBoxCenter(a, b) || containsBoxCenter(b, a));
}

function uniqueDetailMatch(body, normal, detail) {
  const matches = detail.filter(d => d.label === 'enemy' && computeBoxIoU(body, d) >= 0.50);
  if (matches.length !== 1) return null;
  const paired = matches[0];
  const competes = d => d.label === 'enemy' &&
    (competesForSameBody(body, d) || competesForSameBody(paired, d));
  if (normal.some(d => d !== body && competes(d)) || detail.some(d => d !== paired && competes(d))) return null;
  return paired;
}

/** A single, mutually unique match in full-frame coordinates, with no overlapping teammate at either scale. */
export function confirmSmallBodyDetections(normal, detail, midpoint, detailSpec) {
  const mates = [...normal, ...detail].filter(d => d.label === 'mate' && d.score >= 0.20);
  return normal.map(body => {
    if (!needsSmallBodyConfirmation(body, midpoint, detailSpec)) return body;
    const other = uniqueDetailMatch(body, normal, detail);
    if (!other || !insideDetailCrop(other, detailSpec)) return body;
    if (mates.some(m => computeBoxIoU(body, m) >= 0.20 || computeBoxIoU(other, m) >= 0.20)) return body;
    return { ...body, crossScaleConfirmed: true };
  });
}

/** Recheck only earlier positives whose crop geometry and teammate checks already passed. */
export function revalidateSmallBodyConfirmations(normal, detail = []) {
  return normal.map(body => {
    if (body.crossScaleConfirmed !== true || uniqueDetailMatch(body, normal, detail)) return body;
    const corrected = { ...body };
    delete corrected.crossScaleConfirmed;
    return corrected;
  });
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
