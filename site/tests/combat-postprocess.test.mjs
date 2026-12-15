import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CANDIDATE_GAP_SECONDS,
  CANDIDATE_PADDING_SECONDS,
  COMBAT_POSTPROCESS_CONFIG,
  denoiseCombatRuns,
  detectCombatRegions,
  segmentCombatExchanges,
} from '../candidate-ranges.mjs';
import { candidatesFromScores } from '../browser-analysis.mjs';
import { DISPLAY_GROUPS, createDisplayGrouping } from '../lab-display-groups.mjs';
import { GRENADE_CLASSES, getModelSpec, validateModelManifest } from '../model-registry.mjs';
import { mapLiveHistoryToMaster, ENVELOPE_STEP_SECONDS } from '../audio-aligner.mjs';
import { createLiveAudioHistory } from '../live-audio-history.mjs';
import { paintLayeredWaveform, paintOverviewDistribution } from '../waveform-renderer.mjs';
import { createAudioPeaks, appendAudioPeaks } from '../audio-peaks.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const siteDir = path.resolve(here, '..');

function makeFrameArrays(durationSec, events, frameSeconds = 0.04) {
  const frameCount = Math.ceil(durationSec / frameSeconds);
  const gunshot = new Float32Array(frameCount * 2);
  const grenade = new Float32Array(frameCount);
  for (const ev of events) {
    const f0 = Math.max(0, Math.round(ev.start / frameSeconds));
    const f1 = Math.min(frameCount, Math.round(ev.end / frameSeconds));
    const score = ev.score ?? 0.6;
    for (let f = f0; f < f1; f++) {
      if (ev.type === 'grenade') {
        grenade[f] = Math.max(grenade[f], score);
      } else if (ev.type === 'machine_gun') {
        gunshot[f * 2 + 1] = Math.max(gunshot[f * 2 + 1], score);
      } else {
        gunshot[f * 2] = Math.max(gunshot[f * 2], score);
      }
    }
  }
  return { frameCount, gunshot, grenade };
}

test('Stage 1 denoiseCombatRuns removes isolated noise/pokes while keeping sustained sprays, multi-shot duels, and nearby openers/finishers', () => {
  // Empty and invalid inputs
  assert.deepEqual(denoiseCombatRuns([]), []);
  assert.deepEqual(denoiseCombatRuns([{ start: 5, end: 5 }, { start: 8, end: 6 }]), []);

  // Isolated 0.08s false positive and 0.30s stray poke ("抽靶") are deleted
  assert.deepEqual(denoiseCombatRuns([{ start: 20, end: 20.08 }]), []);
  assert.deepEqual(denoiseCombatRuns([{ start: 20, end: 20.30 }]), []);
  assert.deepEqual(denoiseCombatRuns([
    { start: 10, end: 10.25 },
    { start: 35, end: 35.25 },
  ]), []);

  // 4-shot Wingman duel (0.20s every 2.2s) survives as a single denoised exchange with exact shot endpoints
  const duel = denoiseCombatRuns([
    { start: 10.0, end: 10.2 },
    { start: 12.2, end: 12.4 },
    { start: 14.4, end: 14.6 },
    { start: 16.6, end: 16.8 },
  ]);
  assert.equal(duel.length, 1);
  assert.ok(Math.abs(duel[0].start - 10.0) < 1e-6);
  assert.ok(Math.abs(duel[0].end - 16.8) < 1e-6);

  // Distant 0.08s false positive 2.5s before a real fight is dropped rather than stretching the boundary
  const withEarlyFp = denoiseCombatRuns([
    { start: 17.42, end: 17.50 },
    { start: 20.0, end: 22.0 },
  ]);
  assert.equal(withEarlyFp.length, 1);
  assert.ok(Math.abs(withEarlyFp[0].start - 20.0) < 1e-6);
  assert.ok(Math.abs(withEarlyFp[0].end - 22.0) < 1e-6);

  // Nearby 0.28s opening shot 3.0s before and 0.30s finishing shot 5.0s after are retained; unrelated 0.30s poke 11s after is dropped
  const withBookends = denoiseCombatRuns([
    { start: 16.72, end: 17.00 },
    { start: 20.0, end: 22.0 },
    { start: 27.0, end: 27.30 },
    { start: 38.3, end: 38.60 },
  ]);
  assert.equal(withBookends.length, 1);
  assert.ok(Math.abs(withBookends[0].start - 16.72) < 1e-6);
  assert.ok(Math.abs(withBookends[0].end - 27.30) < 1e-6);
});

