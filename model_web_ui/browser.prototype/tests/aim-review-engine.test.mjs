import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  AIM_STATES,
  buildAimReviewAnalysis,
  computeBoxIoU,
  createHudFiringTracker,
  detectContentBounds,
  detectHealthBarInRgba,
  downsampleGray,
  estimateBackgroundFlowGray,
  postprocessYoloDetections,
  resolveFiringSchedule,
  rgbaToGray,
} from '../../../site/aim-review-engine.mjs';
import { MAX_AIM_REVIEW_SECONDS, resolveAimReviewWindow } from '../../../site/aim-review-extractor.mjs';

import { getAimMagnifierView } from '../../../site/aim-review-modal.mjs';

test('magnifier holds 2.5x across target loss and stage resizing', () => {
  const meta = { width: 1280, height: 720, crosshair: [542, 318] };
  const target = { anchor: [460, 290] };
  for (const w of [360, 960]) {
    for (const frame of [{ inGate: true, target }, { inGate: false, target }, { inGate: false, target: null }]) {
      const view = getAimMagnifierView(meta, frame, w, w * 9 / 16);
      assert.deepEqual([view.ax, view.ay], frame.inGate ? target.anchor : meta.crosshair);
      assert.equal(view.locked, frame.inGate);
      assert.ok(Math.abs(view.pipSize / view.srcCropOrig / (w / meta.width) - 2.5) < 1e-9);
      assert.equal(view.sx0 + view.srcCropOrig / 2, view.ax);
      assert.equal(view.sy0 + view.srcCropOrig / 2, view.ay);
      const manual = getAimMagnifierView(meta, frame, w, w * 9 / 16, [210, 160]);
      assert.equal(manual.locked, false);
      assert.equal(manual.sx0 + manual.srcCropOrig / 2, 210);
      assert.equal(manual.sy0 + manual.srcCropOrig / 2, 160);
      assert.equal(manual.srcCropOrig, view.srcCropOrig);
    }
  }
});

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
      detections: [{ x: px - 15, y: py - 60 * 0.38, w: 30, h: 60, score: 0.9, label: 'enemy' }],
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

test('createHudFiringTracker detects magazine digit ticks while separating weapon swaps and pillarbox bars', () => {
  const W = 1280;
  const H = 720;
  // Simulate a dark HUD plate at bottom right with a weapon silhouette + digit glyphs
  const makeHudFrame = (digitPattern, weaponVariant = 0, pillarboxRight = 0) => {
    const f = new Uint8ClampedArray(W * H * 4);
    const activeRight = W - pillarboxRight;
    // Mid-gray gameplay background inside active region
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < activeRight; x++) {
        const p = (y * W + x) * 4;
        f[p] = 70;
        f[p + 1] = 80;
        f[p + 2] = 90;
        f[p + 3] = 255;
      }
      for (let x = activeRight; x < W; x++) {
        const p = (y * W + x) * 4;
        f[p] = 0;
        f[p + 1] = 0;
        f[p + 2] = 0;
        f[p + 3] = 255;
      }
    }
    // Dark translucent weapon HUD plate
    fillRect(f, W, H, activeRight - 260, H - 100, 220, 52, 32, 36, 42);
    // Static white weapon silhouette on the left of the plate
    if (weaponVariant === 0) {
      fillRect(f, W, H, activeRight - 242, H - 82, 74, 14, 245, 245, 245);
      fillRect(f, W, H, activeRight - 220, H - 68, 12, 10, 245, 245, 245);
    } else {
      // Different weapon shape (simulating weapon swap)
      fillRect(f, W, H, activeRight - 236, H - 72, 62, 10, 245, 245, 245);
      fillRect(f, W, H, activeRight - 190, H - 86, 18, 24, 245, 245, 245);
    }
    // Large white ammo digits on the right of the plate (realistic stroke glyphs)
    const dx = activeRight - 142;
    const dy = H - 88;
    // Tens digit "2"
    fillRect(f, W, H, dx, dy, 16, 4, 248, 248, 248);
    fillRect(f, W, H, dx + 12, dy, 4, 13, 248, 248, 248);
    fillRect(f, W, H, dx, dy + 11, 16, 4, 248, 248, 248);
    fillRect(f, W, H, dx, dy + 11, 4, 15, 248, 248, 248);
    fillRect(f, W, H, dx, dy + 22, 16, 4, 248, 248, 248);
    if (digitPattern === 26) {
      // Ones digit "6"
      fillRect(f, W, H, dx + 22, dy, 16, 4, 248, 248, 248);
      fillRect(f, W, H, dx + 22, dy, 4, 26, 248, 248, 248);
      fillRect(f, W, H, dx + 22, dy + 11, 16, 4, 248, 248, 248);
      fillRect(f, W, H, dx + 34, dy + 11, 4, 15, 248, 248, 248);
      fillRect(f, W, H, dx + 22, dy + 22, 16, 4, 248, 248, 248);
    } else if (digitPattern === 25) {
      // Ones digit "5"
      fillRect(f, W, H, dx + 22, dy, 16, 4, 248, 248, 248);
      fillRect(f, W, H, dx + 22, dy, 4, 13, 248, 248, 248);
      fillRect(f, W, H, dx + 22, dy + 11, 16, 4, 248, 248, 248);
      fillRect(f, W, H, dx + 34, dy + 11, 4, 15, 248, 248, 248);
      fillRect(f, W, H, dx + 22, dy + 22, 16, 4, 248, 248, 248);
    } else if (digitPattern === 24) {
      // Ones digit "4"
      fillRect(f, W, H, dx + 22, dy, 4, 14, 248, 248, 248);
      fillRect(f, W, H, dx + 22, dy + 11, 16, 4, 248, 248, 248);
      fillRect(f, W, H, dx + 34, dy, 4, 26, 248, 248, 248);
    } else {
      fillRect(f, W, H, dx + 26, dy, 6, 26, 248, 248, 248);
    }
    return f;
  };

  const f0 = makeHudFrame(26, 0, 80);
  const bounds = detectContentBounds(f0, W, H);
  assert.equal(bounds.right, W - 80);

  const tracker = createHudFiringTracker();
  const r0 = tracker.update(f0, W, H, 1.00, bounds);
  assert.equal(r0.hudValid, true);
  assert.equal(r0.ammoTick, false);

  // Static ammo after settle window -> no tick
  const r1 = tracker.update(makeHudFrame(26, 0, 80), W, H, 1.20, bounds);
  assert.equal(r1.ammoTick, false);
  assert.equal(r1.weaponSwap, false);

  // Ammo drops 26 -> 24 with same weapon -> firing tick!
  const r2 = tracker.update(makeHudFrame(24, 0, 80), W, H, 1.25, bounds);
  assert.equal(r2.ammoTick, true);
  assert.equal(r2.weaponSwap, false);

  // Weapon swap changes both weapon silhouette and ammo -> flagged as weaponSwap, not ammoTick
  const r3 = tracker.update(makeHudFrame(18, 1, 80), W, H, 1.35, bounds);
  assert.equal(r3.weaponSwap, true);
  assert.equal(r3.ammoTick, false);
});

