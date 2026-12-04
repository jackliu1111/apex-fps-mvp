import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AIM_STATES,
  buildAimReviewAnalysis,
  detectHealthBarInRgba,
  downsampleGray,
  estimateBackgroundFlowGray,
  rgbaToGray,
} from '../../../site/aim-review-engine.mjs';
import { MAX_AIM_REVIEW_SECONDS, resolveAimReviewWindow } from '../../../site/aim-review-extractor.mjs';

function makeSkyFrame(width, height) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 4;
      // Bright cyan-blue sky background
      rgba[p] = 140;
      rgba[p + 1] = 205;
      rgba[p + 2] = 235;
      rgba[p + 3] = 255;
    }
  }
  return rgba;
}

function fillRect(rgba, width, height, x0, y0, w, h, r, g, b) {
  const xi0 = Math.max(0, Math.floor(x0));
  const yi0 = Math.max(0, Math.floor(y0));
  const xi1 = Math.min(width, Math.ceil(x0 + w));
  const yi1 = Math.min(height, Math.ceil(y0 + h));
  for (let y = yi0; y < yi1; y++) {
    for (let x = xi0; x < xi1; x++) {
      const p = (y * width + x) * 4;
      rgba[p] = r;
      rgba[p + 1] = g;
      rgba[p + 2] = b;
      rgba[p + 3] = 255;
    }
  }
}

test('detectHealthBarInRgba preserves full-bar center across white/blue/purple shields and low HP', () => {
  const W = 1280;
  const H = 720;
  const barX = 610; // Full bar [610..670] => true center = 640
  const barY = 300;
  const barW = 60;
  const barH = 4;

  // Case 1: White shield (24px) + Crimson HP (14px) + Dark empty (22px) + 1px dark border
  const f1 = makeSkyFrame(W, H);
  fillRect(f1, W, H, barX - 1, barY - 2, barW + 2, barH + 4, 24, 28, 32);
  fillRect(f1, W, H, barX, barY, 24, barH, 242, 242, 242); // white shield
  fillRect(f1, W, H, barX + 24, barY, 14, barH, 220, 35, 40); // crimson HP
  fillRect(f1, W, H, barX + 38, barY, 22, barH, 32, 34, 38); // dark empty

  const d1 = detectHealthBarInRgba(f1, W, H, null);
  assert.ok(d1, 'should detect white-shield + crimson health bar');
  assert.ok(Math.abs(d1.anchor[0] - 640) <= 3.5, `expected anchor x near 640, got ${d1.anchor[0]}`);

  // Case 2: Shield broken -> low crimson HP on far left (12px) + dark empty (48px)
  const f2 = makeSkyFrame(W, H);
  fillRect(f2, W, H, barX - 1, barY - 2, barW + 2, barH + 4, 24, 28, 32);
  fillRect(f2, W, H, barX, barY, 12, barH, 220, 35, 40);
  fillRect(f2, W, H, barX + 12, barY, 48, barH, 32, 34, 38);

  const d2 = detectHealthBarInRgba(f2, W, H, [640, barY + 2]);
  assert.ok(d2, 'should detect low-HP health bar');
  assert.ok(Math.abs(d2.anchor[0] - 640) <= 3.5, `expected low-HP anchor x near 640, got ${d2.anchor[0]}`);

  // Case 3: Purple shield (26px) + Crimson HP (16px) + Dark empty (18px)
  const f3 = makeSkyFrame(W, H);
  fillRect(f3, W, H, barX - 1, barY - 2, barW + 2, barH + 4, 24, 28, 32);
  fillRect(f3, W, H, barX, barY, 26, barH, 168, 72, 225); // purple shield
  fillRect(f3, W, H, barX + 26, barY, 16, barH, 220, 35, 40);
  fillRect(f3, W, H, barX + 42, barY, 18, barH, 32, 34, 38);

  const d3 = detectHealthBarInRgba(f3, W, H, [640, barY + 2]);
  assert.ok(d3, 'should detect purple-shield + crimson health bar');
  assert.ok(Math.abs(d3.anchor[0] - 640) <= 3.5, `expected purple-shield anchor x near 640, got ${d3.anchor[0]}`);
});

test('detectHealthBarInRgba ignores tall/square red artifacts (e.g. damage numbers)', () => {
  const W = 1280;
  const H = 720;
  const f = makeSkyFrame(W, H);
  // Square/tall red damage glyph block (18x22)
  fillRect(f, W, H, 620, 300, 18, 22, 230, 30, 35);
  const det = detectHealthBarInRgba(f, W, H, null);
  assert.equal(det, null);
});