test('Stage 2 segmentCombatExchanges merges intra-fight lulls <= 20s and separates distinct fights > 20s', () => {
  assert.deepEqual(segmentCombatExchanges([]), []);
  const segmented = segmentCombatExchanges([
    { start: 10, end: 12.5 },
    { start: 28.5, end: 31.0 }, // 16s Phoenix/heal lull -> same fight
    { start: 49.0, end: 51.0 }, // 18s reposition -> same fight
    { start: 75.0, end: 78.0 }, // 24s rotation -> separate fight
  ]);
  assert.deepEqual(
    segmented.map(({ start, end }) => [start, end]),
    [[10, 51], [75, 78]],
  );
});

test('detectCombatRegions & candidatesFromScores handle stray pokes, quiet sustained fights, middle-FP separation, and multi-phase fights', () => {
  assert.equal(CANDIDATE_PADDING_SECONDS, 5);
  assert.equal(CANDIDATE_GAP_SECONDS, 5);

  // 1. Isolated stray gunshots / false positives across a 120s match produce zero candidates
  const stray = makeFrameArrays(120, [
    { start: 10.0, end: 10.08, score: 0.45 },
    { start: 42.0, end: 42.28, score: 0.35 },
    { start: 88.0, end: 88.20, score: 0.40 },
  ]);
  assert.deepEqual(
    candidatesFromScores({
      duration: 120,
      audioDuration: 120,
      scores: stray.gunshot,
      grenadeScores: stray.grenade,
      scoreFrames: stray.frameCount,
    }, 0.2, Infinity),
    [],
  );

  // 2. Quiet real sustained fight (0.28 score, 0.80s) is NOT dropped by confidence gating
  const quietFight = makeFrameArrays(30, [
    { start: 12.0, end: 12.80, score: 0.28 },
  ]);
  const quietCands = candidatesFromScores({
    duration: 30,
    audioDuration: 30,
    scores: quietFight.gunshot,
    grenadeScores: quietFight.grenade,
    scoreFrames: quietFight.frameCount,
  }, 0.2, Infinity);
  assert.equal(quietCands.length, 1);
  assert.ok(Math.abs(quietCands[0].start - 7.0) < 0.05);
  assert.ok(Math.abs(quietCands[0].end - 17.8) < 0.05);

  // 3. Two distinct fights 28s apart with an isolated 0.16s FP right in the middle stay separated (middle FP erased first!)
  const twoFights = makeFrameArrays(90, [
    { start: 10.0, end: 12.48, score: 0.55 },
    { start: 26.0, end: 26.16, score: 0.50 }, // isolated midpoint false positive
    { start: 40.48, end: 43.0, score: 0.55 },
  ]);
  const splitCands = candidatesFromScores({
    duration: 90,
    audioDuration: 90,
    scores: twoFights.gunshot,
    grenadeScores: twoFights.grenade,
    scoreFrames: twoFights.frameCount,
  }, 0.2, Infinity);
  assert.deepEqual(
    splitCands.map(({ start, end }) => [+start.toFixed(2), +end.toFixed(2)]),
    [[5, 17.48], [35.48, 48]],
  );

  // 4. Multi-phase teamfight with 16s heal lull + 14s flank merges into one cohesive high-coverage clip
  const teamfight = makeFrameArrays(100, [
    { start: 15.0, end: 17.2, score: 0.5 },
    { start: 33.2, end: 35.0, score: 0.45 }, // +16s gap
    { start: 49.0, end: 51.4, score: 0.6 },  // +14s gap
  ]);
  const mergedCands = candidatesFromScores({
    duration: 100,
    audioDuration: 100,
    scores: teamfight.gunshot,
    grenadeScores: teamfight.grenade,
    scoreFrames: teamfight.frameCount,
  }, 0.2, Infinity);
  assert.deepEqual(
    mergedCands.map(({ start, end }) => [+start.toFixed(2), +end.toFixed(2)]),
    [[10, 56.4]],
  );
});

