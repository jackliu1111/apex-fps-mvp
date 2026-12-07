/**
 * V2 Aim Review Engine (pure JS, zero DOM dependency).
 *
 * Implements:
 * 1. Hybrid enemy-detector + hardened Apex health-bar target fusion with teammate rejection
 *    and crosshair-proximity / temporal-continuity distractor gating.
 * 2. Optical-flow-guided inter-frame propagation & short occlusion bridging (<= 250ms).
 * 3. Background sparse optical flow (coarse-to-fine block matching + subpixel refinement + trimmed median)
 *    to decouple camera pan/tilt from independent target movement.
 * 4. Drift-free unwrapped trajectories, hitbox-normalized & velocity-aligned aim error modeling,
 *    contiguous miss-segment classification, and reload-safe HUD firing detection.
 */

import { buildManualAimTrack } from './aim-review-pick.mjs';
import { SMALL_BODY_HEIGHT_PX } from './aim-detector-postprocess.mjs';

export const AIM_STATES = Object.freeze({
  ON_TARGET: 'on_target',
  LAG: 'lag',
  OVERSHOOT: 'overshoot',
  AIM_HIGH: 'aim_high',
  AIM_LOW: 'aim_low',
  OFF_GATE: 'off_gate',
  NO_TARGET: 'no_target',
  UNCERTAIN: 'uncertain',
  LEFT: 'left',
  RIGHT: 'right',
  NOT_FIRING: 'not_firing',
});

/** Convert RGBA Uint8ClampedArray to single-channel luma Uint8Array. */
export function rgbaToGray(rgba, width, height) {
  const n = width * height;
  const gray = new Uint8Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    gray[i] = (rgba[p] * 77 + rgba[p + 1] * 150 + rgba[p + 2] * 29) >> 8;
  }
  return gray;
}

/** Downsample grayscale buffer by integer factor (e.g. 1280x720 -> 320x180 with factor=4). */
export function downsampleGray(gray, width, height, factor = 4) {
  const dw = Math.max(1, Math.floor(width / factor));
  const dh = Math.max(1, Math.floor(height / factor));
  const out = new Uint8Array(dw * dh);
  const f2 = factor * factor;
  for (let y = 0; y < dh; y++) {
    const sy0 = y * factor;
    const rowOut = y * dw;
    for (let x = 0; x < dw; x++) {
      const sx0 = x * factor;
      let sum = 0;
      for (let dy = 0; dy < factor; dy++) {
        const rowIn = (sy0 + dy) * width + sx0;
        for (let dx = 0; dx < factor; dx++) sum += gray[rowIn + dx];
      }
      out[rowOut + x] = (sum / f2) | 0;
    }
  }
  return { data: out, width: dw, height: dh, factor };
}

/**
 * Classify whether an RGB pixel belongs to Apex health-bar fills:
 * - crimson HP red
 * - dark empty slot
 * - 5 shield tiers (white, blue, purple, red evo, gold)
 */
function isCrimsonPixel(r, g, b) {
  return r >= 165 && g <= 78 && b <= 82 && (r - g) >= 105 && (r - b) >= 95 && b <= g + 35;
}

function isShieldFillPixel(r, g, b) {
  const luma = (r * 77 + g * 150 + b * 29) >> 8;
  const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
  const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
  const chroma = maxC - minC;
  // White shield: bright & neutral (unlike blue/cyan sky)
  if (luma > 212 && chroma < 28) return true;
  // Blue shield: vibrant Apex cyan-blue
  if (b > 145 && g > 90 && (b - r) > 55 && r < 140) return true;
  // Purple shield: high R + high B, depressed G
  if (r > 120 && b > 150 && g < 115 && (b - g) > 45 && (r - g) > 30) return true;
  // Gold shield: warm yellow-gold
  if (r > 185 && g > 145 && b < 95 && (r - b) > 95) return true;
  return false;
}

/**
 * Connected components on a binary 0/1 mask of size (rw x rh).
 * Lightweight BFS returning bounding boxes and pixel counts.
 */
function findBinaryComponents(mask, rw, rh) {
  const visited = new Uint8Array(rw * rh);
  const queue = new Int32Array(Math.min(rw * rh, 16384));
  const comps = [];
  for (let y = 0; y < rh; y++) {
    const rowOff = y * rw;
    for (let x = 0; x < rw; x++) {
      const idx = rowOff + x;
      if (!mask[idx] || visited[idx]) continue;
      visited[idx] = 1;
      let head = 0;
      let tail = 0;
      queue[tail++] = idx;
      let minX = x;
      let maxX = x;
      let minY = y;
      let maxY = y;
      let area = 0;
      while (head < tail) {
        const cur = queue[head++];
        const cx = cur % rw;
        const cy = (cur / rw) | 0;
        area++;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;
        // 4-connected neighbors
        if (cx > 0) {
          const n = cur - 1;
          if (mask[n] && !visited[n] && tail < queue.length) { visited[n] = 1; queue[tail++] = n; }
        }
        if (cx + 1 < rw) {
          const n = cur + 1;
          if (mask[n] && !visited[n] && tail < queue.length) { visited[n] = 1; queue[tail++] = n; }
        }
        if (cy > 0) {
          const n = cur - rw;
          if (mask[n] && !visited[n] && tail < queue.length) { visited[n] = 1; queue[tail++] = n; }
        }
        if (cy + 1 < rh) {
          const n = cur + rw;
          if (mask[n] && !visited[n] && tail < queue.length) { visited[n] = 1; queue[tail++] = n; }
        }
      }
      comps.push({
        x: minX,
        y: minY,
        w: maxX - minX + 1,
        h: maxY - minY + 1,
        area,
      });
    }
  }
  return comps;
}

/**
 * Detect Apex enemy health bar in an RGBA frame, expand to full bar width across all shield/HP/empty
 * segments, and estimate torso bounding box & aim anchor directly below it.
 *
 * Returns null if no credible health bar is found, or:
 * { bbox: [x,y,w,h], anchor: [cx,cy], bar: [bx,by,bw,bh], conf: number }
 */