test('estimateBackgroundFlowGray recovers global background shift while masking moving enemy', () => {
  const W = 640;
  const H = 360;
  const trueShiftX = -12; // camera panned right +12 => background shifted left -12
  const trueShiftY = 8;   // camera pitched up -8 => background shifted down +8

  const makeTextured = (offX, offY) => {
    const rgba = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const wx = x - offX;
        const wy = y - offY;
        const v = Math.max(0, Math.min(255, Math.round(
          128 + 55 * Math.sin(wx * 0.09) * Math.cos(wy * 0.11) + 45 * Math.sin((wx + wy) * 0.07),
        )));
        const p = (y * W + x) * 4;
        rgba[p] = v;
        rgba[p + 1] = v;
        rgba[p + 2] = v;
        rgba[p + 3] = 255;
      }
    }
    return rgba;
  };

  const f0 = makeTextured(0, 0);
  const f1 = makeTextured(trueShiftX, trueShiftY);
  // Paint an independently moving enemy moving OPPOSITE to background inside [300..340, 140..200]
  fillRect(f0, W, H, 300, 140, 36, 56, 20, 20, 20);
  fillRect(f1, W, H, 326, 120, 36, 56, 20, 20, 20);

  const g0 = downsampleGray(rgbaToGray(f0, W, H), W, H, 2);
  const g1 = downsampleGray(rgbaToGray(f1, W, H), W, H, 2);
  const flow = estimateBackgroundFlowGray(g0, g1, [300, 140, 36, 56]);

  assert.ok(flow.inliers >= 6, `expected >= 6 background flow inliers, got ${flow.inliers}`);
  assert.ok(Math.abs(flow.dgX - trueShiftX) <= 1.5, `expected dgX near ${trueShiftX}, got ${flow.dgX}`);
  assert.ok(Math.abs(flow.dgY - trueShiftY) <= 1.5, `expected dgY near ${trueShiftY}, got ${flow.dgY}`);
});

test('buildAimReviewAnalysis preserves drift-free identity and classifies lag consistently on left/right strafes', () => {
  const W = 1280;
  const H = 720;
  const cx = 640;
  const cy = 360;
  const fps = 60;
  const rawFrames = [];

  // Target moves RIGHT (+10 px/frame in world), camera tracks only +7 px/frame => background dgX = -7,
  // enemy drifts right on screen (+3 px/frame), crosshair lags behind on the LEFT of target!
  for (let i = 0; i < 20; i++) {
    const px = cx + 25 + i * 2; // enemy to the RIGHT of crosshair (lagging behind!)
    const py = cy;
    rawFrames.push({
      t: 10.0 + i / fps,
      det: {
        bbox: [px - 15, py - 30, 30, 60],
        anchor: [px, py],
        bar: [px - 30, py - 42, 60, 4],
        conf: 1,
      },
      dgX: i === 0 ? 0 : -7,
      dgY: 0,
      flowInliers: 24,
      gunScore: 0.85,
    });
  }

  const analysis = buildAimReviewAnalysis({ rawFrames, width: W, height: H, fps, clipStart: 10.0, clipEnd: 10.33 });
  assert.equal(analysis.frames.length, 20);
  assert.equal(analysis.summary.detectedFrames, 20);

  // Verify exact drift-free unwrapped identity: xAim - xTarget == cx - px
  for (const f of analysis.frames) {
    const diffUnwrapped = f.unwrapped.xAim - f.unwrapped.xTarget;
    assert.ok(Math.abs(diffUnwrapped - f.errPx[0]) < 0.25, `unwrapped drift mismatch: ${diffUnwrapped} vs ${f.errPx[0]}`);
  }

  // Mid-sequence frame should have negative aligned horizontal error (lagging behind rightward motion)
  const mid = analysis.frames[10];
  assert.equal(mid.motionSignX, 1);
  assert.ok(mid.errAlignedH[0] < -1.0, `expected lag (< -1), got ${mid.errAlignedH[0]}`);
  assert.equal(mid.state, AIM_STATES.LAG);
  assert.ok(analysis.missSegments.some((s) => s.type === AIM_STATES.LAG));
});

test('resolveAimReviewWindow caps long segments around playhead without mutating short segments', () => {
  const shortWin = resolveAimReviewWindow({ start: 5, end: 9.5, playhead: 7 });
  assert.equal(shortWin.truncated, false);
  assert.equal(shortWin.start, 5);
  assert.equal(shortWin.end, 9.5);

  const longWin = resolveAimReviewWindow({ start: 10, end: 40, playhead: 25 });
  assert.equal(longWin.truncated, true);
  assert.equal(longWin.end - longWin.start, MAX_AIM_REVIEW_SECONDS);
  assert.ok(longWin.start <= 25 && longWin.end >= 25);
});
