export const CANDIDATE_PADDING_SECONDS = 5;
export const CANDIDATE_GAP_SECONDS = 5;

export const COMBAT_POSTPROCESS_CONFIG = Object.freeze({
  // Stage 1 (Minimum-Edit Isolated-Hit Denoising):
  // A 1D 2-state Viterbi / Potts edit-distance denoiser on contiguous combat runs:
  //   - Deleting a run (1 -> 0) pays its weighted active duration (seconds).
  //   - Keeping a run opens/closes a denoised exchange at transition cost `minEditDurationSeconds`.
  //   - Bridging a silence gap g inside a local exchange (0 -> 1) pays (minEditDurationSeconds / editBridgeSeconds) * g.
  // Isolated false positives and brief stray pokes ("抽靶") with weight < minEditDurationSeconds are
  // eliminated BEFORE segmentation, while multi-shot duels (e.g. Wingman / shotgun / sniper) and
  // nearby opening/finishing shots survive with exact onset/offset boundaries.
  minEditDurationSeconds: 0.48,
  editBridgeSeconds: 12,
  // Stage 2 (Combat Region Segmentation):
  // Merge denoised combat exchanges separated by intra-fight pauses (healing, reviving, flanking)
  // into cohesive, higher-coverage combat regions.
  segmentGapSeconds: 20,
  // Grenade/explosion blasts are shorter than sustained rifle sprays but are strong combat signals.
  grenadeWeight: 1.4,
  // Bounded monotonic confidence boost [1.0, 1.0 + confidenceBoost] above threshold so quiet real
  // gunshots (e.g. score 0.25-0.35) are never penalized below their real duration, while loud
  // unmistakable close-range bursts receive modest extra support.
  confidenceBoost: 0.35,
});

export const COMBAT_SETTLE_HORIZON_SECONDS = Math.max(
  COMBAT_POSTPROCESS_CONFIG.segmentGapSeconds,
  CANDIDATE_PADDING_SECONDS * 2 + CANDIDATE_GAP_SECONDS,
);

function finiteScore(v) {
  return Number.isFinite(v) && v > 0 ? v : 0;
}

function median3(a, b, c) {
  a = finiteScore(a);
  b = finiteScore(b);
  c = finiteScore(c);
  if (a > b) {
    const tmp = a;
    a = b;
    b = tmp;
  }
  if (b > c) {
    b = c;
    if (a > b) b = a;
  }
  return b;
}

/**
 * Stage 1: Exact O(M) minimum-edit (2-state Viterbi / 1D Potts) sequence denoiser over contiguous
 * raw active runs. Eliminates isolated false positives and stray pokes before region segmentation
 * without shifting surviving boundaries onto inactive frames.
 */