export function detectHealthBarInRgba(rgba, width, height, prevCenter = null) {
  const scale = height / 720;
  // Tighter central gameplay band: excludes minimap, top-right killfeed, bottom-left squad HUD,
  // and bottom weapon/ammo/tactical HUD (y < 0.78).
  const x0 = Math.floor(width * 0.20);
  const x1 = Math.ceil(width * 0.80);
  const y0 = Math.floor(height * 0.06);
  const y1 = Math.ceil(height * 0.78);
  const rw = x1 - x0;
  const rh = y1 - y0;
  if (rw < 32 || rh < 32) return null;

  // Build crimson HP seed mask (+ horizontal 1px gap bridge)
  const rawMask = new Uint8Array(rw * rh);
  for (let y = 0; y < rh; y++) {
    const gy = y0 + y;
    const rowMask = y * rw;
    const rowRgba = (gy * width + x0) * 4;
    for (let x = 0; x < rw; x++) {
      const p = rowRgba + x * 4;
      if (isCrimsonPixel(rgba[p], rgba[p + 1], rgba[p + 2])) {
        rawMask[rowMask + x] = 1;
      }
    }
  }
  // Horizontal close (bridge 1px anti-aliased gap)
  const seedMask = new Uint8Array(rawMask);
  for (let y = 0; y < rh; y++) {
    const row = y * rw;
    for (let x = 1; x < rw - 1; x++) {
      if (!rawMask[row + x] && rawMask[row + x - 1] && rawMask[row + x + 1]) {
        seedMask[row + x] = 1;
      }
    }
  }

  const minSeedW = Math.max(6, Math.round(7 * scale));
  const maxSeedW = Math.round(92 * scale);
  const minSeedH = Math.max(2, Math.round(2 * scale));
  const maxSeedH = Math.max(7, Math.round(8 * scale));
  const maxBarW = Math.round(78 * scale);
  const minBarW = Math.round(44 * scale);
  const stdBarW = Math.round(58 * scale);
  const expandLeft = Math.round(58 * scale);
  const expandRight = Math.round(68 * scale);
  const maxJumpPx = Math.round(120 * scale);

  const comps = findBinaryComponents(seedMask, rw, rh);
  const cands = [];

  for (let i = 0; i < comps.length; i++) {
    const c = comps[i];
    if (c.w < minSeedW || c.w > maxSeedW || c.h < minSeedH || c.h > maxSeedH) continue;
    const aspect = c.w / Math.max(c.h, 1);
    const fill = c.area / Math.max(c.w * c.h, 1);
    if (aspect < 2.0 || fill < 0.58) continue;

    const gx = x0 + c.x;
    const gy = y0 + c.y;

    // Exclude corner HUD zones (top-right killfeed, bottom-left squad HUD, top-left minimap)
    const seedCx = gx + c.w * 0.5;
    const seedCy = gy + c.h * 0.5;
    if (seedCx > width * 0.68 && seedCy < height * 0.24) continue;
    if (seedCx < width * 0.30 && seedCy > height * 0.70) continue;
    if (seedCx < width * 0.24 && seedCy < height * 0.24) continue;

    const rowY0 = Math.max(0, gy - 1);
    const rowY1 = Math.min(height, gy + c.h + 1);
    const rowSpan = Math.max(1, rowY1 - rowY0);
    const stripX0 = Math.max(0, gx - expandLeft);
    const stripX1 = Math.min(width, gx + c.w + expandRight);
    const stripW = stripX1 - stripX0;
    if (stripW < minSeedW) continue;

    const topBorderY1 = Math.max(0, gy - 1);
    const topBorderY2 = Math.max(0, gy - Math.max(2, Math.round(2 * scale)));
    const botBorderY1 = Math.min(height - 1, gy + c.h);
    const botBorderY2 = Math.min(height - 1, gy + c.h + Math.max(1, Math.round(1 * scale)));

    // Verify dark capsule border & no vertical crimson/pink bleed directly above/below the seed
    let seedTopDark = 0;
    let seedBotDark = 0;
    let seedBorderRed = 0;
    let seedInteriorLumaSum = 0;
    let seedBorderLumaSum = 0;
    for (let sx = 0; sx < c.w; sx++) {
      const px = gx + sx;
      const pT1 = (topBorderY1 * width + px) * 4;
      const pT2 = (topBorderY2 * width + px) * 4;
      const pB1 = (botBorderY1 * width + px) * 4;
      const pB2 = (botBorderY2 * width + px) * 4;
      const tL1 = (rgba[pT1] * 77 + rgba[pT1 + 1] * 150 + rgba[pT1 + 2] * 29) >> 8;
      const tL2 = (rgba[pT2] * 77 + rgba[pT2 + 1] * 150 + rgba[pT2 + 2] * 29) >> 8;
      const bL1 = (rgba[pB1] * 77 + rgba[pB1 + 1] * 150 + rgba[pB1 + 2] * 29) >> 8;
      const bL2 = (rgba[pB2] * 77 + rgba[pB2 + 1] * 150 + rgba[pB2 + 2] * 29) >> 8;
      const topL = Math.min(tL1, tL2);
      const botL = Math.min(bL1, bL2);
      if (topL < 110) seedTopDark++;
      if (botL < 110) seedBotDark++;
      seedBorderLumaSum += (topL + botL) * 0.5;
      if (
        isCrimsonPixel(rgba[pT2], rgba[pT2 + 1], rgba[pT2 + 2]) ||
        isCrimsonPixel(rgba[pB2], rgba[pB2 + 1], rgba[pB2 + 2])
      ) {
        seedBorderRed++;
      }
      const pMid = ((gy + (c.h >> 1)) * width + px) * 4;
      seedInteriorLumaSum += (rgba[pMid] * 77 + rgba[pMid + 1] * 150 + rgba[pMid + 2] * 29) >> 8;
    }
    const topDarkFrac = seedTopDark / c.w;
    const botDarkFrac = seedBotDark / c.w;
    const borderRedFrac = seedBorderRed / c.w;
    const avgBorderLuma = seedBorderLumaSum / c.w;
    const avgInteriorLuma = seedInteriorLumaSum / c.w;
    // Require dark border/capsule contrast above AND below the crimson segment, without red bleeding vertically
    if (topDarkFrac < 0.55 || botDarkFrac < 0.55 || borderRedFrac > 0.18) continue;
    if (avgInteriorLuma - avgBorderLuma < 8 && avgBorderLuma > 70) continue;

    const isBarCol = new Uint8Array(stripW);
    for (let sx = 0; sx < stripW; sx++) {
      const px = stripX0 + sx;
      let redCnt = 0;
      let darkCnt = 0;
      let shieldCnt = 0;
      for (let py = rowY0; py < rowY1; py++) {
        const p = (py * width + px) * 4;
        const r = rgba[p];
        const g = rgba[p + 1];
        const b = rgba[p + 2];
        const luma = (r * 77 + g * 150 + b * 29) >> 8;
        if (isCrimsonPixel(r, g, b)) redCnt++;
        if (luma < 92) darkCnt++;
        if (isShieldFillPixel(r, g, b)) shieldCnt++;
      }
      const pTop = (topBorderY2 * width + px) * 4;
      const pBot = (botBorderY2 * width + px) * 4;
      const topLuma = (rgba[pTop] * 77 + rgba[pTop + 1] * 150 + rgba[pTop + 2] * 29) >> 8;
      const botLuma = (rgba[pBot] * 77 + rgba[pBot + 1] * 150 + rgba[pBot + 2] * 29) >> 8;
      const hasBorder = topLuma < 115 && botLuma < 115;
      const hasAnyBorder = topLuma < 115 || botLuma < 115;

      if (redCnt / rowSpan > 0.28 || (darkCnt / rowSpan > 0.38 && hasAnyBorder) || (shieldCnt / rowSpan > 0.36 && hasBorder)) {
        isBarCol[sx] = 1;
      }
    }

    const redRelL = gx - stripX0;
    const redRelR = redRelL + c.w - 1;
    let bl = redRelL;
    while (bl > 0 && (isBarCol[bl - 1] || (bl > 1 && isBarCol[bl - 2]))) {
      bl--;
      if (redRelR - bl > maxBarW) break;
    }
    let br = redRelR;
    while (br < stripW - 1 && (isBarCol[br + 1] || (br + 1 < stripW - 1 && isBarCol[br + 2]))) {
      br++;
      if (br - bl > maxBarW) break;
    }

    let fullX = stripX0 + bl;
    let fullW = Math.max(c.w, br - bl + 1);
    if (fullW < minBarW) {
      const pad = (stdBarW - fullW) * 0.5;
      fullX = Math.max(0, fullX - pad);
      fullW = stdBarW;
    } else if (fullW > maxBarW + Math.round(6 * scale)) {
      fullW = Math.round(68 * scale);
    }

    const barCx = fullX + fullW * 0.5;
    const barCy = gy + c.h * 0.5;
    const distCenter = Math.hypot(barCx - width * 0.5, barCy - height * 0.5);
    const borderQuality = 0.5 * (topDarkFrac + botDarkFrac);
    let score;
    if (prevCenter) {
      const distPrev = Math.hypot(barCx - prevCenter[0], barCy - prevCenter[1]);
      if (distPrev > maxJumpPx) continue;
      score = -distPrev - 0.05 * distCenter + 0.3 * Math.min(fullW, Math.round(72 * scale)) + 15 * borderQuality;
    } else {
      score = -distCenter + 2.0 * Math.min(c.area, Math.round(250 * scale * scale)) + 25 * borderQuality;
    }

    cands.push({ score, fullX, gy, fullW, bh: c.h, barCx, barCy, borderQuality });
  }

  if (!cands.length) return null;
  cands.sort((a, b) => b.score - a.score);
  const best = cands[0];

  const estW = Math.max(20 * scale, Math.min(44 * scale, best.fullW * 0.44));
  const estH = Math.max(42 * scale, Math.min(90 * scale, best.fullW * 0.96));
  const headGap = Math.max(8 * scale, best.bh * 2.2);
  let boxCx = best.barCx;
  const boxTop = best.gy + best.bh + headGap;
  const boxCy = boxTop + estH * 0.44;

  // Refine horizontal center conservatively toward silhouette vertical edge energy below the bar
  const sy0 = Math.max(0, Math.floor(boxTop));
  const sy1 = Math.min(height, Math.ceil(boxTop + estH * 0.85));
  const sx0 = Math.max(1, Math.floor(best.barCx - estW * 0.75));
  const sx1 = Math.min(width - 2, Math.ceil(best.barCx + estW * 0.75));
  const patchW = sx1 - sx0;
  const patchH = sy1 - sy0;
  if (patchW > 8 && patchH > 8) {
    const colEnergy = new Float64Array(patchW);
    for (let y = sy0; y < sy1; y++) {
      const row = y * width;
      for (let k = 0; k < patchW; k++) {
        const px = sx0 + k;
        const pL = (row + px - 1) * 4;
        const pR = (row + px + 1) * 4;
        const lL = (rgba[pL] * 77 + rgba[pL + 1] * 150 + rgba[pL + 2] * 29) >> 8;
        const lR = (rgba[pR] * 77 + rgba[pR + 1] * 150 + rgba[pR + 2] * 29) >> 8;
        colEnergy[k] += Math.abs(lR - lL);
      }
    }
    const sorted = Array.from(colEnergy).sort((a, b) => a - b);
    const med = sorted[(sorted.length / 2) | 0];
    const maxE = sorted[sorted.length - 1];
    if (maxE / patchH > 4.5) {
      let wSum = 0;
      let xSum = 0;
      for (let k = 0; k < patchW; k++) {
        const wv = Math.max(0, colEnergy[k] - med);
        wSum += wv;
        xSum += (sx0 + k) * wv;
      }
      if (wSum > 1e-3) {
        const refinedCx = xSum / wSum;
        boxCx = 0.65 * best.barCx + 0.35 * refinedCx;
      }
    }
  }

  return {
    bbox: [boxCx - estW * 0.5, boxTop, estW, estH],
    anchor: [boxCx, boxCy],
    bar: [best.fullX, best.gy, best.fullW, best.bh],
    conf: Number(Math.max(0.55, Math.min(1.0, best.borderQuality)).toFixed(3)),
  };
}

/**
 * Estimate global background pixel translation (dgX, dgY) in original frame pixel coordinates
 * using coarse-to-fine block matching on downsampled grayscale buffers (typically 320x180).
 * Masks out HUD borders, bottom-center weapon model, and an optional tracked enemy excludeBox.
 */
export function estimateBackgroundFlowGray(prevDown, currDown, excludeBox = null) {
  const { data: g0, width: dw, height: dh, factor } = prevDown;
  const g1 = currDown.data;
  if (!g0 || !g1 || g0.length !== g1.length) {
    return { dgX: 0, dgY: 0, inliers: 0 };
  }

  // Mask bounds in downsampled coordinates
  const minX = Math.floor(dw * 0.14);
  const maxX = Math.ceil(dw * 0.86);
  const minY = Math.floor(dh * 0.08);
  const maxY = Math.ceil(dh * 0.64);
  const weapX0 = Math.floor(dw * 0.30);
  const weapX1 = Math.ceil(dw * 0.70);
  const weapY0 = Math.floor(dh * 0.44);

  let tbX0 = -1;
  let tbY0 = -1;
  let tbX1 = -1;
  let tbY1 = -1;
  const boxObj = excludeBox && typeof excludeBox === 'object' && !Array.isArray(excludeBox) && excludeBox.excludeBox
    ? excludeBox.excludeBox
    : excludeBox;
  if (boxObj) {
    const bx = Array.isArray(boxObj) ? boxObj[0] : boxObj.x;
    const by = Array.isArray(boxObj) ? boxObj[1] : boxObj.y;
    const bw = Array.isArray(boxObj) ? boxObj[2] : boxObj.w;
    const bh = Array.isArray(boxObj) ? boxObj[3] : boxObj.h;
    if (Number.isFinite(bx) && Number.isFinite(by) && bw > 0 && bh > 0) {
      // Tighter padding for large close-range detector boxes so background flow inliers aren't starved
      const isLargeBox = bw > 60 || bh > 120;
      const padX = isLargeBox ? bw * 0.25 : bw * 0.9;
      const padTop = isLargeBox ? bh * 0.20 : bh * 0.85;
      const padBot = isLargeBox ? bh * 0.15 : bh * 0.55;
      tbX0 = Math.floor((bx - padX) / factor);
      tbY0 = Math.floor((by - padTop) / factor);
      tbX1 = Math.ceil((bx + bw + padX) / factor);
      tbY1 = Math.ceil((by + bh + padBot) / factor);
    }
  }

  // Stratified grid feature selection: pick highest-contrast point inside each cell
  const patchR = 4; // 9x9 patch in 320x180 (~36x36 in 1280x720)
  const searchR = Math.min(18, Math.max(6, Math.floor(Math.min(dw, dh) / 4) - patchR - 2)); // +/- 18px in 320x180 => +/- 72px per frame
  const margin = patchR + searchR + 2;
  const cellW = 24;
  const cellH = 18;
  const points = [];

  for (let cy = Math.max(minY, margin); cy < Math.min(maxY, dh - margin); cy += cellH) {
    for (let cx = Math.max(minX, margin); cx < Math.min(maxX, dw - margin); cx += cellW) {
      let bestScore = 0;
      let bestX = -1;
      let bestY = -1;
      const yLim = Math.min(cy + cellH, maxY, dh - margin);
      const xLim = Math.min(cx + cellW, maxX, dw - margin);
      for (let py = cy; py < yLim; py += 2) {
        const row = py * dw;
        for (let px = cx; px < xLim; px += 2) {
          if (py >= weapY0 && px >= weapX0 && px <= weapX1) continue;
          if (px >= tbX0 && px <= tbX1 && py >= tbY0 && py <= tbY1) continue;
          const idx = row + px;
          const gx = Math.abs(g0[idx + 1] - g0[idx - 1]);
          const gy = Math.abs(g0[idx + dw] - g0[idx - dw]);
          const score = Math.min(gx, gy) + 0.35 * (gx + gy);
          if (score > bestScore) {
            bestScore = score;
            bestX = px;
            bestY = py;
          }
        }
      }
      if (bestScore >= 12 && bestX >= 0) {
        points.push([bestX, bestY]);
      }
    }
  }

  if (points.length < 5) {
    return { dgX: 0, dgY: 0, inliers: 0 };
  }

  const patchSad = (imgA, ax, ay, imgB, bx, by) => {
    let sad = 0;
    for (let dy = -patchR; dy <= patchR; dy += 2) {
      const rA = (ay + dy) * dw + ax;
      const rB = (by + dy) * dw + bx;
      for (let dx = -patchR; dx <= patchR; dx += 2) {
        sad += Math.abs(imgA[rA + dx] - imgB[rB + dx]);
      }
    }
    return sad;
  };

  const flows = [];
  for (let i = 0; i < points.length; i++) {
    const [px, py] = points[i];
    // Coarse step-2 search
    let bestDx = 0;
    let bestDy = 0;
    let bestSad = Infinity;
    for (let dy = -searchR; dy <= searchR; dy += 2) {
      for (let dx = -searchR; dx <= searchR; dx += 2) {
        const s = patchSad(g0, px, py, g1, px + dx, py + dy);
        if (s < bestSad) {
          bestSad = s;
          bestDx = dx;
          bestDy = dy;
        }
      }
    }
    // Fine +/-2px integer refinement
    let fDx = bestDx;
    let fDy = bestDy;
    let fSad = bestSad;
    for (let dy = bestDy - 2; dy <= bestDy + 2; dy++) {
      if (py + dy < patchR + 1 || py + dy >= dh - patchR - 1) continue;
      for (let dx = bestDx - 2; dx <= bestDx + 2; dx++) {
        if (px + dx < patchR + 1 || px + dx >= dw - patchR - 1) continue;
        const s = patchSad(g0, px, py, g1, px + dx, py + dy);
        if (s < fSad) {
          fSad = s;
          fDx = dx;
          fDy = dy;
        }
      }
    }
    // Reject terrible patch matches (25 sampled pixels in 9x9 stride-2)
    if (fSad / 25 > 22) continue;

    // Parabolic subpixel refinement along X and Y
    let subX = fDx;
    let subY = fDy;
    if (px + fDx - 1 >= patchR && px + fDx + 1 < dw - patchR) {
      const sL = patchSad(g0, px, py, g1, px + fDx - 1, py + fDy);
      const sR = patchSad(g0, px, py, g1, px + fDx + 1, py + fDy);
      const denom = sL - 2 * fSad + sR;
      if (denom > 1) subX += Math.max(-0.5, Math.min(0.5, 0.5 * (sL - sR) / denom));
    }
    if (py + fDy - 1 >= patchR && py + fDy + 1 < dh - patchR) {
      const sU = patchSad(g0, px, py, g1, px + fDx, py + fDy - 1);
      const sD = patchSad(g0, px, py, g1, px + fDx, py + fDy + 1);
      const denom = sU - 2 * fSad + sD;
      if (denom > 1) subY += Math.max(-0.5, Math.min(0.5, 0.5 * (sU - sD) / denom));
    }
    flows.push([subX, subY]);
  }

  if (flows.length < 4) {
    return { dgX: 0, dgY: 0, inliers: flows.length };
  }

  const medianOf = (arr) => {
    const s = arr.slice().sort((a, b) => a - b);
    const m = (s.length / 2) | 0;
    return s.length % 2 ? s[m] : 0.5 * (s[m - 1] + s[m]);
  };

  const medX = medianOf(flows.map((f) => f[0]));
  const medY = medianOf(flows.map((f) => f[1]));
  const dists = flows.map((f) => Math.hypot(f[0] - medX, f[1] - medY));
  const sortedDists = dists.slice().sort((a, b) => a - b);
  const p65 = sortedDists[Math.min(sortedDists.length - 1, Math.floor(sortedDists.length * 0.65))];
  const thresh = Math.max(0.85, p65);

  const inlierX = [];
  const inlierY = [];
  for (let i = 0; i < flows.length; i++) {
    if (dists[i] <= thresh) {
      inlierX.push(flows[i][0]);
      inlierY.push(flows[i][1]);
    }
  }

  const dgX = (inlierX.length >= 3 ? medianOf(inlierX) : medX) * factor;
  const dgY = (inlierY.length >= 3 ? medianOf(inlierY) : medY) * factor;
  return { dgX, dgY, inliers: inlierX.length || flows.length };
}