test('grenade/explosion audio detection creates standalone blast candidates, bridges fights, ignores tiny Boom glitches, and flows through live history & renderer', () => {
  // Manifest validation exposes grenadeIndices alongside gunshotIndices
  const manifest = JSON.parse(fs.readFileSync(path.join(siteDir, 'assets/efficientsed/model.json'), 'utf8'));
  const validated = validateModelManifest(getModelSpec('efficientsed'), manifest);
  assert.equal(validated.grenadeIndices.length, GRENADE_CLASSES.length);
  for (let i = 0; i < GRENADE_CLASSES.length; i++) {
    assert.equal(manifest.classes[validated.grenadeIndices[i]], GRENADE_CLASSES[i]);
  }

  // Standalone 0.44s grenade explosion becomes a combat candidate; tiny 0.12s Boom glitch is ignored
  const greOnly = makeFrameArrays(60, [
    { start: 5.0, end: 5.12, type: 'grenade', score: 0.35 },  // isolated Boom glitch -> dropped
    { start: 30.0, end: 30.44, type: 'grenade', score: 0.55 }, // real grenade blast -> kept
  ]);
  const greCands = candidatesFromScores({
    duration: 60,
    audioDuration: 60,
    scores: greOnly.gunshot,
    grenadeScores: greOnly.grenade,
    scoreFrames: greOnly.frameCount,
  }, 0.2, Infinity);
  assert.deepEqual(
    greCands.map(({ start, end }) => [+start.toFixed(2), +end.toFixed(2)]),
    [[25, 35.44]],
  );

  // Mid-fight grenade bridges two gunfight exchanges 28s apart into a single cohesive combat clip
  const greBridge = makeFrameArrays(80, [
    { start: 10.0, end: 12.0, type: 'gunshot', score: 0.5 },
    { start: 26.0, end: 26.44, type: 'grenade', score: 0.6 },
    { start: 40.44, end: 43.0, type: 'gunshot', score: 0.5 },
  ]);
  const bridged = candidatesFromScores({
    duration: 80,
    audioDuration: 80,
    scores: greBridge.gunshot,
    grenadeScores: greBridge.grenade,
    scoreFrames: greBridge.frameCount,
  }, 0.2, Infinity);
  assert.deepEqual(
    bridged.map(({ start, end }) => [+start.toFixed(2), +end.toFixed(2)]),
    [[5, 48]],
  );

  // Live audio history -> mapLiveHistoryToMaster preserves grenadeScores & generates candidates from grenade-only live window
  const t0 = 500_000;
  const history = createLiveAudioHistory();
  const env = new Float32Array(1000); // 10s * 50Hz * 2
  history.pushEnvelope(env, t0 + 10_000);
  const frameGre = new Float32Array(250);
  for (let f = 100; f < 115; f++) frameGre[f] = 0.72; // 0.60s grenade burst at 4.0..4.6s
  const groupProjector = createDisplayGrouping(['Gunshot, gunfire', 'Machine gun', 'Explosion', 'Speech']);
  const frameGroups = new Float32Array(250 * DISPLAY_GROUPS.length);
  for (let f = 100; f < 115; f++) {
    groupProjector(new Float32Array([0, 0, 0.72, 0]), frameGroups, f * DISPLAY_GROUPS.length);
  }
  history.pushScoreWindow({
    wallStartMs: t0,
    wallEndMs: t0 + 10_000,
    scores: [0, 0],
    grenadeScore: 0.72,
    groupScores: [0, 0.72, 0, 0, 0],
    frameGroupScores: frameGroups,
    frameGunshotScores: new Float32Array(250 * 2),
    frameGrenadeScores: frameGre,
    frameSeconds: 0.04,
  });
  const mapped = mapLiveHistoryToMaster({
    liveHistory: history.exportForAlignment(),
    duration: 20,
    masterStartEpochMs: t0,
  });
  assert.ok(mapped.grenadeScores instanceof Float32Array);
  const liveCands = candidatesFromScores({
    duration: 20,
    audioDuration: 20,
    scores: mapped.scores,
    grenadeScores: mapped.grenadeScores,
    scoreFrames: mapped.scoreFrames,
    frameSeconds: mapped.frameSeconds,
  }, 0.2, Infinity);
  assert.equal(liveCands.length, 1);
  assert.ok(liveCands[0].start <= 0.1 && liveCands[0].end >= 9.4 && liveCands[0].end <= 9.8);

  // Renderer draws dual top-down combat foreground (taller bar first, shorter cap on top) & overview grenade color
  const wave = createAudioPeaks(10, 0);
  appendAudioPeaks(wave, {
    timestamp: 0,
    buffer: { numberOfChannels: 1, sampleRate: 10, duration: 10, getChannelData: () => new Float32Array(100).fill(0.25) },
  }, 0, 10);
  const G = DISPLAY_GROUPS.length;
  const gScores = new Float32Array(250 * G);
  // Column 2 (2..3s): grenade 0.80 taller than gunshot 0.40 -> grenade drawn before gunshot cap
  gScores[55 * G + 0] = 0.40;
  gScores[55 * G + 1] = 0.80;
  const scoreTimeline = { groupScores: gScores, groupScoreFrames: 250, groupCount: G, frameSeconds: 0.04, audioOffset: 0, audioDuration: 10 };
  const ops = [];
  const ctx = {
    fillStyle: '',
    globalAlpha: 1,
    clearRect() {},
    fillRect(x, y, w, h) { ops.push({ x, y, w, h, fillStyle: this.fillStyle, globalAlpha: this.globalAlpha }); },
  };
  paintLayeredWaveform({
    context: ctx,
    canvas: { width: 10, height: 68 },
    wave,
    scoreTimeline,
    start: 0,
    end: 10,
    dpr: 1,
    waveColor: '#7b8391',
  });
  const col2TopOps = ops.filter((op) => op.x === 2 && op.fillStyle !== '#7b8391');
  assert.equal(col2TopOps.length, 2);
  assert.equal(col2TopOps[0].fillStyle, DISPLAY_GROUPS[1].color); // taller grenade bar drawn first
  assert.equal(col2TopOps[1].fillStyle, DISPLAY_GROUPS[0].color); // shorter gunshot cap visible on top

  const ovOps = [];
  const ovCtx = {
    fillStyle: '',
    globalAlpha: 1,
    clearRect() {},
    fillRect(x, y, w, h) { ovOps.push({ x, y, w, h, fillStyle: this.fillStyle }); },
  };
  paintOverviewDistribution({
    context: ovCtx,
    canvas: { width: 10, height: 16 },
    wave,
    scoreTimeline,
    duration: 10,
    dpr: 1,
    waveColor: '#7b8391',
  });
  const ovCombat = ovOps.filter((op) => op.x === 2 && op.fillStyle !== '#7b8391');
  assert.equal(ovCombat.length, 1);
  assert.equal(ovCombat[0].fillStyle, DISPLAY_GROUPS[1].color); // grenade dominates column 2
});

