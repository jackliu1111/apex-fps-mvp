import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  AIM_STATES,
  buildAimReviewAnalysis,
  createHudFiringTracker,
  detectContentBounds,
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
  assert.ok(appJs.includes('document.exitFullscreen'), 'exit fullscreen before opening Aim Review');
  assert.ok(modalJs.includes("input, select, textarea"), 'non-modal Aim Review ignores editable form targets');

  // i18n parity for timeline_more_title
  const enBlock = i18nJs.slice(i18nJs.indexOf('en: {'), i18nJs.indexOf('zh: {'));
  const zhBlock = i18nJs.slice(i18nJs.indexOf('zh: {'));
  assert.ok(enBlock.includes('timeline_more_title:'), 'en timeline_more_title present');
  assert.ok(zhBlock.includes('timeline_more_title:'), 'zh timeline_more_title present');
});