/** 5-tap symmetric smoothing kernel (Savitzky-Golay / quadratic approximation). */
function smoothSeries(values, radius = 2) {
  const n = values.length;
  if (n < radius * 2 + 1) return values.slice();
  const weights = radius === 2
    ? [-3 / 35, 12 / 35, 17 / 35, 12 / 35, -3 / 35]
    : radius === 3
      ? [-2 / 21, 3 / 21, 6 / 21, 7 / 21, 6 / 21, 3 / 21, -2 / 21]
      : [-21 / 231, 14 / 231, 39 / 231, 54 / 231, 59 / 231, 54 / 231, 39 / 231, 14 / 231, -21 / 231];
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    if (i < radius || i >= n - radius) {
      out[i] = values[i];
      continue;
    }
    let acc = 0;
    for (let k = -radius; k <= radius; k++) {
      acc += values[i + k] * weights[k + radius];
    }
    out[i] = acc;
  }
  return out;
}

/**
 * Detect active non-black content bounds (handling pillarboxed ultrawide / letterboxed recordings).
 */
export function detectContentBounds(rgba, width, height) {
  let right = width;
  const minRight = Math.floor(width * 0.65);
  const yStart = Math.floor(height * 0.12);
  const yEnd = Math.ceil(height * 0.88);
  for (let x = width - 1; x >= minRight; x--) {
    let hasContent = false;
    for (let y = yStart; y < yEnd; y += 6) {
      const p = (y * width + x) * 4;
      if (rgba[p] + rgba[p + 1] + rgba[p + 2] > 18) {
        hasContent = true;
        break;
      }
    }
    if (hasContent) {
      right = x + 1;
      break;
    }
  }

  let left = 0;
  for (let x = 0; x < width * 0.35; x++) {
    let active = false;
    for (let y = yStart; y < yEnd; y += 6) {
      const p = (y * width + x) * 4;
      if (rgba[p] + rgba[p + 1] + rgba[p + 2] > 18) { active = true; break; }
    }
    if (active) { left = x; break; }
  }

  let bottom = height;
  const minBottom = Math.floor(height * 0.72);
  const xStart = Math.floor(width * 0.15);
  const xEnd = Math.ceil(Math.min(width, right) * 0.85);
  for (let y = height - 1; y >= minBottom; y--) {
    let hasContent = false;
    for (let x = xStart; x < xEnd; x += 8) {
      const p = (y * width + x) * 4;
      if (rgba[p] + rgba[p + 1] + rgba[p + 2] > 18) {
        hasContent = true;
        break;
      }
    }
    if (hasContent) {
      bottom = y + 1;
      break;
    }
  }

  let top = 0;
  const maxTop = Math.floor(height * 0.25);
  for (let y = 0; y < maxTop; y++) {
    let hasContent = false;
    for (let x = xStart; x < xEnd; x += 8) {
      const p = (y * width + x) * 4;
      if (rgba[p] + rgba[p + 1] + rgba[p + 2] > 18) {
        hasContent = true;
        break;
      }
    }
    if (hasContent) {
      top = y;
      break;
    }
  }

  const contentHeight = Math.max(120, bottom - top);
  return { left, right, top, bottom, height: contentHeight };
}

/**
 * Extract compact foreground masks for the Apex bottom-right weapon HUD:
 * - magazine ammo digits (bright neutral white or low-ammo red/orange)
 * - weapon silhouette immediately to the left (bright neutral white)
 */
export function extractHudWeaponSnapshot(rgba, width, height, contentBounds = null) {
  const right = Math.min(width, contentBounds?.right ?? width);
  const bottom = Math.min(height, contentBounds?.bottom ?? height);
  const contentH = contentBounds?.height ?? height;
  const s = contentH / 720;

  const ax0 = Math.max(0, Math.round(right - 156 * s));
  const ax1 = Math.min(width, Math.round(right - 88 * s));
  const ay0 = Math.max(0, Math.round(bottom - 94 * s));
  const ay1 = Math.min(height, Math.round(bottom - 54 * s));

  const wx0 = Math.max(0, Math.round(right - 252 * s));
  const wx1 = Math.min(width, Math.round(right - 158 * s));
  const wy0 = Math.max(0, Math.round(bottom - 92 * s));
  const wy1 = Math.min(height, Math.round(bottom - 54 * s));

  const aw = ax1 - ax0;
  const ah = ay1 - ay0;
  const ww = wx1 - wx0;
  const wh = wy1 - wy0;
  if (aw < 12 || ah < 10 || ww < 16 || wh < 10) {
    return {
      ammoMask: new Uint8Array(0),
      ammoW: 0,
      ammoH: 0,
      ammoPixels: 0,
      lowAmmoPixels: 0,
      leftAmmoPixels: 0,
      weapMask: new Uint8Array(0),
      weapPixels: 0,
      valid: false,
    };
  }

  const ammoMask = new Uint8Array(aw * ah);
  const ammoMidX = aw >> 1;
  let ammoPixels = 0;
  let lowAmmoPixels = 0;
  let leftAmmoPixels = 0;
  for (let y = 0; y < ah; y++) {
    const rowOff = (ay0 + y) * width + ax0;
    const dstOff = y * aw;
    for (let x = 0; x < aw; x++) {
      const p = (rowOff + x) * 4;
      const r = rgba[p];
      const g = rgba[p + 1];
      const b = rgba[p + 2];
      const luma = (r * 77 + g * 150 + b * 29) >> 8;
      const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
      const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
      const chroma = maxC - minC;
      // Crisp opaque bright white digits OR low-ammo glowing red/orange digits
      const isWhite = luma > 216 && chroma < 36;
      const isLowAmmoRed = r > 205 && (r - b) > 85 && (r - g) > 65 && luma > 72;
      if (isWhite || isLowAmmoRed) {
        ammoMask[dstOff + x] = 1;
        ammoPixels++;
        if (isLowAmmoRed) lowAmmoPixels++;
        if (x < ammoMidX) leftAmmoPixels++;
      }
    }
  }

  const weapMask = new Uint8Array(ww * wh);
  let weapPixels = 0;
  for (let y = 0; y < wh; y++) {
    const rowOff = (wy0 + y) * width + wx0;
    const dstOff = y * ww;
    for (let x = 0; x < ww; x++) {
      const p = (rowOff + x) * 4;
      const r = rgba[p];
      const g = rgba[p + 1];
      const b = rgba[p + 2];
      const luma = (r * 77 + g * 150 + b * 29) >> 8;
      const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
      const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
      if (luma > 180 && (maxC - minC) < 55) {
        weapMask[dstOff + x] = 1;
        weapPixels++;
      }
    }
  }

  const ammoFrac = ammoPixels / (aw * ah);
  const weapFrac = weapPixels / (ww * wh);
  const valid = ammoFrac >= 0.015 && ammoFrac <= 0.50 && weapFrac >= 0.05 && weapFrac <= 0.65;
  return {
    ammoMask,
    ammoW: aw,
    ammoH: ah,
    ammoPixels,
    lowAmmoPixels,
    leftAmmoPixels,
    weapMask,
    weapPixels,
    valid,
  };
}

function maskDiffRatio(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) return 0;
  let diff = 0;
  let union = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) diff++;
    if (a[i] || b[i]) union++;
  }
  return union >= 15 ? diff / union : 0;
}