test('progressive streaming stability & threshold monotonicity hold across randomized combat timelines', () => {
  let seed = 4242;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const duration = 120;
  const frameSeconds = 0.04;
  const totalFrames = Math.round(duration / frameSeconds);

  let verifiedStable = 0;
  for (let trial = 0; trial < 80; trial++) {
    const gun = new Float32Array(totalFrames * 2);
    const gre = new Float32Array(totalFrames);
    const eventCount = 2 + Math.floor(rand() * 20);
    for (let e = 0; e < eventCount; e++) {
      const startF = Math.floor(rand() * (totalFrames - 35));
      const lenF = 1 + Math.floor(rand() * 35);
      const val = 0.21 + rand() * 0.75;
      const isGre = rand() < 0.25;
      for (let f = startF; f < Math.min(totalFrames, startF + lenF); f++) {
        if (isGre) gre[f] = Math.max(gre[f], val);
        else gun[f * 2 + (e % 2)] = Math.max(gun[f * 2 + (e % 2)], val);
      }
    }

    const finalCands = candidatesFromScores({
      duration, audioDuration: duration, frameSeconds, scores: gun, grenadeScores: gre, scoreFrames: totalFrames,
    }, 0.2, Infinity);

    for (let stepFrames = 125; stepFrames < totalFrames; stepFrames += 125) {
      const frontier = (stepFrames - 1) * frameSeconds;
      const partial = candidatesFromScores({
        duration, audioDuration: duration, frameSeconds, scores: gun, grenadeScores: gre, scoreFrames: stepFrames,
      }, 0.2, frontier);
      for (const cand of partial) {
        if (cand.provisional) continue;
        verifiedStable++;
        const match = finalCands.find((f) => Math.abs(f.start - cand.start) < 1e-6 && Math.abs(f.end - cand.end) < 1e-6);
        assert.ok(match, `Stable candidate [${cand.start}, ${cand.end}] mutated after frontier ${frontier}`);
      }
    }

    const highCands = candidatesFromScores({
      duration, audioDuration: duration, frameSeconds, scores: gun, grenadeScores: gre, scoreFrames: totalFrames,
    }, 0.45, Infinity);
    for (const hi of highCands) {
      const covered = finalCands.some((lo) => lo.start <= hi.start + 1e-6 && lo.end >= hi.end - 1e-6);
      assert.ok(covered, `Expected strict set-inclusion monotonicity: [${hi.start}, ${hi.end}] not covered by threshold 0.2`);
    }
  }
  assert.ok(verifiedStable > 200);

  // Exact-tie prefix stability: a kept run with editWeight === minEditDurationSeconds must NOT
  // disappear when an unrelated tiny blip arrives much later.
  const exactTieRun = { start: 10, end: 10.48, activeSeconds: 0.48, editWeight: COMBAT_POSTPROCESS_CONFIG.minEditDurationSeconds };
  const lateBlip = { start: 100, end: 100.08, activeSeconds: 0.08, editWeight: 0.08 };
  const tieBefore = denoiseCombatRuns([exactTieRun]);
  const tieAfter = denoiseCombatRuns([exactTieRun, lateBlip]);
  assert.equal(tieBefore.length, 1);
  assert.deepEqual(tieAfter, tieBefore);

  // Overlapping input runs preserve the full outer extent instead of truncating to the nested run's end.
  const overlapped = denoiseCombatRuns([
    { start: 10, end: 20, activeSeconds: 10, editWeight: 10 },
    { start: 12, end: 15, activeSeconds: 3, editWeight: 3 },
  ]);
  assert.equal(overlapped.length, 1);
  assert.equal(overlapped[0].start, 10);
  assert.equal(overlapped[0].end, 20);

  // Custom config with segmentGapSeconds < editBridgeSeconds must keep settleUntil wide enough
  // to cover suppressed runs bridgeable via Stage 1 (editBridgeSeconds).
  const customFrames = 3000;
  const customGun = new Float32Array(customFrames * 2);
  for (let f = 250; f < 275; f++) customGun[f * 2] = 0.7; // [10.0, 11.0]
  for (let f = 550; f < 559; f++) customGun[f * 2] = 0.3; // [22.0, 22.36] (11s gap <= editBridge 12s, > segmentGap 8s)
  for (let f = 750; f < 775; f++) customGun[f * 2] = 0.8; // [30.0, 31.0] resurrects [22.0, 22.36] -> bridges to [10.0, 11.0]
  const customPartial = detectCombatRegions({
    gunshotScores: customGun,
    frameCount: 700,
    frameSeconds: 0.04,
    duration: 120,
    threshold: 0.2,
    config: { segmentGapSeconds: 8 },
  });
  assert.equal(customPartial.length, 1);
  assert.ok(customPartial[0].settleUntil > 27.96, `Expected region to stay provisional past frontier 27.96, got settleUntil=${customPartial[0].settleUntil}`);

  // NaN resilience in frame scores and windowScores fallback
  const nanGun = new Float32Array(200 * 2);
  for (let f = 20; f < 40; f++) nanGun[f * 2] = 0.8;
  nanGun[25 * 2] = Number.NaN;
  const nanFrameCands = candidatesFromScores({ duration: 10, audioDuration: 10, scores: nanGun, scoreFrames: 200 }, 0.2, Infinity);
  assert.equal(nanFrameCands.length, 1);
  const nanWinCands = candidatesFromScores({
    duration: 10,
    windowScores: [{ start: 2, end: 4, scores: [Number.NaN, 0.8], grenadeScore: Number.NaN }],
  }, 0.2, Infinity);
  assert.equal(nanWinCands.length, 1);

  // Boundary thresholds & invalid inputs
  assert.throws(() => candidatesFromScores({ duration: 10 }, -0.1, Infinity));
  assert.throws(() => candidatesFromScores({ duration: 10 }, 1.1, Infinity));
  assert.throws(() => candidatesFromScores({ duration: 10 }, Number.NaN, Infinity));
  assert.deepEqual(detectCombatRegions({ frameCount: 0, duration: 10 }), []);
  assert.deepEqual(detectCombatRegions({ gunshotScores: new Float32Array(200), frameCount: 100, duration: 10, threshold: 1 }), []);
  assert.ok(COMBAT_POSTPROCESS_CONFIG.segmentGapSeconds > CANDIDATE_PADDING_SECONDS * 2);
});