test('buildAimReviewAnalysis suppresses wallhack detections outside firing spans and supports audio fallback', () => {
  const W = 1280;
  const H = 720;
  const fps = 30;
  const det = { bbox: [625, 330, 30, 60], anchor: [640, 360], bar: [610, 318, 60, 4], conf: 1 };
  const rawFrames = [];

  // 0.0s..1.0s (frames 0..29): Wallhack behind cover! Enemy bar visible & teammate gunfire gunScore=0.38, but NO ammoTick!
  // 1.0s..1.8s (frames 30..53): Local player fires semi-auto shots at t=1.07s, 1.40s, 1.70s (bridged <= 0.45s!)
  // 1.83s (frame 55): Weapon swap!
  // 1.87s..2.5s (frames 56..74): Enemy drops behind hill (wallhack visible + reverb gunScore=0.36), NO ammoTick!
  for (let i = 0; i < 75; i++) {
    const t = i / fps;
    const isTick = i === 32 || i === 42 || i === 51;
    const isSwap = i === 55;
    rawFrames.push({
      t,
      det,
      dgX: 0,
      dgY: 0,
      flowInliers: 20,
      gunScore: i < 30 ? 0.38 : i < 55 ? 0.48 : 0.36,
      hasAudioScore: true,
      hudValid: true,
      ammoTick: isTick,
      weaponSwap: isSwap,
    });
  }

  const gated = buildAimReviewAnalysis({ rawFrames, width: W, height: H, fps, clipStart: 0, clipEnd: 2.5, firingOnly: true });
  assert.equal(gated.meta.firingMode, 'hud+audio');
  assert.equal(gated.summary.rawDetectedFrames, 75);
  assert.equal(gated.summary.firingTickCount, 3);
  // Pre-fire wallhack frame 10 must be NOT_FIRING with target=null
  assert.equal(gated.frames[10].state, AIM_STATES.NOT_FIRING);
  assert.equal(gated.frames[10].target, null);
  // Semi-auto gap frame 37 (between ticks at 32 and 42 = 0.33s apart) must be bridged as active!
  assert.equal(gated.frames[37].firing, true);
  assert.ok(gated.frames[37].target, 'semi-auto intra-burst frame should remain tracked');
  // Post-swap wallhack frame 58 must be cut off immediately after weaponSwap at frame 55
  assert.equal(gated.frames[58].state, AIM_STATES.NOT_FIRING);
  assert.equal(gated.frames[58].target, null);

  // Turning firingOnly off restores all 75 tracked frames
  const ungated = buildAimReviewAnalysis({ rawFrames, width: W, height: H, fps, clipStart: 0, clipEnd: 2.5, firingOnly: false });
  assert.equal(ungated.summary.detectedFrames, 75);
  assert.ok(ungated.frames[10].target);

  // Audio-only fallback when HUD is obscured (hudValid=false)
  const noHudFrames = rawFrames.map((rf, i) => ({
    ...rf,
    hudValid: false,
    ammoTick: false,
    weaponSwap: false,
    gunScore: i >= 30 && i <= 50 ? 0.45 : 0.08,
  }));
  const audioFallback = buildAimReviewAnalysis({ rawFrames: noHudFrames, width: W, height: H, fps, firingOnly: true });
  assert.equal(audioFallback.meta.firingMode, 'audio');
  assert.equal(audioFallback.frames[10].state, AIM_STATES.NOT_FIRING);
  assert.equal(audioFallback.frames[40].firing, true);
  assert.ok(audioFallback.frames[40].target);
  assert.equal(audioFallback.frames[65].state, AIM_STATES.NOT_FIRING);
  // Graceful fallback when detections is omitted
  assert.equal(audioFallback.detectorUsed, false);
  assert.equal(audioFallback.summary.detectorFrames, 0);
  assert.equal(audioFallback.frames[40].targetSource, 'healthbar');
  assert.deepEqual(audioFallback.frames[40].targetBox, audioFallback.frames[40].target.bbox);
  assert.equal(audioFallback.frames[65].targetSource, 'none');
  assert.equal(audioFallback.frames[65].targetBox, null);
});