function rightHalfDiffRatio(a, b, w, h) {
  if (!a || !b || a.length !== b.length || w < 8 || h < 4) return 0;
  const xMid = w >> 1;
  let diff = 0;
  let union = 0;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = xMid; x < w; x++) {
      const idx = row + x;
      if (a[idx] !== b[idx]) diff++;
      if (a[idx] || b[idx]) union++;
    }
  }
  return union >= 15 ? diff / union : 0;
}

/**
 * Stateful frame-to-frame tracker detecting local-player magazine ammo ticks
 * while separating real shots from weapon swaps, reloads (e.g. 0->25), holsters, and compression jitter.
 */
export function createHudFiringTracker() {
  let baselineAmmo = null;
  let baselineAmmoPixels = 0;
  let baselineLowAmmoFrac = 0;
  let baselineLeftPixels = 0;
  let baselineWeap = null;
  let prevValid = false;
  let swapCooldownUntil = -Infinity;

  const setBaseline = (snap) => {
    baselineAmmo = snap.ammoMask;
    baselineAmmoPixels = snap.ammoPixels;
    baselineLowAmmoFrac = snap.ammoPixels > 0 ? snap.lowAmmoPixels / snap.ammoPixels : 0;
    baselineLeftPixels = snap.leftAmmoPixels;
    baselineWeap = snap.weapMask;
  };

  return {
    update(rgba, width, height, timestamp, contentBounds = null) {
      const snap = extractHudWeaponSnapshot(rgba, width, height, contentBounds);
      if (!snap.valid) {
        const weaponSwap = prevValid;
        prevValid = false;
        baselineAmmo = null;
        baselineWeap = null;
        baselineAmmoPixels = 0;
        baselineLowAmmoFrac = 0;
        baselineLeftPixels = 0;
        if (weaponSwap) swapCooldownUntil = timestamp + 0.12;
        return { hudValid: false, ammoTick: false, weaponSwap, reloadJump: false, ammoDiff: 0, weapDiff: 0 };
      }

      if (!prevValid || !baselineAmmo || !baselineWeap || baselineAmmo.length !== snap.ammoMask.length || baselineWeap.length !== snap.weapMask.length) {
        prevValid = true;
        setBaseline(snap);
        swapCooldownUntil = Math.max(swapCooldownUntil, timestamp + 0.08);
        return { hudValid: true, ammoTick: false, weaponSwap: false, reloadJump: false, ammoDiff: 0, weapDiff: 0 };
      }

      const fullAmmoDiff = maskDiffRatio(baselineAmmo, snap.ammoMask);
      const onesAmmoDiff = rightHalfDiffRatio(baselineAmmo, snap.ammoMask, snap.ammoW, snap.ammoH);
      const ammoDiff = Math.max(fullAmmoDiff, onesAmmoDiff * 0.85);
      const weapDiff = maskDiffRatio(baselineWeap, snap.weapMask);

      if (weapDiff > 0.14) {
        setBaseline(snap);
        swapCooldownUntil = timestamp + 0.12;
        return { hudValid: true, ammoTick: false, weaponSwap: true, reloadJump: false, ammoDiff, weapDiff };
      }

      if (timestamp < swapCooldownUntil) {
        setBaseline(snap);
        return { hudValid: true, ammoTick: false, weaponSwap: false, reloadJump: false, ammoDiff, weapDiff };
      }

      // Detect reload jumps (e.g. 0->25, low-ammo red -> full white, or single-digit -> double-digit surge)
      const curLowAmmoFrac = snap.ammoPixels > 0 ? snap.lowAmmoPixels / snap.ammoPixels : 0;
      const redToWhiteReload = baselineLowAmmoFrac >= 0.45 && curLowAmmoFrac <= 0.15;
      const digitSurgeReload = baselineLeftPixels < 12 && snap.leftAmmoPixels >= 28;
      const pixelSurgeReload = baselineAmmoPixels > 0 && snap.ammoPixels > baselineAmmoPixels * 1.48 && ammoDiff >= 0.18;
      if (redToWhiteReload || digitSurgeReload || pixelSurgeReload) {
        setBaseline(snap);
        swapCooldownUntil = timestamp + 0.12;
        return { hudValid: true, ammoTick: false, weaponSwap: false, reloadJump: true, ammoDiff, weapDiff };
      }

      const ammoTick = (fullAmmoDiff >= 0.18 || onesAmmoDiff * 0.85 >= 0.20) && weapDiff <= 0.10;
      if (ammoTick) {
        setBaseline(snap);
      } else if (weapDiff < 0.04) {
        baselineWeap = snap.weapMask;
      }

      return { hudValid: true, ammoTick, weaponSwap: false, reloadJump: false, ammoDiff, weapDiff };
    },
  };
}

/**
 * Determine active local-player firing frames using fused HUD magazine ticks + audio gunshot score,
 * with automatic fallback to audio-only gating when bottom-right HUD is absent or obscured.
 */
export function resolveFiringSchedule(rawFrames, fps = 60) {
  const N = rawFrames.length;
  const isFiring = new Uint8Array(N);
  if (N === 0) {
    return { isFiring, firingMode: 'none', firingSpans: [], confirmedTickCount: 0 };
  }

  const safeFps = fps > 0 ? fps : 60;
  let hudValidCount = 0;
  let audioValidCount = 0;
  for (let i = 0; i < N; i++) {
    const rf = rawFrames[i];
    if (rf.hudValid) hudValidCount++;
    if (rf.hasAudioScore !== undefined ? rf.hasAudioScore : Number.isFinite(rf.gunScore)) {
      audioValidCount++;
    }
  }

  const hasHud = hudValidCount >= Math.max(3, Math.floor(N * 0.25));
  const hasAudio = audioValidCount >= Math.max(2, Math.floor(N * 0.25));

  const getTime = (i) => (Number.isFinite(rawFrames[i].t) ? rawFrames[i].t : i / safeFps);
  const getGun = (i) => (Number.isFinite(rawFrames[i].gunScore) ? Math.max(0, Math.min(1, rawFrames[i].gunScore)) : 0);

  let firingMode = 'none';
  let confirmedTickCount = 0;

  const hasSwapBetween = (a, b) => {
    for (let k = a + 1; k <= b; k++) {
      if (rawFrames[k].weaponSwap) return true;
    }
    return false;
  };

  const applyTicksToMask = (tickIndices, { leadSec = 0.06, tailSec = 0.14, bridgeSec = 0.45 } = {}) => {
    if (!tickIndices.length) return;
    // Mark immediate window around each confirmed shot, respecting weaponSwap boundaries
    for (const idx of tickIndices) {
      const tTick = getTime(idx);
      isFiring[idx] = 1;
      for (let k = idx - 1; k >= 0; k--) {
        if (rawFrames[k].weaponSwap) break;
        if (tTick - getTime(k) > leadSec) break;
        isFiring[k] = 1;
      }
      for (let k = idx + 1; k < N; k++) {
        if (rawFrames[k].weaponSwap) break;
        if (getTime(k) - tTick > tailSec) break;
        isFiring[k] = 1;
      }
    }
    // Bridge continuous burst / semi-auto intervals when same weapon stays equipped
    for (let m = 0; m + 1 < tickIndices.length; m++) {
      const a = tickIndices[m];
      const b = tickIndices[m + 1];
      if (getTime(b) - getTime(a) <= bridgeSec && !hasSwapBetween(a, b)) {
        for (let k = a; k <= b; k++) isFiring[k] = 1;
      }
    }
  };

  if (hasHud && hasAudio) {
    firingMode = 'hud+audio';
    const rawTicks = [];
    for (let i = 0; i < N; i++) {
      if (rawFrames[i].ammoTick) rawTicks.push(i);
    }
    const confirmed = [];
    for (let r = 0; r < rawTicks.length; r++) {
      const idx = rawTicks[r];
      const tTick = getTime(idx);
      let localMaxGun = 0;
      for (let k = idx; k >= 0 && tTick - getTime(k) <= 0.18; k--) {
        const g = getGun(k);
        if (g > localMaxGun) localMaxGun = g;
      }
      for (let k = idx + 1; k < N && getTime(k) - tTick <= 0.18; k++) {
        const g = getGun(k);
        if (g > localMaxGun) localMaxGun = g;
      }
      const hasCloseNeighbor =
        (r > 0 && tTick - getTime(rawTicks[r - 1]) <= 0.25 && !hasSwapBetween(rawTicks[r - 1], idx)) ||
        (r + 1 < rawTicks.length && getTime(rawTicks[r + 1]) - tTick <= 0.25 && !hasSwapBetween(idx, rawTicks[r + 1]));
      if (localMaxGun >= 0.22 || (hasCloseNeighbor && localMaxGun >= 0.18)) {
        confirmed.push(idx);
      }
    }
    confirmedTickCount = confirmed.length;
    applyTicksToMask(confirmed, { leadSec: 0.06, tailSec: 0.14, bridgeSec: 0.45 });
  } else if (hasHud && !hasAudio) {
    firingMode = 'hud';
    const rawTicks = [];
    for (let i = 0; i < N; i++) {
      if (rawFrames[i].ammoTick) rawTicks.push(i);
    }
    // Reject isolated low-diff noise ticks when audio confirmation is absent:
    // keep ticks that belong to a burst/semi-auto pair (<= 0.50s apart) OR have strong ammoDiff (>= 0.26).
    const filteredTicks = [];
    for (let r = 0; r < rawTicks.length; r++) {
      const idx = rawTicks[r];
      const tTick = getTime(idx);
      const hasNeighbor =
        (r > 0 && tTick - getTime(rawTicks[r - 1]) <= 0.50 && !hasSwapBetween(rawTicks[r - 1], idx)) ||
        (r + 1 < rawTicks.length && getTime(rawTicks[r + 1]) - tTick <= 0.50 && !hasSwapBetween(idx, rawTicks[r + 1]));
      const diff = rawFrames[idx].ammoDiff;
      const strongSingle = diff === undefined || diff >= 0.26;
      if (hasNeighbor || strongSingle) {
        filteredTicks.push(idx);
      }
    }
    confirmedTickCount = filteredTicks.length;
    applyTicksToMask(filteredTicks, { leadSec: 0.06, tailSec: 0.14, bridgeSec: 0.40 });
  } else if (hasAudio) {
    firingMode = 'audio';
    // Hysteresis gate on gunshot probability (enter >= 0.28, sustain >= 0.20)
    let active = false;
    for (let i = 0; i < N; i++) {
      const g = getGun(i);
      if (!active && g >= 0.28) active = true;
      else if (active && g < 0.20) active = false;
      if (active) isFiring[i] = 1;
    }
    // Bridge short dips <= 0.30s between firing bursts
    let lastActive = -1;
    for (let i = 0; i < N; i++) {
      if (isFiring[i]) {
        if (lastActive >= 0 && i - lastActive > 1 && getTime(i) - getTime(lastActive) <= 0.30) {
          for (let k = lastActive + 1; k < i; k++) isFiring[k] = 1;
        }
        lastActive = i;
      }
    }
  } else {
    firingMode = 'none';
    isFiring.fill(1);
  }

  const t0 = getTime(0);
  const firingSpans = [];
  let spanStart = -1;
  for (let i = 0; i <= N; i++) {
    if (i < N && isFiring[i]) {
      if (spanStart < 0) spanStart = i;
    } else if (spanStart >= 0) {
      const end = i - 1;
      firingSpans.push({
        startFrame: spanStart,
        endFrame: end,
        tStart: Number(Math.max(0, getTime(spanStart) - t0).toFixed(4)),
        tEnd: Number(Math.max(0, getTime(end) - t0).toFixed(4)),
        sourceStart: Number(getTime(spanStart).toFixed(4)),
        sourceEnd: Number(getTime(end).toFixed(4)),
      });
      spanStart = -1;
    }
  }

  return { isFiring, firingMode, firingSpans, confirmedTickCount };
}