test('mapLiveHistoryToMaster maps legacy 4-group Float32Array/omitted groupScores without stride shift and merges frameGrenadeScores', () => {
  const t0 = 900_000;
  const frames = 250;
  const legacy4Frames = new Float32Array(frames * 4);
  const frameGun = new Float32Array(frames * 2);
  const frameGre = new Float32Array(frames);
  // Burst at frames 100..115 -> [4.0s, 4.6s] inside [0, 10s]
  for (let f = 100; f < 115; f++) {
    legacy4Frames[f * 4 + 0] = 0.75; // gunshot -> idx 0
    legacy4Frames[f * 4 + 1] = 0.65; // speech  -> idx 2
    legacy4Frames[f * 4 + 3] = 0.55; // impact  -> idx 4
    frameGun[f * 2] = 0.75;
    frameGre[f] = 0.82;              // grenade -> idx 1
  }

  for (const groupScores of [new Float32Array([0.75, 0.65, 0, 0.55]), null]) {
    const mapped = mapLiveHistoryToMaster({
      liveHistory: {
        startEpochMs: t0,
        envStepSeconds: ENVELOPE_STEP_SECONDS,
        envPeaks: new Float32Array(500).fill(0.2),
        scoreWindows: [{
          wallStartMs: t0,
          wallEndMs: t0 + 10_000,
          scores: [0.75, 0],
          grenadeScore: 0.82,
          groupScores,
          frameGroupScores: legacy4Frames,
          frameGunshotScores: frameGun,
          frameGrenadeScores: frameGre,
          frameSeconds: 0.04,
        }],
      },
      duration: 12,
      masterStartEpochMs: t0,
    });
    const tl = mapped.scoreTimeline;
    assert.equal(tl.groupCount, 5);
    // 4.2s -> 0.2s bin index 21
    const base = 21 * 5;
    assert.ok(Math.abs(tl.groupScores[base + 0] - 0.75) < 1e-5, 'gunshot must land at group 0');
    assert.ok(Math.abs(tl.groupScores[base + 1] - 0.82) < 1e-5, 'frameGrenadeScores must fold into group 1');
    assert.ok(Math.abs(tl.groupScores[base + 2] - 0.65) < 1e-5, 'legacy speech must map to group 2');
    assert.ok(Math.abs(tl.groupScores[base + 4] - 0.55) < 1e-5, 'legacy impact must map to group 4');
    // Bin 10 (2.0s) must remain 0 (no timestamp right-shift)
    assert.equal(tl.groupScores[10 * 5 + 0], 0);
  }
});