test('detectHealthBarInRgba rejects bottom weapon LEDs, top-right killfeed, pink lighting, and borderless red props', () => {
  const W = 1280;
  const H = 720;

  // 1. Red weapon ammo LED in bottom HUD (y = 0.84*H = 605) even with dark border
  const fWeapon = makeSkyFrame(W, H);
  fillRect(fWeapon, W, H, 610, 603, 56, 8, 22, 24, 28);
  fillRect(fWeapon, W, H, 614, 605, 22, 4, 225, 30, 35);
  assert.equal(detectHealthBarInRgba(fWeapon, W, H, null), null, 'should reject bottom weapon HUD red LED');

  // 2. Red killfeed text in top-right (x = 0.72*W = 921, y = 0.12*H = 86)
  const fKillfeed = makeSkyFrame(W, H);
  fillRect(fKillfeed, W, H, 910, 84, 60, 8, 22, 24, 28);
  fillRect(fKillfeed, W, H, 916, 86, 24, 4, 225, 30, 35);
  assert.equal(detectHealthBarInRgba(fKillfeed, W, H, null), null, 'should reject top-right killfeed');

  // 3. Pink/magenta greenhouse lighting (high B relative to G)
  const fPink = makeSkyFrame(W, H);
  fillRect(fPink, W, H, 610, 298, 60, 8, 24, 24, 28);
  fillRect(fPink, W, H, 620, 300, 22, 4, 200, 62, 108);
  assert.equal(detectHealthBarInRgba(fPink, W, H, null), null, 'should reject pink/magenta greenhouse lighting');

  // 4. Borderless red map prop on bright background (no dark capsule above/below)
  const fProp = makeSkyFrame(W, H);
  fillRect(fProp, W, H, 620, 300, 24, 4, 225, 32, 36);
  assert.equal(detectHealthBarInRgba(fProp, W, H, null), null, 'should reject borderless red map prop');
});

test('buildAimReviewAnalysis filters mate-overlapping enemies, fuses detector+hb, and rejects side distractors', () => {
  const W = 1280;
  const H = 720;
  const fps = 30;

  // Frame 0: mate overlaps enemyA (IoU > 0.45, mate.score >= enemy.score * 0.85) -> rejected;
  //          enemyB near crosshair is kept -> targetSource = 'detector'
  // Frame 1: two equidistant enemies; hardened healthbar sits directly above enemyC -> boosted as 'detector+hb'
  // Frame 2: only a far-side distractor (> 0.22*W from crosshair & > 80px jump) -> rejected, propagates instead
  const rawFrames = [
    {
      t: 0 / fps,
      det: null,
      detections: [
        { x: 620, y: 310, w: 40, h: 90, score: 0.80, label: 'enemy' }, // overlapped by mate
        { x: 622, y: 312, w: 40, h: 88, score: 0.78, label: 'mate' },
        { x: 675, y: 320, w: 36, h: 80, score: 0.65, label: 'enemy' }, // clean enemy
      ],
      dgX: 0,
      dgY: 0,
      flowInliers: 28,
      gunScore: 0.9,
      hasAudioScore: true,
    },
    {
      t: 1 / fps,
      det: {
        bbox: [678, 324, 34, 72],
        anchor: [695, 356],
        bar: [666, 308, 58, 4], // directly above enemyC (y=320)
        conf: 0.95,
      },
      detections: [
        { x: 580, y: 320, w: 36, h: 80, score: 0.72, label: 'enemy' }, // left enemy, no hb
        { x: 677, y: 320, w: 36, h: 80, score: 0.68, label: 'enemy' }, // right enemy, hb-confirmed!
      ],
      dgX: 0,
      dgY: 0,
      flowInliers: 28,
      gunScore: 0.9,
      hasAudioScore: true,
    },
    {
      t: 2 / fps,
      det: null,
      detections: [
        { x: 260, y: 310, w: 40, h: 80, score: 0.50, label: 'enemy' }, // far-side distractor rock/teammate
      ],
      dgX: 0,
      dgY: 0,
      flowInliers: 28,
      gunScore: 0.9,
      hasAudioScore: true,
    },
  ];

  const res = buildAimReviewAnalysis({ rawFrames, width: W, height: H, fps, firingOnly: false });
  assert.equal(res.detectorUsed, true);
  assert.equal(res.meta.detectorUsed, true);
  assert.equal(res.summary.detectorFrames, 3);

  // Frame 0 picked clean enemy (x=675, w=36 -> anchorX=693, anchorY=320 + 0.38*80 = 350.4)
  assert.equal(res.frames[0].targetSource, 'detector');
  assert.deepEqual(res.frames[0].targetBox, [675, 320, 36, 80]);
  assert.ok(Math.abs(res.frames[0].target.anchor[0] - 693) < 0.2);
  assert.ok(Math.abs(res.frames[0].target.anchor[1] - 350.4) < 0.2);

  // Frame 1 fused with healthbar
  assert.equal(res.frames[1].targetSource, 'detector+hb');
  assert.deepEqual(res.frames[1].targetBox, [677, 320, 36, 80]);

  // Frame 2 rejected far-side distractor at x=260 and propagated instead of teleporting >80px
  assert.equal(res.frames[2].targetSource, 'propagated');
  assert.ok(Math.abs(res.frames[2].targetBox[0] - 677) < 15, `should not teleport to distractor, got x=${res.frames[2].targetBox[0]}`);
});