/**
 * Compute intersection-over-union (IoU) between two boxes.
 * Accepts either `[x, y, w, h]` tuples or `{ x, y, w, h }` objects.
 */
export function computeBoxIoU(boxA, boxB) {
  if (!boxA || !boxB) return 0;
  const ax = Array.isArray(boxA) ? boxA[0] : boxA.x;
  const ay = Array.isArray(boxA) ? boxA[1] : boxA.y;
  const aw = Array.isArray(boxA) ? boxA[2] : boxA.w;
  const ah = Array.isArray(boxA) ? boxA[3] : boxA.h;
  const bx = Array.isArray(boxB) ? boxB[0] : boxB.x;
  const by = Array.isArray(boxB) ? boxB[1] : boxB.y;
  const bw = Array.isArray(boxB) ? boxB[2] : boxB.w;
  const bh = Array.isArray(boxB) ? boxB[3] : boxB.h;
  if (!(aw > 0 && ah > 0 && bw > 0 && bh > 0)) return 0;
  const ix0 = Math.max(ax, bx);
  const iy0 = Math.max(ay, by);
  const ix1 = Math.min(ax + aw, bx + bw);
  const iy1 = Math.min(ay + ah, by + bh);
  const iw = Math.max(0, ix1 - ix0);
  const ih = Math.max(0, iy1 - iy0);
  const inter = iw * ih;
  if (inter <= 0) return 0;
  const union = aw * ah + bw * bh - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * Pure YOLOv8 ONNX output post-processor (`[1, 4 + numClasses, numBoxes]` transposed layout).
 * Maps ROI/resized boxes back to full-frame pixel coordinates and applies per-class greedy NMS.
 *
 * @param {Float32Array|Array<number>} outputData
 * @param {number} numBoxes
 * @param {object} [opts]
 * @returns {Array<{ x: number, y: number, w: number, h: number, score: number, label: string }>}
 */
export function postprocessYoloDetections(outputData, numBoxes, opts = {}) {
  if (!outputData || !(numBoxes > 0)) return [];
  const {
    labels = ['enemy', 'mate'],
    confThreshold = 0.20,
    iouThreshold = 0.45,
    offsetX = 0,
    offsetY = 0,
    scaleX = 1,
    scaleY = 1,
    frameWidth = Infinity,
    frameHeight = Infinity,
    maxDetections = 32,
  } = opts;

  const numClasses = labels.length;
  const candidates = [];
  for (let i = 0; i < numBoxes; i++) {
    let bestClass = -1;
    let bestScore = confThreshold;
    for (let c = 0; c < numClasses; c++) {
      const s = outputData[(4 + c) * numBoxes + i];
      if (s >= bestScore) {
        bestScore = s;
        bestClass = c;
      }
    }
    if (bestClass < 0) continue;

    const cx = outputData[i];
    const cy = outputData[numBoxes + i];
    const bw = outputData[2 * numBoxes + i];
    const bh = outputData[3 * numBoxes + i];
    if (!(bw > 1 && bh > 1)) continue;

    let x0 = (cx - bw * 0.5) * scaleX + offsetX;
    let y0 = (cy - bh * 0.5) * scaleY + offsetY;
    let x1 = (cx + bw * 0.5) * scaleX + offsetX;
    let y1 = (cy + bh * 0.5) * scaleY + offsetY;
    if (Number.isFinite(frameWidth)) {
      x0 = Math.max(0, Math.min(frameWidth, x0));
      x1 = Math.max(0, Math.min(frameWidth, x1));
    }
    if (Number.isFinite(frameHeight)) {
      y0 = Math.max(0, Math.min(frameHeight, y0));
      y1 = Math.max(0, Math.min(frameHeight, y1));
    }
    const w = x1 - x0;
    const h = y1 - y0;
    if (w <= 1 || h <= 1) continue;

    candidates.push({
      x: x0,
      y: y0,
      w,
      h,
      score: bestScore,
      label: labels[bestClass] ?? String(bestClass),
    });
  }

  if (!candidates.length) return [];
  candidates.sort((a, b) => b.score - a.score);

  const kept = [];
  for (let i = 0; i < candidates.length && kept.length < maxDetections; i++) {
    const c = candidates[i];
    let suppressed = false;
    for (let j = 0; j < kept.length; j++) {
      if (kept[j].label === c.label && computeBoxIoU(kept[j], c) >= iouThreshold) {
        suppressed = true;
        break;
      }
    }
    if (!suppressed) kept.push(c);
  }
  return kept;
}

const DETECTOR_ANCHOR_Y_RATIO = 0.38;
const HEALTHBAR_ANCHOR_Y_RATIO = 0.44;

function boxToAnchor(box, yRatio = DETECTOR_ANCHOR_Y_RATIO) {
  return [box[0] + box[2] * 0.5, box[1] + box[3] * yRatio];
}

/**
 * Filter raw detector boxes: keep `enemy` boxes (`score >= 0.20`) that do NOT heavily overlap
 * a `mate` box (`IoU >= 0.45 && mate.score >= enemy.score * 0.85`).
 */
function filterEnemyDetections(detections, width, height) {
  if (!Array.isArray(detections) || detections.length === 0) return [];
  const enemies = [];
  const mates = [];
  for (let i = 0; i < detections.length; i++) {
    const d = detections[i];
    if (!d || !(d.w > 2 && d.h > 2) || !Number.isFinite(d.score)) continue;
    if (d.w > width * 0.55 || d.h > height * 0.88) continue;
    if (d.label === 'enemy' && d.score >= 0.20) {
      enemies.push(d);
    } else if (d.label === 'mate' && d.score >= 0.15) {
      mates.push(d);
    }
  }
  if (!enemies.length) return [];
  if (!mates.length) return enemies;

  const filtered = [];
  for (let i = 0; i < enemies.length; i++) {
    const e = enemies[i];
    let isMateOverlap = false;
    for (let j = 0; j < mates.length; j++) {
      const m = mates[j];
      if (m.score >= e.score * 0.85 && computeBoxIoU(e, m) >= 0.45) {
        isMateOverlap = true;
        break;
      }
    }
    if (!isMateOverlap) filtered.push(e);
  }
  return filtered;
}

function hasSufficientBodyDetail(d) {
  return d.h >= SMALL_BODY_HEIGHT_PX || d.crossScaleConfirmed === true;
}

/** Check whether a hardened healthbar lies directly above the upper edge of an enemy box. */
function doesHealthbarConfirmBox(hbDet, box, scale) {
  if (!hbDet || !hbDet.bar || !box) return false;
  const [barX, barY, barW, barH] = hbDet.bar;
  const barCx = barX + barW * 0.5;
  const barBot = barY + barH;
  const boxCx = box.x + box.w * 0.5;
  const boxTop = box.y;
  const horizTol = Math.max(box.w * 0.75, barW * 0.75, 28 * scale);
  if (Math.abs(barCx - boxCx) > horizTol) return false;
  const maxAbove = Math.max(box.h * 0.55, 52 * scale);
  const maxBelow = Math.max(box.h * 0.30, 18 * scale);
  return barBot >= boxTop - maxAbove && barBot <= boxTop + maxBelow;
}

// A direct observation can locate one body on this image without establishing a track.
function isUnambiguousReticleObservation(body, detections, cx, cy) {
  const coversReticle = d => cx >= d.x && cx <= d.x + d.w && cy >= d.y && cy <= d.y + d.h;
  // A repeatable measurement at two scales can use the strong target-switch confidence.
  const minScore = body.crossScaleConfirmed ? 0.55 : 0.80;
  if (body.score < minScore || body.h <= body.w || !hasSufficientBodyDetail(body) || !coversReticle(body)) return false;
  return !detections.some(d => d !== body && d && d.score >= 0.20 &&
    (coversReticle(d) || (d.label === 'mate' && computeBoxIoU(body, d) >= 0.20)));
}

/**
 * Resolve per-frame targets using detector + hardened healthbar hybrid fusion,
 * optical-flow-guided inter-frame propagation across strided keyframes, and short occlusion bridging.
 */
function resolveHybridTargets({ rawFrames, width, height, cx, cy, safeFps, isFiring, gateByFiring }) {
  const N = rawFrames.length;
  const scale = height / 720;
  const maxPropSec = 0.25;
  const maxJumpPx = 80 * scale;

  const dets = new Array(N).fill(null);
  let rawDetectedFrames = 0;

  // Track state for forward flow-guided propagation & re-lock gating
  let nextTrackId = 0;
  let track = null; // { bbox: [x,y,w,h], anchor: [ax,ay], vxWorld, vyWorld, missedFrames, missedSec, lastKeyIdx, predAtFrame }
  const predSnapshots = new Array(N).fill(null);
  const keyLockIndices = [];

  const getDt = (i) => {
    if (i <= 0) return 1 / safeFps;
    const rawDt = rawFrames[i].t - rawFrames[i - 1].t;
    return Number.isFinite(rawDt) && rawDt > 1e-4 ? Math.min(0.25, rawDt) : (1 / safeFps);
  };

  for (let i = 0; i < N; i++) {
    const rf = rawFrames[i];
    const hasDetectorArray = Array.isArray(rf.detections);
    const enemies = hasDetectorArray ? filterEnemyDetections(rf.detections, width, height) : [];
    const hbDet = rf.det || null;

    if (enemies.length > 0 || hbDet) {
      rawDetectedFrames++;
    }

    if (rf.weaponSwap || (i > 0 && rf.t - rawFrames[i - 1].t > maxPropSec)) track = null;
    if (gateByFiring && !isFiring[i]) {
      track = null;
      continue;
    }

    const dt = getDt(i);
    const dgX = Number.isFinite(rf.dgX) ? rf.dgX : 0;
    const dgY = Number.isFinite(rf.dgY) ? rf.dgY : 0;

    // Predict current box from previous track using camera flow + damped target velocity
    let predBox = null;
    let predAnchor = null;
    if (track) {
      const damp = Math.pow(0.75, track.missedFrames);
      const vxStep = Math.max(-18 * scale, Math.min(18 * scale, track.vxWorld * damp));
      const vyStep = Math.max(-10 * scale, Math.min(10 * scale, track.vyWorld * damp));
      predBox = [
        track.bbox[0] + dgX + vxStep,
        track.bbox[1] + dgY + vyStep,
        track.bbox[2],
        track.bbox[3],
      ];
      predAnchor = boxToAnchor(predBox, DETECTOR_ANCHOR_Y_RATIO);
      predSnapshots[i] = { bbox: predBox, anchor: predAnchor };
    }

    // 1. Detector keyframe: fuse enemy boxes with healthbar confirmation + continuity/crosshair gating
    let chosen = null;
    if (hasDetectorArray && enemies.length > 0) {
      let bestCand = null;
      let bestScore = -Infinity;
      const prevDistCrosshair = track
        ? Math.hypot(track.anchor[0] - cx, track.anchor[1] - cy)
        : Infinity;

      for (let c = 0; c < enemies.length; c++) {
        const cand = enemies[c];
        const candBox = [cand.x, cand.y, cand.w, cand.h];
        const candAnchor = boxToAnchor(candBox, DETECTOR_ANCHOR_Y_RATIO);
        const distCrosshair = Math.hypot(candAnchor[0] - cx, candAnchor[1] - cy);
        const hbMatch = doesHealthbarConfirmBox(hbDet, cand, scale);

        let isContinuous = false;
        if (!track) {
          // Tiny unsupported boxes on the foreground weapon are common during ADS.
          if (!hbMatch && cand.h < 0.06 * height && cand.y - cy > 1.25 * cand.h
            && Math.abs(candAnchor[0] - cx) < width * 0.15) continue;
          // Cold acquisition: reject far-side distractors
          const maxColdDist = hbMatch
            ? width * 0.26
            : cand.score < 0.35
              ? width * 0.16
              : width * 0.22;
          if (distCrosshair > maxColdDist) continue;
        } else {
          const iou = computeBoxIoU(candBox, predBox);
          const distPred = Math.hypot(candAnchor[0] - predAnchor[0], candAnchor[1] - predAnchor[1]);
          const contDistLim = Math.max(12 * scale, Math.min(predBox[3], cand.h) * 0.55);
          isContinuous = iou >= 0.15 || distPred <= contDistLim;
          if (!isContinuous) {
            // Anti-teleport gate: reject >80px jump unless it's a clear high-conf target switch onto crosshair
            const allowSwitch = distPred <= maxJumpPx
              ? distCrosshair <= width * 0.20
              : (distCrosshair < width * 0.12 && (cand.score >= 0.55 || hbMatch) && (prevDistCrosshair > width * 0.18 || (track.missedFrames > 0 && distCrosshair < prevDistCrosshair)));
            if (!allowSwitch) continue;
          }
        }

        const normCrosshair = distCrosshair / Math.max(1, width * 0.22);
        let score = cand.score * 2.2 - normCrosshair * 1.6;
        if (hbMatch) score += 1.4;
        if (track) {
          const iou = computeBoxIoU(candBox, predBox);
          const distPred = Math.hypot(candAnchor[0] - predAnchor[0], candAnchor[1] - predAnchor[1]);
          const normPred = distPred / Math.max(60 * scale, Math.hypot(predBox[2], predBox[3]));
          score += iou * 2.0 - normPred * 1.1;
        }

        if (score > bestScore) {
          bestScore = score;
          bestCand = { cand, candBox, candAnchor, hbMatch, isContinuous };
        }
      }

      if (bestCand) {
        const { cand, candBox, candAnchor, hbMatch, isContinuous } = bestCand;
        const trackId = isContinuous ? track.id : ++nextTrackId;
        const source = hbMatch ? 'detector+hb' : 'detector';
        chosen = {
          trackId,
          bbox: candBox,
          anchor: candAnchor,
          bar: hbMatch && hbDet ? hbDet.bar : null,
          conf: cand.score,
          interpolated: false,
          source,
        };

        // Update world-space velocity estimate smoothly when continuous with prior track
        let vxWorld = 0;
        let vyWorld = 0;
        if (isContinuous) {
          const jumpDist = Math.hypot(candAnchor[0] - predAnchor[0], candAnchor[1] - predAnchor[1]);
          if (jumpDist <= maxJumpPx) {
            const rawVx = (candAnchor[0] - track.anchor[0]) - dgX;
            const rawVy = (candAnchor[1] - track.anchor[1]) - dgY;
            vxWorld = 0.55 * track.vxWorld + 0.45 * Math.max(-18 * scale, Math.min(18 * scale, rawVx));
            vyWorld = 0.55 * track.vyWorld + 0.45 * Math.max(-10 * scale, Math.min(10 * scale, rawVy));
          }
        }
        track = {
          id: trackId,
          bbox: candBox,
          anchor: candAnchor,
          vxWorld,
          vyWorld,
          missedFrames: 0,
          missedSec: 0,
          lastKeyIdx: i,
        };
        keyLockIndices.push(i);
      }
    }

    // 2. Non-keyframe or short occlusion: propagate active track via background flow + damped velocity
    if (!chosen && track) {
      const nextMissedSec = track.missedSec + dt;
      const inFrame =
        predBox[0] + predBox[2] > 0 &&
        predBox[0] < width &&
        predBox[1] + predBox[3] > 0 &&
        predBox[1] < height;
      const distCrosshair = Math.hypot(predAnchor[0] - cx, predAnchor[1] - cy);

      if (nextMissedSec <= maxPropSec + 1e-6 && inFrame && distCrosshair <= width * 0.32) {
        let propBox = predBox.slice();
        let propBar = null;
        // Gently nudge horizontal alignment if hardened healthbar confirms the propagated box
        const predObj = { x: propBox[0], y: propBox[1], w: propBox[2], h: propBox[3] };
        if (hbDet && doesHealthbarConfirmBox(hbDet, predObj, scale)) {
          const barCx = hbDet.bar[0] + hbDet.bar[2] * 0.5;
          const curCx = propBox[0] + propBox[2] * 0.5;
          propBox[0] += (barCx - curCx) * 0.30;
          propBar = hbDet.bar;
        }
        const propAnchor = boxToAnchor(propBox, DETECTOR_ANCHOR_Y_RATIO);
        chosen = {
          trackId: track.id,
          bbox: propBox,
          anchor: propAnchor,
          bar: propBar,
          conf: Number((0.65 * Math.pow(0.88, track.missedFrames)).toFixed(3)),
          interpolated: true,
          source: 'propagated',
        };
        track = {
          ...track,
          bbox: propBox,
          anchor: propAnchor,
          missedFrames: track.missedFrames + 1,
          missedSec: nextMissedSec,
        };
      } else {
        track = null;
      }
    }

    // 3. Long-range hardened healthbar fallback when detector & propagation have no target
    if (!chosen && hbDet) {
      const distCrosshair = Math.hypot(hbDet.anchor[0] - cx, hbDet.anchor[1] - cy);
      if (distCrosshair <= Math.min(width * 0.24, Math.max(hbDet.bbox[3] * 1.5, width * 0.06))) {
        chosen = {
          bbox: hbDet.bbox.slice(),
          anchor: hbDet.anchor.slice(),
          bar: hbDet.bar ? hbDet.bar.slice() : null,
          conf: hbDet.conf ?? 0.8,
          interpolated: false,
          source: 'healthbar',
        };
      }
    }

    dets[i] = chosen;
  }

  // Residual-closing refinement across propagated spans bracketed by two continuous detector keyframes:
  // keeps per-frame optical-flow motion intact while eliminating any snap at re-lock.
  for (let k = 0; k + 1 < keyLockIndices.length; k++) {
    const a = keyLockIndices[k];
    const b = keyLockIndices[k + 1];
    const gap = b - a - 1;
    if (dets[a].trackId !== dets[b].trackId) continue;
    // Remove translation before comparing body extents: a pose can get wider and shorter.
    // If under two thirds of either footprint agrees, the pair cannot validate the box size.
    const [, , widthA, heightA] = dets[a].bbox;
    const [, , widthB, heightB] = dets[b].bbox;
    const sharedArea = Math.min(widthA, widthB) * Math.min(heightA, heightB);
    const supported = rawFrames[b].t - rawFrames[a].t <= 0.155
      && sharedArea >= (2 / 3) * Math.max(widthA * heightA, widthB * heightB)
      && [dets[a], dets[b]].every(d => d.conf >= 0.35 || d.source === 'detector+hb');
    if (gap === 0 && supported) dets[a].supported = dets[b].supported = true;
    if (gap <= 0) continue;
    let canInterpolate = true;
    for (let g = 1; g <= gap; g++) {
      const index = a + g;
      // A sampled frame without a matching enemy is an observed break in the track.
      if (Array.isArray(rawFrames[index].detections) || dets[index]?.source !== 'propagated') {
        canInterpolate = false;
        break;
      }
    }
    if (!canInterpolate || !predSnapshots[b]) continue;
    const predEnd = predSnapshots[b].bbox;
    const actualEnd = dets[b].bbox;
    const endErrDist = Math.hypot(
      (actualEnd[0] + actualEnd[2] * 0.5) - (predEnd[0] + predEnd[2] * 0.5),
      (actualEnd[1] + actualEnd[3] * 0.5) - (predEnd[1] + predEnd[3] * 0.5),
    );
    if (endErrDist > maxJumpPx) continue;
    // Only score interpolation supported by nearby observations at both ends.
    const confirmedGap = supported && endErrDist <= Math.max(12 * scale, Math.min(actualEnd[3], predEnd[3]) * 0.55);
    if (confirmedGap) dets[a].supported = dets[b].supported = true;
    for (let g = 1; g <= gap; g++) {
      const frac = g / (gap + 1);
      const d = dets[a + g];
      d.supported = confirmedGap;
      const nextBox = [
        d.bbox[0] + (actualEnd[0] - predEnd[0]) * frac,
        d.bbox[1] + (actualEnd[1] - predEnd[1]) * frac,
        d.bbox[2] + (actualEnd[2] - predEnd[2]) * frac,
        d.bbox[3] + (actualEnd[3] - predEnd[3]) * frac,
      ];
      d.bbox = nextBox;
      d.anchor = boxToAnchor(nextBox, DETECTOR_ANCHOR_Y_RATIO);
    }
  }

  return { dets, rawDetectedFrames };
}

/** Whether the target position can be shown, independently of eligibility for aim scoring. */
export function hasAimVisualEvidence(frame) {
  return Boolean(frame?.target && (frame.target.supported ?? frame.inGate));
}

export function isAimDiagnosis(state) {
  return state === AIM_STATES.OVERSHOOT || state === AIM_STATES.LAG
    || state === AIM_STATES.AIM_HIGH || state === AIM_STATES.AIM_LOW;
}

function hasCompetingAimTarget(rawFrame, targetBox, width, height, cx, cy) {
  if (!rawFrame.detections || rawFrame.detections.length < 2) return false;
  const [x, y, w, h] = targetBox;
  const distanceTo = (left, top, bw, bh) => Math.hypot(
    Math.max(0, left - cx, cx - left - bw), Math.max(0, top - cy, cy - top - bh));
  const distance = distanceTo(x, y, w, h);
  if (!distance) return false;
  return filterEnemyDetections(rawFrame.detections, width, height).some(other => {
    if (other.score < 0.35 || computeBoxIoU(targetBox, other) > 0.1) return false;
    const rivalDistance = distanceTo(other.x, other.y, other.w, other.h);
    return rivalDistance < 1.5 * other.w && rivalDistance + Math.min(w, other.w) / 2 < distance;
  });
}

// Positional offsets become overshoot only after crossing the same target with
// measurable camera motion in the crossing direction and staying beyond its box.
function classifyHorizontalMotion(frames, rawFrames, width, height, cx, cy) {
  let lastOutside = null;
  let crossing = null;
  let directionSince = null;
  let previousDirection = 0;
  let nearFrames = 0;
  let lastEngaged = -Infinity;
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const prev = frames[i - 1];
    const competing = f.inGate && hasCompetingAimTarget(rawFrames[i], f.targetBox, width, height, cx, cy);
    if (!f.inGate || !prev?.inGate || f.target.trackId !== prev.target.trackId || competing) {
      lastOutside = crossing = directionSince = null;
      previousDirection = 0;
      nearFrames = 0;
      lastEngaged = -Infinity;
    }
    if (!f.inGate || competing) continue;
    const ex = f.errNorm[0];
    const side = Math.sign(ex);
    const direction = f.flowInliers >= 4 && Math.abs(f.velTarget[0]) > width * 0.03
      ? Math.sign(f.velTarget[0]) : 0;
    if (direction !== previousDirection || directionSince === null) directionSince = f.t;
    previousDirection = direction;

    // An offset alone cannot identify the intended opponent. Require recent contact
    // with this body or camera motion following closely alongside it before attributing an error.
    const [, top, , boxHeight] = f.targetBox;
    const following = direction && Math.sign(f.velAim[0]) === direction && Math.abs(f.velAim[0]) > width * 0.03;
    const near = cy >= top && cy <= top + boxHeight && (Math.abs(ex) <= 1 || (following && Math.abs(ex) <= 2));
    nearFrames = near ? nearFrames + 1 : 0;
    if (nearFrames >= 2) lastEngaged = f.t;
    if (f.t - lastEngaged > 0.25) {
      crossing = null;
      // Preserve an approach into a crossing, without converting this frame into a diagnosis.
      lastOutside = f.state === AIM_STATES.LEFT || f.state === AIM_STATES.RIGHT ? f : lastOutside;
      continue;
    }

    if (f.state !== AIM_STATES.LEFT && f.state !== AIM_STATES.RIGHT) {
      crossing = null;
      if (f.state !== AIM_STATES.ON_TARGET) lastOutside = null;
      continue;
    }
    if (lastOutside && Math.sign(lastOutside.errNorm[0]) !== side) {
      const cameraTravel = side * (f.unwrapped.xAim - lastOutside.unwrapped.xAim);
      crossing = f.t - lastOutside.t <= 0.35 && cameraTravel >= Math.max(2, f.targetBox[2] * 0.35)
        && f.flowInliers >= 4 ? { start: i } : null;
    }
    if (crossing && f.t - frames[crossing.start].t >= 0.045) {
      // Credit the onset only after the displacement persisted.
      if (frames[crossing.start].state !== AIM_STATES.OVERSHOOT) {
        for (let j = crossing.start; j < i; j++) frames[j].state = AIM_STATES.OVERSHOOT;
      }
      f.state = AIM_STATES.OVERSHOOT;
    } else if (!crossing && direction === -side && f.t - directionSince >= 0.09) {
      f.state = AIM_STATES.LAG;
    }
    lastOutside = f;
  }
}