export function denoiseCombatRuns(runs, config = COMBAT_POSTPROCESS_CONFIG) {
  if (!Array.isArray(runs) || !runs.length) return [];
  const { minEditDurationSeconds, editBridgeSeconds } = { ...COMBAT_POSTPROCESS_CONFIG, ...config };
  const beta = Number.isFinite(minEditDurationSeconds) ? Math.max(0, minEditDurationSeconds) : COMBAT_POSTPROCESS_CONFIG.minEditDurationSeconds;
  const bridge = Number.isFinite(editBridgeSeconds) ? Math.max(0, editBridgeSeconds) : COMBAT_POSTPROCESS_CONFIG.editBridgeSeconds;

  const sorted = [...runs]
    .filter((run) => run && Number.isFinite(run.start) && Number.isFinite(run.end) && run.end > run.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const count = sorted.length;
  if (!count) return [];
  if (beta <= 0) {
    return sorted.map((run) => ({
      start: run.start,
      end: run.end,
      activeSeconds: Number.isFinite(run.activeSeconds) ? run.activeSeconds : (run.end - run.start),
      editWeight: Number.isFinite(run.editWeight) ? run.editWeight : (run.end - run.start),
    }));
  }

  const alpha = bridge > 0 ? beta / bridge : Infinity;
  const off = new Float64Array(count);
  const on = new Float64Array(count);
  const offFromOn = new Uint8Array(count);
  // 0 = start new exchange from off[k-1], 1 = start new exchange from on[k-1], 2 = continue exchange from on[k-1]
  const onMode = new Uint8Array(count);

  const runWeight = (run) => {
    const fallback = Math.max(0, run.end - run.start);
    return Number.isFinite(run.editWeight) ? Math.max(0, run.editWeight) : fallback;
  };
  const runActive = (run) => {
    const fallback = Math.max(0, run.end - run.start);
    return Number.isFinite(run.activeSeconds) ? Math.max(0, run.activeSeconds) : fallback;
  };

  off[0] = runWeight(sorted[0]);
  on[0] = beta;
  onMode[0] = 0;
  let runningEnd = sorted[0].end;

  for (let k = 1; k < count; k++) {
    const gap = Math.max(0, sorted[k].start - runningEnd);
    runningEnd = Math.max(runningEnd, sorted[k].end);
    const prevOff = off[k - 1];
    const prevOn = on[k - 1];
    // Keep tie-breaking consistent with endpoint selection (`on <= off`) so a kept
    // prefix run can never be dropped when an unrelated future blip arrives.
    const prevOnWins = prevOn <= prevOff;
    const prevBest = prevOnWins ? prevOn : prevOff;

    offFromOn[k] = prevOnWins ? 1 : 0;
    off[k] = prevBest + runWeight(sorted[k]);

    const startCost = prevBest + beta;
    const contCost = Number.isFinite(alpha) ? prevOn + alpha * gap : Infinity;
    if (contCost <= startCost) {
      on[k] = contCost;
      onMode[k] = 2;
    } else {
      on[k] = startCost;
      onMode[k] = prevOnWins ? 1 : 0;
    }
  }

  const exchanges = [];
  let state = on[count - 1] <= off[count - 1] ? 1 : 0;
  let curStart = null;
  let curEnd = null;
  let curActive = 0;
  let curWeight = 0;

  for (let k = count - 1; k >= 0; k--) {
    if (state === 1) {
      const run = sorted[k];
      curEnd = curEnd === null ? run.end : Math.max(curEnd, run.end);
      curStart = curStart === null ? run.start : Math.min(curStart, run.start);
      curActive += runActive(run);
      curWeight += runWeight(run);
      const mode = onMode[k];
      if (mode === 2) {
        state = 1;
      } else {
        exchanges.push({ start: curStart, end: curEnd, activeSeconds: curActive, editWeight: curWeight });
        curStart = null;
        curEnd = null;
        curActive = 0;
        curWeight = 0;
        state = mode === 1 ? 1 : 0;
      }
    } else {
      state = offFromOn[k];
    }
  }
  exchanges.reverse();
  return exchanges;
}

/**
 * Stage 2: Segment denoised combat exchanges into cohesive combat regions by bridging
 * intra-fight lulls (healing, reviving, repositioning) up to `segmentGapSeconds`.
 */
export function segmentCombatExchanges(exchanges, config = COMBAT_POSTPROCESS_CONFIG) {
  if (!Array.isArray(exchanges) || !exchanges.length) return [];
  const { segmentGapSeconds } = { ...COMBAT_POSTPROCESS_CONFIG, ...config };
  const maxGap = Number.isFinite(segmentGapSeconds) ? Math.max(0, segmentGapSeconds) : COMBAT_POSTPROCESS_CONFIG.segmentGapSeconds;

  const sorted = [...exchanges]
    .filter((item) => item && Number.isFinite(item.start) && Number.isFinite(item.end) && item.end > item.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const regions = [];
  for (const exchange of sorted) {
    const prev = regions.at(-1);
    if (prev && exchange.start - prev.end <= maxGap) {
      prev.end = Math.max(prev.end, exchange.end);
      prev.activeSeconds += Number.isFinite(exchange.activeSeconds) ? exchange.activeSeconds : (exchange.end - exchange.start);
      prev.editWeight += Number.isFinite(exchange.editWeight) ? exchange.editWeight : (exchange.end - exchange.start);
    } else {
      regions.push({
        start: exchange.start,
        end: exchange.end,
        activeSeconds: Number.isFinite(exchange.activeSeconds) ? exchange.activeSeconds : (exchange.end - exchange.start),
        editWeight: Number.isFinite(exchange.editWeight) ? exchange.editWeight : (exchange.end - exchange.start),
      });
    }
  }
  return regions;
}

/**
 * Two-stage combat region detector on 40 ms gunshot + grenade frame scores:
 *   0. 3-frame median spike rejection + gunshot/grenade fusion -> raw contiguous active runs.
 *   1. Minimum-edit denoising (`denoiseCombatRuns`) to remove isolated glitches & stray pokes.
 *   2. Region segmentation (`segmentCombatExchanges`) to connect intra-fight phases cleanly.
 * Also attaches exact progressive `settleUntil` per region so finalized candidates stay stable.
 */
export function detectCombatRegions({
  gunshotScores = null,
  grenadeScores = null,
  frameCount = 0,
  frameSeconds = 0.04,
  audioOffset = 0,
  audioDuration = null,
  duration = 0,
  threshold = 0.2,
  config = COMBAT_POSTPROCESS_CONFIG,
} = {}) {
  if (!(frameCount > 0) || !(frameSeconds > 0) || !(duration > 0)) return [];
  const audioLimit = Number.isFinite(audioDuration) ? audioDuration : (duration - audioOffset);
  if (!(audioLimit > 0)) return [];

  const length = Math.min(
    frameCount,
    Math.max(1, Math.ceil((audioLimit - 1e-9) / frameSeconds)),
  );
  const mergedConfig = { ...COMBAT_POSTPROCESS_CONFIG, ...config };
  const {
    editBridgeSeconds,
    segmentGapSeconds,
    grenadeWeight,
    confidenceBoost,
  } = mergedConfig;

  const hasGunshot = Boolean(gunshotScores && gunshotScores.length >= 2);
  const hasGrenade = Boolean(grenadeScores && grenadeScores.length >= 1);
  if (!hasGunshot && !hasGrenade) return [];

  const gunMaxIdx = hasGunshot ? Math.floor(gunshotScores.length / 2) - 1 : -1;
  const greMaxIdx = hasGrenade ? grenadeScores.length - 1 : -1;
  const denom = 1 - threshold;
  const runs = [];

  let startAudio = null;
  let endAudio = 0;
  let activeSeconds = 0;
  let editWeight = 0;

  for (let i = 0; i <= length; i++) {
    let hit = false;
    let frameWeight = 0;
    if (i < length) {
      const prev = i > 0 ? i - 1 : 0;
      const next = i + 1 < length ? i + 1 : length - 1;
      let gunScore = 0;
      if (hasGunshot) {
        const p = prev <= gunMaxIdx ? prev : gunMaxIdx;
        const c = i <= gunMaxIdx ? i : gunMaxIdx;
        const n = next <= gunMaxIdx ? next : gunMaxIdx;
        const g0 = median3(gunshotScores[p * 2], gunshotScores[c * 2], gunshotScores[n * 2]);
        const g1 = median3(gunshotScores[p * 2 + 1], gunshotScores[c * 2 + 1], gunshotScores[n * 2 + 1]);
        gunScore = g0 > g1 ? g0 : g1;
      }
      let greScore = 0;
      if (hasGrenade) {
        const p = prev <= greMaxIdx ? prev : greMaxIdx;
        const c = i <= greMaxIdx ? i : greMaxIdx;
        const n = next <= greMaxIdx ? next : greMaxIdx;
        greScore = median3(grenadeScores[p], grenadeScores[c], grenadeScores[n]);
      }
      const peak = greScore > gunScore ? greScore : gunScore;
      if (peak > threshold) {
        hit = true;
        const excess = denom > 1e-6 ? Math.min(1, Math.max(0, (peak - threshold) / denom)) : 0;
        const confFactor = 1 + Math.max(0, confidenceBoost) * excess;
        const classFactor = greScore > threshold ? Math.max(1, grenadeWeight) : 1;
        frameWeight = confFactor * classFactor;
      }
    }

    if (hit) {
      const t0 = i * frameSeconds;
      const t1 = Math.min((i + 1) * frameSeconds, audioLimit);
      const dt = Math.max(0, t1 - t0);
      if (dt > 0) {
        if (startAudio === null) startAudio = t0;
        endAudio = t1;
        activeSeconds += dt;
        editWeight += dt * frameWeight;
      }
    } else if (startAudio !== null) {
      if (endAudio > startAudio) {
        runs.push({
          start: startAudio + audioOffset,
          end: endAudio + audioOffset,
          activeSeconds,
          editWeight,
        });
      }
      startAudio = null;
      endAudio = 0;
      activeSeconds = 0;
      editWeight = 0;
    }
  }

  if (!runs.length) return [];

  // Stage 1: Minimum-edit isolated-hit denoising.
  const exchanges = denoiseCombatRuns(runs, mergedConfig);
  if (!exchanges.length) return [];

  // Stage 2: Combat region segmentation.
  const regions = segmentCombatExchanges(exchanges, mergedConfig);

  // Compute exact progressive settle horizon for each region, accounting for direct
  // Stage 1/Stage 2/padding merges and any trailing suppressed runs that a future burst
  // could resurrect via edit-bridge chaining.
  const safeBridge = Number.isFinite(editBridgeSeconds) ? Math.max(0, editBridgeSeconds) : COMBAT_POSTPROCESS_CONFIG.editBridgeSeconds;
  const safeSegmentGap = Number.isFinite(segmentGapSeconds) ? Math.max(0, segmentGapSeconds) : COMBAT_POSTPROCESS_CONFIG.segmentGapSeconds;
  const baseHorizon = Math.max(
    safeSegmentGap,
    safeBridge,
    CANDIDATE_PADDING_SECONDS * 2 + CANDIDATE_GAP_SECONDS,
  );
  let runCursor = 0;
  for (let rIdx = 0; rIdx < regions.length; rIdx++) {
    const region = regions[rIdx];
    const nextRegionStart = rIdx + 1 < regions.length ? regions[rIdx + 1].start : Infinity;
    let settleUntil = region.end + baseHorizon + frameSeconds + 1e-9;
    while (runCursor < runs.length && runs[runCursor].end <= region.end + 1e-9) {
      runCursor++;
    }
    let scan = runCursor;
    let chainEnd = null;
    while (scan < runs.length && runs[scan].start < nextRegionStart - 1e-9) {
      const candidateRun = runs[scan];
      const reachableDirectly = candidateRun.start <= region.end + baseHorizon + 1e-9;
      const reachableByChain = chainEnd !== null && candidateRun.start <= chainEnd + safeBridge + 1e-9;
      if (!reachableDirectly && !reachableByChain) break;
      chainEnd = Math.max(chainEnd ?? candidateRun.end, candidateRun.end);
      settleUntil = Math.max(settleUntil, chainEnd + safeBridge + frameSeconds + 1e-9);
      scan++;
    }
    region.settleUntil = settleUntil;
  }

  return regions;
}

// Operates only on automatic candidates, never on human decisions or export snapshots.
export function mergeCandidateRanges(candidates, gapSeconds = CANDIDATE_GAP_SECONDS) {
  const merged = [];
  for (const candidate of [...candidates].sort((a, b) => a.start - b.start || a.end - b.end)) {
    const last = merged.at(-1);
    if (last && candidate.start - last.end <= gapSeconds) {
      last.end = Math.max(last.end, candidate.end);
      last.provisional = !!(last.provisional || candidate.provisional);
    } else merged.push({ ...candidate });
  }
  return merged;
}