test('buildAimReviewAnalysis propagates across 15Hz strided keyframes via background flow and bridges <=250ms occlusions', () => {
  const W = 1280;
  const H = 720;
  const fps = 30;
  const rawFrames = [];

  // Enemy starts at x=620, y=310 (w=40, h=90). Camera pans right (+14px/frame => dgX = -14),
  // enemy is stationary in world so on screen it shifts -14px/frame.
  // Even frames 0, 2, 4 have detector boxes; odd frames 1, 3 are non-keyframes (detections=null).
  // Frames 5..8 (4 frames = 133ms <= 250ms) are muzzle-flash occlusion (detections=[]),
  // Frame 9 re-locks, Frames 10..20 (11 frames = 366ms > 250ms) lose target and must expire to NO_TARGET.
  for (let i = 0; i < 21; i++) {
    const screenX = 620 - i * 14;
    const screenY = 310;
    let detections = null;
    if (i === 0 || i === 2 || i === 4 || i === 9) {
      detections = [{ x: screenX, y: screenY, w: 40, h: 90, score: 0.85, label: 'enemy' }];
    } else if (i >= 5 && i !== 9) {
      detections = [];
    }
    rawFrames.push({
      t: i / fps,
      det: null,
      detections,
      dgX: i === 0 ? 0 : -14,
      dgY: 0,
      flowInliers: 30,
      gunScore: 0.85,
      hasAudioScore: true,
    });
  }

  const res = buildAimReviewAnalysis({ rawFrames, width: W, height: H, fps, firingOnly: false });
  assert.equal(res.detectorUsed, true);
  assert.equal(res.frames[0].targetSource, 'detector');
  assert.equal(res.frames[1].targetSource, 'propagated');
  assert.equal(res.frames[2].targetSource, 'detector');
  assert.equal(res.frames[3].targetSource, 'propagated');
  assert.equal(res.frames[5].targetSource, 'propagated');
  assert.equal(res.frames[8].targetSource, 'propagated');
  assert.equal(res.frames[9].targetSource, 'detector');

  // Verify flow-guided propagation tracked the -14px/frame shift accurately on non-keyframe 1 and occluded frame 7
  const expectedX1 = 620 - 1 * 14;
  const expectedX7 = 620 - 7 * 14;
  assert.ok(Math.abs(res.frames[1].targetBox[0] - expectedX1) <= 3.0, `frame 1 expected x~${expectedX1}, got ${res.frames[1].targetBox[0]}`);
  assert.ok(Math.abs(res.frames[7].targetBox[0] - expectedX7) <= 6.0, `frame 7 expected x~${expectedX7}, got ${res.frames[7].targetBox[0]}`);

  // After >250ms occlusion (frame 19 = 10 frames = 333ms after frame 9), track must expire cleanly
  assert.equal(res.frames[19].targetSource, 'none');
  assert.equal(res.frames[19].state, AIM_STATES.NO_TARGET);
  assert.equal(res.frames[19].targetBox, null);
});