/**
 * Refine bidirectional raw detections, compute drift-free unwrapped curves,
 * normalized & velocity-aligned aim errors, and miss-segment diagnostics.
 *
 * @param {object} params
 * @param {Array<{ t: number, det?: object|null, detections?: Array<{ x: number, y: number, w: number, h: number, score: number, label: 'enemy'|'mate' }>|null, dgX: number, dgY: number, flowInliers: number, gunScore: number, hasAudioScore?: boolean, hudValid?: boolean, ammoTick?: boolean, weaponSwap?: boolean }>} params.rawFrames
 * @param {number} params.width
 * @param {number} params.height
 * @param {number} params.fps
 * @param {number} [params.clipStart=0]
 * @param {number} [params.clipEnd]
 * @param {string} [params.sourceName='']
 * @param {boolean} [params.firingOnly=true]
 * @param {{frame: number, point: number[]}|null} [params.manualTarget]
 */
export function buildAimReviewAnalysis({
  rawFrames,
  width,
  height,
  fps,
  contentBounds = null,
  clipStart = 0,
  clipEnd = null,
  sourceName = '',
  firingOnly = true,
  manualTarget = null,
}) {
  const N = rawFrames.length;
  const safeFps = fps > 0 ? fps : 60;
  const cx = ((contentBounds?.left ?? 0) + (contentBounds?.right ?? width)) / 2;
  const cy = ((contentBounds?.top ?? 0) + (contentBounds?.bottom ?? height)) / 2;

  const { isFiring, firingMode, firingSpans, confirmedTickCount } = resolveFiringSchedule(rawFrames, safeFps);
  const gateByFiring = Boolean(firingOnly) && firingMode !== 'none';
  // Extra observations are for locating a body in a single image. Feeding them to the
  // tracker would let an empty midpoint break an established track or a lone box extend it.
  const trackFrames = rawFrames.map(frame => frame.detectorMidpoint ? { ...frame, detections: null } : frame);
  const detectorUsed = trackFrames.some((rf) => Array.isArray(rf.detections));

  let firingFrames = 0;
  for (let i = 0; i < N; i++) {
    if (isFiring[i]) firingFrames++;
  }

  let dets = new Array(N).fill(null);
  let rawDetectedFrames = 0;
  let detectedFrameCount = 0;
  let firstV = -1;
  let lastV = -1;

  if (manualTarget || detectorUsed) {
    const hybrid = manualTarget
      ? buildManualAimTrack(trackFrames, manualTarget, i => filterEnemyDetections(trackFrames[i].detections, width, height))
      : resolveHybridTargets({ rawFrames: trackFrames, width, height, cx, cy, safeFps, isFiring, gateByFiring });
    dets = hybrid.dets;
    rawDetectedFrames = hybrid.rawDetectedFrames;
    for (let i = 0; i < N; i++) {
      if (manualTarget && gateByFiring && !isFiring[i]) dets[i] = null;
      if (dets[i]) {
        if (firstV < 0) firstV = i;
        lastV = i;
        detectedFrameCount++;
      }
    }
  } else {
    // Graceful healthbar-only fallback when detector boxes are omitted
    const validIndices = [];
    for (let i = 0; i < N; i++) {
      if (rawFrames[i].det) {
        rawDetectedFrames++;
        if (!gateByFiring || isFiring[i]) validIndices.push(i);
      }
    }
    detectedFrameCount = validIndices.length;

    if (validIndices.length > 0) {
      firstV = validIndices[0];
      lastV = validIndices[validIndices.length - 1];
      // Bridge short gaps (<= 250ms) via linear interpolation,
      // staying strictly inside active firing spans when firingOnly is enabled.
      const maxGap = Math.max(8, Math.round(safeFps * 0.25));
      for (let idx = 0; idx < validIndices.length; idx++) {
        const i = validIndices[idx];
        dets[i] = { ...rawFrames[i].det, interpolated: false, source: 'healthbar' };
        if (idx + 1 < validIndices.length) {
          const nextI = validIndices[idx + 1];
          const gap = nextI - i - 1;
          if (gap > 0 && gap <= maxGap) {
            let gapAllowed = true;
            if (gateByFiring) {
              for (let g = 1; g <= gap; g++) {
                if (!isFiring[i + g]) {
                  gapAllowed = false;
                  break;
                }
              }
            }
            if (gapAllowed) {
              const dp = rawFrames[i].det;
              const dn = rawFrames[nextI].det;
              for (let g = 1; g <= gap; g++) {
                const a = g / (gap + 1);
                dets[i + g] = {
                  bbox: [0, 1, 2, 3].map((k) => dp.bbox[k] * (1 - a) + dn.bbox[k] * a),
                  anchor: [0, 1].map((k) => dp.anchor[k] * (1 - a) + dn.anchor[k] * a),
                  bar: dp.bar && dn.bar ? [0, 1, 2, 3].map((k) => dp.bar[k] * (1 - a) + dn.bar[k] * a) : null,
                  conf: 0.5,
                  interpolated: true,
                  source: 'healthbar',
                };
              }
            }
          }
        }
      }
    }
  }

  // Smooth contiguous runs of detections (preserving detector vs healthbar anchor ratio)
  if (firstV >= 0) {
    let runStart = -1;
    const flushRun = (start, end) => {
      const len = end - start + 1;
      if (len < 7) return;
      const ax = new Float64Array(len);
      const ay = new Float64Array(len);
      const bw = new Float64Array(len);
      const bh = new Float64Array(len);
      for (let k = 0; k < len; k++) {
        const d = dets[start + k];
        ax[k] = d.anchor[0];
        ay[k] = d.anchor[1];
        bw[k] = d.bbox[2];
        bh[k] = d.bbox[3];
      }
      const axS = smoothSeries(ax, 2);
      const ayS = smoothSeries(ay, 2);
      const bwS = smoothSeries(bw, 3);
      const bhS = smoothSeries(bh, 3);
      for (let k = 0; k < len; k++) {
        const d = dets[start + k];
        const yRatio = (d.source === 'detector' || d.source === 'detector+hb' || d.source === 'propagated')
          ? DETECTOR_ANCHOR_Y_RATIO
          : HEALTHBAR_ANCHOR_Y_RATIO;
        d.anchor = [axS[k], ayS[k]];
        d.bbox = [axS[k] - bwS[k] * 0.5, ayS[k] - bhS[k] * yRatio, bwS[k], bhS[k]];
      }
    };
    for (let i = 0; i <= N; i++) {
      if (runStart >= 0 && (!dets[i] || dets[i].trackId !== dets[runStart].trackId
        || Boolean(dets[i].supported) !== Boolean(dets[runStart].supported))) {
        flushRun(runStart, i - 1);
        runStart = -1;
      }
      if (dets[i] && runStart < 0) runStart = i;
    }
  }

  // Unwrapped drift-free trajectories: xAim - xTarget === cx - px
  const xAim = new Float64Array(N);
  const yAim = new Float64Array(N);
  const xTgt = new Float64Array(N);
  const yTgt = new Float64Array(N);
  const dxAim = new Float64Array(N);
  const dyAim = new Float64Array(N);
  const dxTgt = new Float64Array(N);
  const dyTgt = new Float64Array(N);

  for (let i = 0; i < N; i++) {
    dxAim[i] = i === 0 ? 0 : -(rawFrames[i].dgX || 0);
    dyAim[i] = i === 0 ? 0 : -(rawFrames[i].dgY || 0);
    xAim[i] = i === 0 ? 0 : xAim[i - 1] + dxAim[i];
    yAim[i] = i === 0 ? 0 : yAim[i - 1] + dyAim[i];

    if (dets[i]) {
      const [px, py] = dets[i].anchor;
      xTgt[i] = xAim[i] - (cx - px);
      yTgt[i] = yAim[i] - (cy - py);
      if (i > 0 && dets[i - 1] && dets[i - 1].trackId === dets[i].trackId) {
        dxTgt[i] = xTgt[i] - xTgt[i - 1];
        dyTgt[i] = yTgt[i] - yTgt[i - 1];
      }
    }
  }

  // Compute smoothed velocities (px/s)
  const vxTgt = new Float64Array(N);
  const vyTgt = new Float64Array(N);
  const vxAim = new Float64Array(N);
  const vyAim = new Float64Array(N);
  for (let i = 1; i < N; i++) {
    const dt = Math.max(1 / 240, (rawFrames[i].t - rawFrames[i - 1].t) || (1 / safeFps));
    vxTgt[i] = dxTgt[i] / dt;
    vyTgt[i] = dyTgt[i] / dt;
    vxAim[i] = dxAim[i] / dt;
    vyAim[i] = dyAim[i] / dt;
  }
  const vxTgtS = smoothSeries(vxTgt, Math.min(4, Math.max(2, Math.floor(N / 12))));
  const vyTgtS = smoothSeries(vyTgt, Math.min(4, Math.max(2, Math.floor(N / 12))));
  const vxAimS = smoothSeries(vxAim, Math.min(4, Math.max(2, Math.floor(N / 12))));
  const vyAimS = smoothSeries(vyAim, Math.min(4, Math.max(2, Math.floor(N / 12))));

  const t0 = N > 0 ? rawFrames[0].t : clipStart;
  const frames = [];
  let lastSx = 1;
  let lastDir2D = [1, 0];
  let detectorFrames = 0;

  for (let i = 0; i < N; i++) {
    const rf = rawFrames[i];
    const relT = Math.max(0, rf.t - t0);
    const gunScore = Number.isFinite(rf.gunScore) ? Math.max(0, Math.min(1, rf.gunScore)) : 0;
    const firing = Boolean(isFiring[i]);
    const det = dets[i];
    if (!det) {
      frames.push({
        frame: i,
        t: Number(relT.toFixed(4)),
        sourceTime: Number(rf.t.toFixed(4)),
        gunScore: Number(gunScore.toFixed(3)),
        firing,
        inGate: false,
        target: null,
        targetSource: 'none',
        targetBox: null,
        cameraDelta: [Number(dxAim[i].toFixed(2)), Number(dyAim[i].toFixed(2))],
        flowInliers: rf.flowInliers || 0,
        errPx: [0, 0],
        errNorm: [0, 0],
        errAlignedH: [0, 0],
        errAligned2D: [0, 0],
        unwrapped: {
          xAim: Number(xAim[i].toFixed(2)),
          xTarget: null,
          yAim: Number((-yAim[i]).toFixed(2)),
          yTarget: null,
        },
        velTarget: [0, 0],
        velAim: [Number(vxAimS[i].toFixed(1)), Number((-vyAimS[i]).toFixed(1))],
        motionSignX: lastSx,
        motionDir2D: lastDir2D,
        state: gateByFiring && !firing ? AIM_STATES.NOT_FIRING : AIM_STATES.NO_TARGET,
      });
      continue;
    }

    const targetSource = det.source || 'healthbar';
    if (targetSource === 'detector' || targetSource === 'detector+hb' || targetSource === 'propagated') {
      detectorFrames++;
    }

    const [px, py] = det.anchor;
    const bw = det.bbox[2];
    const bh = det.bbox[3];
    const roundedBbox = det.bbox.map((v) => Number(v.toFixed(1)));
    const errPxX = cx - px;
    const errPxYUp = py - cy;
    const eX = errPxX / Math.max(bw * 0.5, 1);
    const eY = errPxYUp / Math.max(bh * 0.5, 1);

    const distScreen = Math.hypot(errPxX, errPxYUp);
    const nearTarget = distScreen < width * 0.26 && Math.abs(eX) < 9.5 && Math.abs(eY) < 6.5;

    const inGate = nearTarget && Boolean(det.supported);
    const vtx = vxTgtS[i];
    const vtyUp = -vyTgtS[i];
    const vax = vxAimS[i];
    const vayUp = -vyAimS[i];

    if (Math.abs(vtx) > 35) lastSx = vtx > 0 ? 1 : -1;
    const eParH = lastSx * eX;
    const ePerpH = eY;

    const spd2d = Math.hypot(vtx, vtyUp);
    if (spd2d > 45) {
      lastDir2D = [vtx / spd2d, vtyUp / spd2d];
    }
    const [ux, uy] = lastDir2D;
    const eAlong2D = eX * ux + eY * uy;
    const eCross2D = -eX * uy + eY * ux;

    // A visible lower torso or leg can be inside the box but below the chest anchor.
    const above = cy < det.bbox[1];
    const below = cy > det.bbox[1] + bh;
    let state;
    if (!nearTarget) {
      state = AIM_STATES.OFF_GATE;
    } else if (!inGate) {
      state = AIM_STATES.UNCERTAIN;
    } else if (Math.abs(eX) <= 1 && !above && !below) {
      state = AIM_STATES.ON_TARGET;
    } else if ((above || below) && Math.abs(eY) > Math.abs(eX)) {
      state = above ? AIM_STATES.AIM_HIGH : AIM_STATES.AIM_LOW;
    } else {
      state = eX < 0 ? AIM_STATES.LEFT : AIM_STATES.RIGHT;
    }

    frames.push({
      frame: i,
      t: Number(relT.toFixed(4)),
      sourceTime: Number(rf.t.toFixed(4)),
      gunScore: Number(gunScore.toFixed(3)),
      firing,
      inGate,
      target: {
        trackId: det.trackId ?? null,
        supported: Boolean(det.supported),
        bbox: roundedBbox,
        anchor: [Number(px.toFixed(1)), Number(py.toFixed(1))],
        bar: det.bar ? det.bar.map((v) => Number(v.toFixed(1))) : null,
        interpolated: Boolean(det.interpolated),
        source: targetSource,
      },
      targetSource,
      targetBox: roundedBbox,
      cameraDelta: [Number(dxAim[i].toFixed(2)), Number(dyAim[i].toFixed(2))],
      flowInliers: rf.flowInliers || 0,
      errPx: [Number(errPxX.toFixed(1)), Number(errPxYUp.toFixed(1))],
      errNorm: [Number(eX.toFixed(3)), Number(eY.toFixed(3))],
      errAlignedH: [Number(eParH.toFixed(3)), Number(ePerpH.toFixed(3))],
      errAligned2D: [Number(eAlong2D.toFixed(3)), Number(eCross2D.toFixed(3))],
      unwrapped: {
        xAim: Number(xAim[i].toFixed(2)),
        xTarget: Number(xTgt[i].toFixed(2)),
        yAim: Number((-yAim[i]).toFixed(2)),
        yTarget: Number((-yTgt[i]).toFixed(2)),
      },
      velTarget: [Number(vtx.toFixed(1)), Number(vtyUp.toFixed(1))],
      velAim: [Number(vax.toFixed(1)), Number(vayUp.toFixed(1))],
      motionSignX: lastSx,
      motionDir2D: [Number(ux.toFixed(3)), Number(uy.toFixed(3))],
      state,
    });
  }

  // An unsupported prediction from an old track must not displace a direct body on this image.
  // Keep the observation outside the track so it cannot change trajectories, velocity or scoring.
  if (!manualTarget) {
    // The ammo display can change just before the HUD reports a weapon switch. A lone
    // tick at that boundary is insufficient to identify a person under the reticle as the opponent.
    const swapOnlySpans = firingMode.startsWith('hud') ? firingSpans.filter(({startFrame, endFrame}) => {
      if (!rawFrames[endFrame].ammoTick || !rawFrames[endFrame + 1]?.weaponSwap) return false;
      for (let i = startFrame; i < endFrame; i++) {
        if (rawFrames[i].ammoTick) return false;
      }
      return true;
    }) : [];
    for (let i = 0; i < N; i++) {
      const frame = frames[i];
      const detections = rawFrames[i].detections;
      if (hasAimVisualEvidence(frame) || !detections?.length || (gateByFiring && !frame.firing)) continue;
      if (swapOnlySpans.some(span => i >= span.startFrame && i <= span.endFrame)) continue;
      const body = filterEnemyDetections(detections, width, height)
        .find(d => isUnambiguousReticleObservation(d, detections, cx, cy));
      if (body) {
        const bbox = [body.x, body.y, body.w, body.h];
        frame.singleFrameBody = { bbox, anchor: boxToAnchor(bbox) };
      }
    }
  }

  classifyHorizontalMotion(frames, trackFrames, width, height, cx, cy);

  // Aggregate contiguous miss segments (min ~60ms)
  const minSegFrames = Math.max(2, Math.round(safeFps * 0.06));
  const missSegments = [];
  let cur = null;
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const isMiss = isAimDiagnosis(f.state);
    if (isMiss) {
      const rErr = Math.hypot(f.errNorm[0], f.errNorm[1]);
      if (!cur || cur.type !== f.state || frames[i - 1].target.trackId !== f.target.trackId) {
        if (cur && (cur.endFrame - cur.startFrame + 1) >= minSegFrames) missSegments.push(cur);
        cur = {
          startFrame: f.frame,
          endFrame: f.frame,
          tStart: f.t,
          tEnd: f.t,
          sourceStart: f.sourceTime,
          sourceEnd: f.sourceTime,
          type: f.state,
          peakError: Number(rErr.toFixed(2)),
          peakFrame: f.frame,
          avgGunScore: f.gunScore,
          count: 1,
        };
      } else {
        cur.endFrame = f.frame;
        cur.tEnd = f.t;
        cur.sourceEnd = f.sourceTime;
        if (rErr > cur.peakError) {
          cur.peakError = Number(rErr.toFixed(2));
          cur.peakFrame = f.frame;
        }
        cur.avgGunScore = Number(((cur.avgGunScore * cur.count + f.gunScore) / (cur.count + 1)).toFixed(3));
        cur.count++;
      }
    } else {
      if (cur && (cur.endFrame - cur.startFrame + 1) >= minSegFrames) missSegments.push(cur);
      cur = null;
    }
  }
  if (cur && (cur.endFrame - cur.startFrame + 1) >= minSegFrames) missSegments.push(cur);

  const gated = frames.filter((f) => f.inGate);
  const onCount = gated.filter((f) => f.state === AIM_STATES.ON_TARGET).length;
  const stateCounts = {};
  for (const f of gated) stateCounts[f.state] = (stateCounts[f.state] || 0) + 1;

  const duration = N > 1
    ? Math.max(0.01, frames[N - 1].t + 1 / safeFps)
    : Math.max(0, (clipEnd ?? clipStart) - clipStart);

  const firstFiringFrame = firingSpans.length ? firingSpans[0].startFrame : -1;
  const firstActiveFrame = firstV >= 0 ? firstV : (firstFiringFrame >= 0 ? firstFiringFrame : 0);

  return {
    detectorUsed,
    meta: {
      sourceName,
      clipStart: Number(clipStart.toFixed(3)),
      clipEnd: Number((clipEnd ?? (clipStart + duration)).toFixed(3)),
      width,
      height,
      fps: Number(safeFps.toFixed(2)),
      numFrames: N,
      duration: Number(duration.toFixed(3)),
      crosshair: [cx, cy],
      firstDetectedFrame: firstV,
      lastDetectedFrame: lastV,
      firstActiveFrame,
      firingOnly: Boolean(firingOnly),
      firingMode,
      firingSpans,
      detectorUsed,
      manualTarget,
    },
    summary: {
      detectedFrames: detectedFrameCount,
      detectorFrames,
      rawDetectedFrames,
      firingFrames,
      firingTickCount: confirmedTickCount,
      gatedFrames: gated.length,
      onTargetRatio: gated.length ? Number((onCount / gated.length).toFixed(3)) : 0,
      avgNormError: gated.length
        ? Number((gated.reduce((acc, f) => acc + Math.hypot(f.errNorm[0], f.errNorm[1]), 0) / gated.length).toFixed(2))
        : 0,
      stateCounts,
    },
    missSegments,
    frames,
  };
}