test('room-upload dialog and tray CSS use defined light-theme workbench tokens, zero dark fallbacks, and wrap long failure statuses cleanly', () => {
  const css = fs.readFileSync(path.join(siteDir, 'style.css'), 'utf8');
  const roomUploadSection = css.slice(css.indexOf('.room-upload-split-btn'));
  assert.ok(roomUploadSection.length > 500, 'Expected .room-upload-* rules in site/style.css');
  // Must never fall back to undefined --ink / --bg dark-theme tokens that caused light-on-white text
  assert.equal(/var\(--ink\b/.test(roomUploadSection), false, 'Found undefined --ink token in room-upload CSS');
  assert.equal(/var\(--bg\b/.test(roomUploadSection), false, 'Found undefined --bg token in room-upload CSS');
  assert.equal(/#e6edf3|#161b22|#0d1117|#2b3441/i.test(roomUploadSection), false, 'Found leftover dark-theme hex color in room-upload CSS');
  // Verify light-theme tokens are explicitly applied to dialog, inputs, and tray
  assert.match(roomUploadSection, /\.room-upload-dialog\s*\{[^}]*background:\s*var\(--surface\);[^}]*color:\s*var\(--text\);/s);
  assert.match(roomUploadSection, /\.room-upload-field input\s*\{[^}]*background:\s*var\(--surface\);[^}]*color:\s*var\(--text\);/s);
  assert.match(roomUploadSection, /\.room-upload-tray\s*\{[^}]*color:\s*var\(--text\);/s);
  // Prevent long failed-upload error strings from overflowing the tray and pushing Retry off-screen
  assert.match(roomUploadSection, /\.room-upload-task\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);/s);
  assert.doesNotMatch(roomUploadSection, /\.room-upload-task-status\s*\{[^}]*white-space:\s*nowrap;/s);
  assert.match(roomUploadSection, /\.room-upload-task\.is-failed\s+\.room-upload-task-status\s*\{[^}]*flex-basis:\s*100%;/s);
});