test('createHudFiringTracker rejects reload jumps (0->25) and resolveFiringSchedule filters isolated hud-only noise', () => {
  const W = 1280;
  const H = 720;

  const makeReloadFrame = (mode) => {
    const f = new Uint8ClampedArray(W * H * 4);
    for (let i = 0; i < f.length; i += 4) {
      f[i] = 70; f[i + 1] = 80; f[i + 2] = 90; f[i + 3] = 255;
    }
    fillRect(f, W, H, W - 260, H - 100, 220, 52, 32, 36, 42);
    // Static white weapon silhouette
    fillRect(f, W, H, W - 242, H - 82, 74, 14, 245, 245, 245);
    fillRect(f, W, H, W - 220, H - 68, 12, 10, 245, 245, 245);
    const dx = W - 142;
    const dy = H - 88;
    if (mode === 'zero_red') {
      // Low-ammo red single digit "0" on the right half
      fillRect(f, W, H, dx + 22, dy, 16, 4, 235, 45, 35);
      fillRect(f, W, H, dx + 22, dy, 4, 26, 235, 45, 35);
      fillRect(f, W, H, dx + 34, dy, 4, 26, 235, 45, 35);
      fillRect(f, W, H, dx + 22, dy + 22, 16, 4, 235, 45, 35);
    } else {
      // Full-mag white "25" (two digits)
      fillRect(f, W, H, dx, dy, 16, 4, 248, 248, 248);
      fillRect(f, W, H, dx + 12, dy, 4, 13, 248, 248, 248);
      fillRect(f, W, H, dx, dy + 11, 16, 4, 248, 248, 248);
      fillRect(f, W, H, dx, dy + 11, 4, 15, 248, 248, 248);
      fillRect(f, W, H, dx, dy + 22, 16, 4, 248, 248, 248);
      fillRect(f, W, H, dx + 22, dy, 16, 4, 248, 248, 248);
      fillRect(f, W, H, dx + 22, dy, 4, 13, 248, 248, 248);
      fillRect(f, W, H, dx + 22, dy + 11, 16, 4, 248, 248, 248);
      fillRect(f, W, H, dx + 34, dy + 11, 4, 15, 248, 248, 248);
      fillRect(f, W, H, dx + 22, dy + 22, 16, 4, 248, 248, 248);
    }
    return f;
  };

  const tracker = createHudFiringTracker();
  const r0 = tracker.update(makeReloadFrame('zero_red'), W, H, 1.00);
  assert.equal(r0.hudValid, true);
  assert.equal(r0.ammoTick, false);
  const r1 = tracker.update(makeReloadFrame('zero_red'), W, H, 1.20);
  assert.equal(r1.ammoTick, false);
  // Reload completes 0 -> 25: must be rejected as reloadJump, not ammoTick
  const r2 = tracker.update(makeReloadFrame('full_25'), W, H, 1.30);
  assert.equal(r2.ammoTick, false);
  assert.equal(r2.reloadJump, true);

  // resolveFiringSchedule in hud-only mode drops isolated low-diff noise tick (>0.50s from others) but keeps bursts
  const hudOnlyFrames = Array.from({ length: 30 }, (_, i) => ({
    t: i / 30,
    hudValid: true,
    hasAudioScore: false,
    ammoTick: i === 2 || i === 22 || i === 26,
    ammoDiff: i === 2 ? 0.20 : 0.22,
    weaponSwap: false,
  }));
  const sched = resolveFiringSchedule(hudOnlyFrames, 30);
  assert.equal(sched.firingMode, 'hud');
  assert.equal(sched.confirmedTickCount, 2);
  assert.equal(sched.isFiring[2], 0, 'isolated low-diff noise tick should be suppressed');
  assert.equal(sched.isFiring[24], 1, 'real burst ticks should remain active');
});

test('postprocessYoloDetections maps ROI boxes to full-frame coordinates with per-class NMS', () => {
  // 3 candidate boxes in [1, 6, 3] layout (2 classes: enemy, mate)
  const numBoxes = 3;
  const data = new Float32Array(6 * numBoxes);
  // Box 0: enemy at ROI (320, 320, 40, 80), score 0.88
  // Box 1: overlapping enemy at ROI (322, 321, 40, 80), score 0.60 -> suppressed by NMS
  // Box 2: overlapping mate at ROI (321, 320, 40, 80), score 0.75 -> different class, kept!
  const cx = [320, 322, 321];
  const cy = [320, 321, 320];
  const bw = [40, 40, 40];
  const bh = [80, 80, 80];
  const c0 = [0.88, 0.60, 0.10];
  const c1 = [0.05, 0.05, 0.75];
  for (let i = 0; i < numBoxes; i++) {
    data[0 * numBoxes + i] = cx[i];
    data[1 * numBoxes + i] = cy[i];
    data[2 * numBoxes + i] = bw[i];
    data[3 * numBoxes + i] = bh[i];
    data[4 * numBoxes + i] = c0[i];
    data[5 * numBoxes + i] = c1[i];
  }

  const dets = postprocessYoloDetections(data, numBoxes, {
    offsetX: 320,
    offsetY: 40,
    frameWidth: 1280,
    frameHeight: 720,
  });
  assert.equal(dets.length, 2);
  assert.equal(dets[0].label, 'enemy');
  assert.equal(dets[0].x, 620); // 320 - 20 + 320
  assert.equal(dets[0].y, 320); // 320 - 40 + 40
  assert.equal(dets[1].label, 'mate');
  assert.ok(computeBoxIoU(dets[0], dets[1]) > 0.9);
});

