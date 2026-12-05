/**
 * V1 Aim Review Engine (pure JS, zero ML weights, zero DOM dependency).
 *
 * Implements:
 * 1. Resolution-independent Apex enemy health-bar localization (crimson HP + 5 shield colors + dark empty bar).
 * 2. Background sparse optical flow (coarse-to-fine block matching + subpixel refinement + trimmed median)
 *    to decouple camera pan/tilt from independent target movement.
 * 3. Drift-free unwrapped trajectories, hitbox-normalized & velocity-aligned aim error modeling,
 *    contiguous miss-segment classification, and short backward pre-hit tracking.
 */

export const AIM_STATES = Object.freeze({
  ON_TARGET: 'on_target',
  LAG: 'lag',
  OVERSHOOT: 'overshoot',
  AIM_HIGH: 'aim_high',
  AIM_LOW: 'aim_low',
  OFF_GATE: 'off_gate',
  NO_TARGET: 'no_target',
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
  return r > 150 && g < 88 && b < 98 && (r - g) > 90;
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
  // Search central gameplay band (exclude minimap, killfeed, squad & weapon HUD)
  const x0 = Math.floor(width * 0.20);
  const x1 = Math.ceil(width * 0.80);
  const y0 = Math.floor(height * 0.03);
  const y1 = Math.ceil(height * 0.92);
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

  const minSeedW = Math.max(5, Math.round(6 * scale));
  const maxSeedW = Math.round(125 * scale);
  const minSeedH = Math.max(2, Math.round(2 * scale));
  const maxSeedH = Math.max(8, Math.round(10 * scale));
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
    if (aspect < 1.55 || fill < 0.48) continue;

    const gx = x0 + c.x;
    const gy = y0 + c.y;
    const rowY0 = Math.max(0, gy - 1);
    const rowY1 = Math.min(height, gy + c.h + 1);
    const rowSpan = Math.max(1, rowY1 - rowY0);
    const stripX0 = Math.max(0, gx - expandLeft);
    const stripX1 = Math.min(width, gx + c.w + expandRight);
    const stripW = stripX1 - stripX0;
    if (stripW < minSeedW) continue;

    const topBorderY = Math.max(0, gy - Math.max(2, Math.round(2 * scale)));
    const botBorderY = Math.min(height - 1, gy + c.h + Math.max(1, Math.round(1 * scale)));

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
      const pTop = (topBorderY * width + px) * 4;
      const pBot = (botBorderY * width + px) * 4;
      const topLuma = (rgba[pTop] * 77 + rgba[pTop + 1] * 150 + rgba[pTop + 2] * 29) >> 8;
      const botLuma = (rgba[pBot] * 77 + rgba[pBot + 1] * 150 + rgba[pBot + 2] * 29) >> 8;
      const hasBorder = topLuma < 120 || botLuma < 120;

      if (redCnt / rowSpan > 0.28 || darkCnt / rowSpan > 0.38 || (shieldCnt / rowSpan > 0.36 && hasBorder)) {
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
    let score;
    if (prevCenter) {
      const distPrev = Math.hypot(barCx - prevCenter[0], barCy - prevCenter[1]);
      if (distPrev > maxJumpPx) continue;
      score = -distPrev - 0.05 * distCenter + 0.3 * Math.min(fullW, Math.round(72 * scale));
    } else {
      score = -distCenter + 2.0 * Math.min(c.area, Math.round(250 * scale * scale));
    }

    cands.push({ score, fullX, gy, fullW, bh: c.h, barCx, barCy });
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
    conf: 1.0,
  };
}

/**
 * Estimate global background pixel translation (dgX, dgY) in original frame pixel coordinates
 * using coarse-to-fine block matching on downsampled grayscale buffers (typically 320x180).
 * Masks out HUD borders, bottom-center weapon model, and the tracked enemy bbox.
 */
export function estimateBackgroundFlowGray(prevDown, currDown, targetBboxOrig = null) {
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
  if (targetBboxOrig) {
    const [bx, by, bw, bh] = targetBboxOrig;
    tbX0 = Math.floor((bx - bw) / factor);
    tbY0 = Math.floor((by - bh * 0.9) / factor);
    tbX1 = Math.ceil((bx + bw * 2) / factor);
    tbY1 = Math.ceil((by + bh * 1.6) / factor);
  }

  // Stratified grid feature selection: pick highest-contrast point inside each cell
  const patchR = 4; // 9x9 patch in 320x180 (~36x36 in 1280x720)
  const searchR = 14; // +/- 14px in 320x180 => +/- 56px per 60fps frame!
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
  return { right, top, bottom, height: contentHeight };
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
    return { ammoMask: new Uint8Array(0), ammoPixels: 0, weapMask: new Uint8Array(0), weapPixels: 0, valid: false };
  }

  const ammoMask = new Uint8Array(aw * ah);
  let ammoPixels = 0;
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
  return { ammoMask, ammoW: aw, ammoH: ah, ammoPixels, weapMask, weapPixels, valid };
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
 * while separating real shots from weapon swaps, holsters, and compression jitter.
 */
export function createHudFiringTracker() {
  let baselineAmmo = null;
  let baselineWeap = null;
  let prevValid = false;
  let swapCooldownUntil = -Infinity;

  return {
    update(rgba, width, height, timestamp, contentBounds = null) {
      const snap = extractHudWeaponSnapshot(rgba, width, height, contentBounds);
      if (!snap.valid) {
        const weaponSwap = prevValid;
        prevValid = false;
        baselineAmmo = null;
        baselineWeap = null;
        if (weaponSwap) swapCooldownUntil = timestamp + 0.12;
        return { hudValid: false, ammoTick: false, weaponSwap, ammoDiff: 0, weapDiff: 0 };
      }

      if (!prevValid || !baselineAmmo || !baselineWeap || baselineAmmo.length !== snap.ammoMask.length || baselineWeap.length !== snap.weapMask.length) {
        prevValid = true;
        baselineAmmo = snap.ammoMask;
        baselineWeap = snap.weapMask;
        swapCooldownUntil = Math.max(swapCooldownUntil, timestamp + 0.08);
        return { hudValid: true, ammoTick: false, weaponSwap: false, ammoDiff: 0, weapDiff: 0 };
      }

      const fullAmmoDiff = maskDiffRatio(baselineAmmo, snap.ammoMask);
      const onesAmmoDiff = rightHalfDiffRatio(baselineAmmo, snap.ammoMask, snap.ammoW, snap.ammoH);
      const ammoDiff = Math.max(fullAmmoDiff, onesAmmoDiff * 0.85);
      const weapDiff = maskDiffRatio(baselineWeap, snap.weapMask);

      if (weapDiff > 0.14) {
        baselineAmmo = snap.ammoMask;
        baselineWeap = snap.weapMask;
        swapCooldownUntil = timestamp + 0.12;
        return { hudValid: true, ammoTick: false, weaponSwap: true, ammoDiff, weapDiff };
      }

      if (timestamp < swapCooldownUntil) {
        baselineAmmo = snap.ammoMask;
        baselineWeap = snap.weapMask;
        return { hudValid: true, ammoTick: false, weaponSwap: false, ammoDiff, weapDiff };
      }

      const ammoTick = ammoDiff >= 0.16 && weapDiff <= 0.10;
      if (ammoTick) {
        baselineAmmo = snap.ammoMask;
        baselineWeap = snap.weapMask;
      } else if (weapDiff < 0.04) {
        baselineWeap = snap.weapMask;
      }

      return { hudValid: true, ammoTick, weaponSwap: false, ammoDiff, weapDiff };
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
    const ticks = [];
    for (let i = 0; i < N; i++) {
      if (rawFrames[i].ammoTick) ticks.push(i);
    }
    confirmedTickCount = ticks.length;
    applyTicksToMask(ticks, { leadSec: 0.06, tailSec: 0.14, bridgeSec: 0.40 });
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
 * Refine bidirectional raw detections, compute drift-free unwrapped curves,
 * normalized & velocity-aligned aim errors, and miss-segment diagnostics.
 *
 * @param {object} params
 * @param {Array<{ t: number, det: object|null, dgX: number, dgY: number, flowInliers: number, gunScore: number, hasAudioScore?: boolean, hudValid?: boolean, ammoTick?: boolean, weaponSwap?: boolean }>} params.rawFrames
 * @param {number} params.width
 * @param {number} params.height
 * @param {number} params.fps
 * @param {number} [params.clipStart=0]
 * @param {number} [params.clipEnd]
 * @param {string} [params.sourceName='']
 * @param {boolean} [params.firingOnly=true]
 */
export function buildAimReviewAnalysis({
  rawFrames,
  width,
  height,
  fps,
  clipStart = 0,
  clipEnd = null,
  sourceName = '',
  firingOnly = true,
}) {
  const N = rawFrames.length;
  const safeFps = fps > 0 ? fps : 60;
  const cx = width * 0.5;
  const cy = height * 0.5;

  const { isFiring, firingMode, firingSpans, confirmedTickCount } = resolveFiringSchedule(rawFrames, safeFps);
  const gateByFiring = Boolean(firingOnly) && firingMode !== 'none';

  let rawDetectedFrames = 0;
  let firingFrames = 0;
  const validIndices = [];
  for (let i = 0; i < N; i++) {
    if (isFiring[i]) firingFrames++;
    if (rawFrames[i].det) {
      rawDetectedFrames++;
      if (!gateByFiring || isFiring[i]) validIndices.push(i);
    }
  }

  const dets = new Array(N).fill(null);
  let firstV = -1;
  let lastV = -1;

  if (validIndices.length > 0) {
    firstV = validIndices[0];
    lastV = validIndices[validIndices.length - 1];
    // Bridge short gaps (<= 15 frames = 250ms at 60fps) via linear interpolation,
    // staying strictly inside active firing spans when firingOnly is enabled.
    const maxGap = Math.max(8, Math.round(safeFps * 0.25));
    for (let idx = 0; idx < validIndices.length; idx++) {
      const i = validIndices[idx];
      dets[i] = { ...rawFrames[i].det, interpolated: false };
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
                bar: [0, 1, 2, 3].map((k) => dp.bar[k] * (1 - a) + dn.bar[k] * a),
                conf: 0.5,
                interpolated: true,
              };
            }
          }
        }
      }
    }

    // Smooth contiguous runs of detections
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
        d.anchor = [axS[k], ayS[k]];
        d.bbox = [axS[k] - bwS[k] * 0.5, ayS[k] - bhS[k] * 0.44, bwS[k], bhS[k]];
      }
    };
    for (let i = 0; i <= N; i++) {
      if (i < N && dets[i]) {
        if (runStart < 0) runStart = i;
      } else if (runStart >= 0) {
        flushRun(runStart, i - 1);
        runStart = -1;
      }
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
      if (i > 0 && dets[i - 1]) {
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

    const [px, py] = det.anchor;
    const bw = det.bbox[2];
    const bh = det.bbox[3];
    const errPxX = cx - px;
    const errPxYUp = py - cy;
    const eX = errPxX / Math.max(bw * 0.5, 1);
    const eY = errPxYUp / Math.max(bh * 0.5, 1);

    const distScreen = Math.hypot(errPxX, errPxYUp);
    const inGate = distScreen < width * 0.26 && Math.abs(eX) < 9.5 && Math.abs(eY) < 6.5;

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

    const ellipseR = Math.hypot(eX, eY);
    let state;
    if (!inGate) {
      state = AIM_STATES.OFF_GATE;
    } else if (ellipseR <= 1.1) {
      state = AIM_STATES.ON_TARGET;
    } else if (Math.abs(eY) > Math.abs(eX) * 1.15) {
      state = eY > 0 ? AIM_STATES.AIM_HIGH : AIM_STATES.AIM_LOW;
    } else {
      state = eParH < 0 ? AIM_STATES.LAG : AIM_STATES.OVERSHOOT;
    }

    frames.push({
      frame: i,
      t: Number(relT.toFixed(4)),
      sourceTime: Number(rf.t.toFixed(4)),
      gunScore: Number(gunScore.toFixed(3)),
      firing,
      inGate,
      target: {
        bbox: det.bbox.map((v) => Number(v.toFixed(1))),
        anchor: [Number(px.toFixed(1)), Number(py.toFixed(1))],
        bar: det.bar.map((v) => Number(v.toFixed(1))),
        interpolated: Boolean(det.interpolated),
      },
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

  // Aggregate contiguous miss segments (min ~60ms)
  const minSegFrames = Math.max(2, Math.round(safeFps * 0.06));
  const missSegments = [];
  let cur = null;
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const isMiss = f.inGate
      && f.state !== AIM_STATES.ON_TARGET
      && f.state !== AIM_STATES.NO_TARGET
      && f.state !== AIM_STATES.NOT_FIRING
      && f.state !== AIM_STATES.OFF_GATE;
    if (isMiss) {
      const rErr = Math.hypot(f.errNorm[0], f.errNorm[1]);
      if (!cur || cur.type !== f.state) {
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
    },
    summary: {
      detectedFrames: validIndices.length,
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