test('estimateBackgroundFlowGray handles fast 64px flicks (searchR=18) with excludeBox object', () => {
  const W = 1280;
  const H = 720;
  const trueShiftX = -64; // fast 30fps flick (> previous 56px saturation limit)
  const trueShiftY = 12;

  const makeTextured = (offX, offY) => {
    // Non-periodic multi-frequency + hash-based texture (avoids periodic aliasing on 64px shifts)
    const gray = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) {
      const wy = y - offY;
      const by = Math.floor(wy / 12);
      const row = y * W;
      for (let x = 0; x < W; x++) {
        const wx = x - offX;
        const bx = Math.floor(wx / 12);
        const h = Math.sin(bx * 127.1 + by * 311.7) * 43758.5453;
        const cellVal = (h - Math.floor(h)) * 140;
        const wave = 50 * Math.sin(wx * 0.017 + wy * 0.011) + 35 * Math.cos(wx * 0.007 - wy * 0.019);
        gray[row + x] = Math.max(0, Math.min(255, Math.round(58 + cellVal + wave)));
      }
    }
    return gray;
  };

  const g0 = downsampleGray(makeTextured(0, 0), W, H, 4);
  const g1 = downsampleGray(makeTextured(trueShiftX, trueShiftY), W, H, 4);
  const flow = estimateBackgroundFlowGray(g0, g1, { x: 600, y: 280, w: 80, h: 160 });
  assert.ok(flow.inliers >= 10, `expected >= 10 inliers, got ${flow.inliers}`);
  assert.ok(Math.abs(flow.dgX - trueShiftX) <= 3.0, `expected dgX near ${trueShiftX}, got ${flow.dgX}`);
  assert.ok(Math.abs(flow.dgY - trueShiftY) <= 3.0, `expected dgY near ${trueShiftY}, got ${flow.dgY}`);
});

test('aim review integration guards fullscreen/tab-switch/editable keys and streamlines video toolbars', () => {
  const html = fs.readFileSync(new URL('../../../site/index.html', import.meta.url), 'utf8');
  const appJs = fs.readFileSync(new URL('../../../site/app.js', import.meta.url), 'utf8');
  const modalJs = fs.readFileSync(new URL('../../../site/aim-review-modal.mjs', import.meta.url), 'utf8');
  const i18nJs = fs.readFileSync(new URL('../../../site/i18n.js', import.meta.url), 'utf8');

  // Streamlined player & timeline toolbars
  assert.equal(html.includes('id="view-exports"'), false, 'redundant bottom View Export Tasks button removed');
  assert.equal(html.includes('id="player-volume-value"'), false, 'redundant volume % readout removed');
  assert.equal(html.includes('class="waveform-group-bar"'), false, 'standalone waveform layer bar folded into popover');
  assert.ok(html.includes('id="timeline-more-menu"'), 'secondary clip actions folded into More popover');
  assert.ok(html.includes('id="timeline-layers-menu"'), 'sound layers folded into Layers popover');

  // Aim Review button lives in timeline toolbar rather than player-transport
  const transportIdx = html.indexOf('class="row player-transport"');
  const toolbarIdx = html.indexOf('class="timeline-toolbar"');
  const aimBtnIdx = html.indexOf('id="aim-review-btn"');
  assert.ok(toolbarIdx > transportIdx && aimBtnIdx > toolbarIdx, '#aim-review-btn placed in timeline toolbar');

  // Merge-readiness guards: fullscreen exit, tab-switch close, editable target keydown guard
  assert.ok(appJs.includes("if (layout !== 'split') aimReviewModal?.close();"), 'close Aim Review when leaving split view');
  const openHandler = appJs.slice(appJs.indexOf("$('aim-review-btn').onclick"), appJs.indexOf('player.pause();', appJs.indexOf("$('aim-review-btn').onclick")));
  assert.ok(openHandler.includes('exitFullscreen'), 'exit fullscreen before opening Aim Review');
  assert.match(html, /id="aim-review-modal"[^>]+data-size="compact"/);
  assert.match(html, /data-aim-opt="pip" checked/);
  assert.ok(modalJs.includes("input, select, textarea"), 'non-modal Aim Review ignores editable form targets');

  // i18n parity for timeline_more_title
  const enBlock = i18nJs.slice(i18nJs.indexOf('en: {'), i18nJs.indexOf('zh: {'));
  const zhBlock = i18nJs.slice(i18nJs.indexOf('zh: {'));
  assert.ok(enBlock.includes('timeline_more_title:'), 'en timeline_more_title present');
  assert.ok(zhBlock.includes('timeline_more_title:'), 'zh timeline_more_title present');
});


test('overshoot requires a camera crossing on a supported continuous track', () => {
  const run = (offsets, cameraStep) => buildAimReviewAnalysis({
    width: 1280, height: 720, fps: 30, firingOnly: false,
    rawFrames: offsets.map((offset, i) => ({
      t: i / 30, dgX: -cameraStep, dgY: 0, flowInliers: 20,
      detections: [{ label: 'enemy', score: 0.9, x: 630 - offset, y: 340, w: 20, h: 50 }],
    })),
  });
  const offsets = [-22, -22, -19, -14, -8, 0, 9, 16, 22, 23, 24, 24];
  const crossed = run(offsets, 6);
  assert.equal(crossed.missSegments.filter(s => s.type === AIM_STATES.OVERSHOOT).length, 1);
  assert.ok(!run(offsets, 0).frames.some(f => f.state === AIM_STATES.OVERSHOOT), 'target alone crossed the reticle');
  assert.ok(!run(offsets.map(x => Math.abs(x) + 12), 6).frames.some(f => f.state === AIM_STATES.OVERSHOOT));
});

test('a lone box and trailing predictions do not score; two observations can support the gap', () => {
  const box = { x: 630, y: 336, w: 20, h: 30, score: 0.9, label: 'enemy' };
  const rawFrames = [[box], null, [box], null, [], null].map((detections, i) => ({
    t: i / 30, dgX: 0, dgY: 0, detections, flowInliers: 18,
  }));
  const params = { rawFrames, width: 1280, height: 720, fps: 30, firingOnly: false };
  const result = buildAimReviewAnalysis(params);
  assert.deepEqual(result.frames.map(f => f.inGate), [true, true, true, false, false, false]);
  assert.equal(result.frames[1].state, AIM_STATES.ON_TARGET, 'lower body is still inside the box');
  assert.equal(result.frames[3].state, AIM_STATES.UNCERTAIN);
  rawFrames[2].detections = [];
  assert.equal(buildAimReviewAnalysis(params).summary.gatedFrames, 0);
});

test('automatic lag needs a recently followed target and stops when another enemy explains the reticle', () => {
  function simulate(startOffset, rivalStart = Infinity) {
    const rawFrames = Array.from({ length: 24 }, (_, i) => {
      const primary = { x: 628 - startOffset - Math.max(0, i - 3) * 4, y: 342, w: 24, h: 54, score: 0.9, label: 'enemy' };
      const detections = [primary];
      if (i >= rivalStart) detections.push({ ...primary, x: 632, score: 0.8 });
      return { t: i / 60, detections, dgX: 2, dgY: 0, flowInliers: 25 };
    });
    return buildAimReviewAnalysis({ rawFrames, width: 1280, height: 720, fps: 60, firingOnly: false });
  }
  const followed = simulate(0);
  const switched = simulate(0, 12);
  const distant = simulate(60);
  assert.ok(followed.frames[10].state === AIM_STATES.LAG && followed.frames[14].state === AIM_STATES.LAG);
  assert.equal(switched.frames[10].state, AIM_STATES.LAG);
  assert.ok(switched.frames.slice(12).every(f => f.state === AIM_STATES.RIGHT && f.target?.supported));
  assert.ok(distant.frames.every(f => f.state !== AIM_STATES.LAG), 'a moving person continuously outside the reticle is a positional observation');
});

test('asymmetric margins move the review crosshair into the game viewport', () => {
  const data = buildAimReviewAnalysis({ width: 1280, height: 720, fps: 60, rawFrames: [],
    contentBounds: { left: 0, top: 0, right: 1084, bottom: 636 } });
  assert.deepEqual(data.meta.crosshair, [542, 318]);
});

test('automatic targets need compatible body extents before observations can confirm each other', () => {
  const run = (sizes) => buildAimReviewAnalysis({
    width: 1280, height: 720, fps: 30, firingOnly: false,
    rawFrames: sizes.map((size, i) => ({
      t: i / 30, dgX: 0, dgY: 0, flowInliers: 20,
      detections: size ? [{ label: 'enemy', score: 0.9, w: size[0], h: size[1],
        x: 638 + i - size[0] / 2, y: 360 - size[1] / 2 }] : null,
    })),
  }).frames.map(frame => frame.target?.supported);

  // Same center, high scores, but the detector switched from the optic to the body.
  assert.deepEqual(run([[90, 84], [56, 62], null, [26, 38], [28, 39]]),
    [false, false, false, true, true]);
  // A runner becomes wider and shorter as they crouch. The next keyframe confirms the gap.
  assert.deepEqual(run([[40, 84], null, [49, 62], [48, 65]]), [true, true, true, true]);
});

test('an isolated direct enemy under the crosshair can be boxed without scoring or extending the track', () => {
  const enemy = { x: 607.2, y: 336.2, w: 26.5, h: 40.4, crossScaleConfirmed: true, score: 0.8671, label: 'enemy' };
  const empty = [];
  const analyze = (detections) => buildAimReviewAnalysis({
    rawFrames: [empty, detections, null, empty].map((ds, index) => ({ t: index / 30, detections: ds })),
    width: 1280, height: 720, fps: 30, firingOnly: false,
    contentBounds: { left: 0, right: 1267, top: 0, bottom: 713 },
  });
  const analysis = analyze([enemy]);
  assert.deepEqual(analysis.frames[1].singleFrameBody.bbox, [enemy.x, enemy.y, enemy.w, enemy.h]);
  assert.equal(analysis.frames[1].target?.supported, false);
  assert.equal(analysis.summary.gatedFrames, 0);
  assert.equal(analysis.missSegments.length, 0);
  for (const i of [0, 2, 3]) assert.ok(!analysis.frames[i].singleFrameBody);
  for (const candidates of [
    [{ ...enemy, score: 0.42 }], [{ ...enemy, x: 500 }], [{ ...enemy, crossScaleConfirmed: false }],
    [enemy, { ...enemy, label: 'mate', score: 0.5 }],
    [enemy, { ...enemy, w: 40, score: 0.45 }],
    [{ ...enemy, w: 60, h: 35 }],
  ]) {
    assert.ok(!analyze(candidates).frames[1].singleFrameBody);
  }
});


test('a confirmed midpoint locates a body in that image without validating the neighboring frame', () => {
  const enemy = { x: 626, y: 350, w: 18, h: 32, score: 0.90, label: 'enemy' };
  const analyze = (confirmed) => buildAimReviewAnalysis({
    rawFrames: [
      { t: 0, detectorMidpoint: true, detections: [{ ...enemy, crossScaleConfirmed: confirmed }] },
      { t: 1 / 30, detections: [enemy] }, { t: 2 / 30, detections: [] },
    ], width: 1280, height: 720, fps: 30, firingOnly: false,
  });
  const weak = analyze(false), confirmed = analyze(true);
  assert.ok(!weak.frames[0].singleFrameBody);
  assert.deepEqual(confirmed.frames[0].singleFrameBody?.bbox, [626, 350, 18, 32]);
  assert.ok(!confirmed.frames[1].singleFrameBody);
  assert.equal(confirmed.summary.gatedFrames, 0);
  assert.deepEqual(confirmed.summary, weak.summary);
});

test('extra midpoint hits and misses preserve established tracks and diagnoses', () => {
  const enemy = { x: 620, y: 329, w: 36, h: 78, score: 0.94, label: 'enemy' };
  const rawFrames = [[enemy], null, [enemy], null, [enemy]].map((detections, i) =>
    ({ t: i / 30, detections, dgX: 0, dgY: 0, flowInliers: 20 }));
  const run = frames => buildAimReviewAnalysis({ rawFrames: frames, width: 1280, height: 720, fps: 30, firingOnly: false });
  const base = run(rawFrames);
  const enriched = run(rawFrames.map((f, i) => i === 1 || i === 3
    ? { ...f, detectorMidpoint: true, detections: i === 1 ? [] : [{ ...enemy, x: 570 }] } : f));
  assert.ok(base.frames.every(f => f.target?.supported));
  assert.deepEqual(enriched.frames, base.frames);
  assert.deepEqual(enriched.summary, base.summary);
  assert.deepEqual(enriched.missSegments, base.missSegments);
});

test('a lone ammo change at a weapon switch cannot identify a single-frame opponent', () => {
  const body = { x: 586, y: 281, w: 95, h: 135, score: 0.96, label: 'enemy' };
  const run = (ticks, swap, firingOnly) => buildAimReviewAnalysis({
    width: 1280, height: 720, fps: 30, firingOnly,
    rawFrames: Array.from({ length: 20 }, (_, i) => ({
      t: i / 30, hudValid: true, hasAudioScore: true, gunScore: 0.4,
      ammoTick: ticks.includes(i), weaponSwap: i === swap,
      detections: i === 9 ? [body] : i % 2 === 0 ? [] : null,
    })),
  }).frames[9];
  for (const firingOnly of [true, false]) {
    const ambiguous = run([9], 10, firingOnly);
    assert.ok(ambiguous.firing);
    assert.ok(!ambiguous.singleFrameBody);
    assert.ok(run([9], -1, firingOnly).singleFrameBody);
    assert.ok(run([6, 9], 10, firingOnly).singleFrameBody);
  }
});

test('a new direct body at the reticle stays visible when an unsupported prediction follows the previous enemy', () => {
  const first = { x: 695, y: 398, w: 37, h: 37, score: 0.95, label: 'enemy' };
  const next = { x: 557, y: 161, w: 114, h: 257, score: 0.94, label: 'enemy' };
  const result = buildAimReviewAnalysis({
    rawFrames: [[first], [first], [next], []].map((detections, i) => ({ t: i / 30, detections })),
    width: 1280, height: 720, fps: 30, firingOnly: false,
  });
  const frame = result.frames[2];
  assert.equal(frame.targetSource, 'propagated');
  assert.equal(frame.inGate, false);
  assert.deepEqual(frame.singleFrameBody.bbox, [557, 161, 114, 257]);
  assert.ok(!result.frames[3].singleFrameBody);
});
