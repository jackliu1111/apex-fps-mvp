import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  canSearchRegularFrame, createDetectorCropCadence, selectDetectorConfirmations, selectDetectorKeyframes,
} from '../../../site/aim-review-extractor.mjs';

import {
  confirmSmallBodyDetections, computeCenterCropSpec, getDetailCropSpec, needsSmallBodyConfirmation,
  revalidateSmallBodyConfirmations,
} from '../../../site/aim-detector-postprocess.mjs';

function sample(length, fps, ranges, firingOnly = true) {
  const raw = Array.from({ length }, (_, i) => ({ t: i / fps }));
  const cadence = createDetectorCropCadence();
  const crops = raw.map(({ t }) => {
    const slot = cadence(t);
    return slot ? { cadence: slot } : null;
  });
  const firingSpans = ranges.map(([lo, hi]) => ({ sourceStart: raw[lo].t, sourceEnd: raw[hi].t }));
  const isFiring = raw.map((_, i) => ranges.some(([lo, hi]) => i >= lo && i <= hi));
  const opts = { firingSpans, isFiring, firingOnly, firingMode: ranges.length ? 'hud' : 'none' };
  const regular = selectDetectorKeyframes(raw, crops.map(c => c?.cadence === 'regular' ? c : null), opts);
  const selected = selectDetectorKeyframes(raw, crops, opts);
  return { regular, selected, extras: selected.filter(i => !regular.includes(i)) };
}

test('a two-frame firing window gains a direct observation between regular 15 Hz frames', () => {
  const { regular, selected, extras } = sample(45, 30, [[19, 20]]);
  assert.ok(regular.includes(20));
  assert.ok(!regular.includes(19));
  assert.deepEqual(extras, [19]);
  assert.deepEqual(selected, [...new Set(selected)].sort((a, b) => a - b));
});

test('extra crops use confirmed firing only, including for ungated view', () => {
  for (const firingOnly of [true, false]) {
    assert.deepEqual(sample(60, 60, [], firingOnly).extras, []);
    assert.deepEqual(sample(60, 60, [[20, 26]], firingOnly).extras, [22, 26]);
  }
});

test('regular observations are preserved, with at most 30 extra frames and 120 normal calls', () => {
  const sparse = sample(180, 30, [[8, 128]]);
  assert.equal(sparse.extras.length, 30);
  assert.ok(sparse.regular.every(i => sparse.selected.includes(i)));
  const dense = sample(720, 60, [[0, 719]]);
  assert.equal(dense.regular.length, 120);
  assert.deepEqual(dense.selected, dense.regular);
});

const centerCrop = computeCenterCropSpec(1280, 720);
const detailRoi = getDetailCropSpec(centerCrop);
const body = { label: 'enemy', score: 0.85, x: 615, y: 320, w: 26, h: 55 };

test('a small body is confirmed only at the same position and scale, by a unique pair', () => {
  const second = { ...body, x: 617, w: 27, h: 51 };
  const result = confirmSmallBodyDetections([body], [second], false, detailRoi);
  assert.deepEqual(result, [{ ...body, crossScaleConfirmed: true }]);
  assert.equal(body.crossScaleConfirmed, undefined);
  for (const other of [[], [{ ...second, x: 680 }], [{ ...second, h: 115 }], [second, { ...second, x: 622 }]]) {
    assert.deepEqual(confirmSmallBodyDetections([body], other, true, detailRoi), [body]);
  }
  const competing = { ...body, x: 624 };
  assert.deepEqual(confirmSmallBodyDetections([body, competing], [second], true, detailRoi), [body, competing]);
});

test('a competing teammate on either pass, or a cropped second observation, cannot confirm the body', () => {
  const mate = { ...body, x: 619, label: 'mate', score: 0.30 };
  assert.deepEqual(confirmSmallBodyDetections([body, mate], [body], false, detailRoi), [body, mate]);
  assert.deepEqual(confirmSmallBodyDetections([body], [mate, body], false, detailRoi), [body]);
  const edge = { ...body, x: detailRoi.cropX + 1 };
  assert.deepEqual(confirmSmallBodyDetections([edge], [{ ...edge, x: edge.x - 2 }], true, detailRoi), [edge]);
  assert.deepEqual(confirmSmallBodyDetections([], [body], true, detailRoi), []);
});

test('small midpoint and very confident regular boxes are eligible only inside the detail ROI', () => {
  const weaker = { ...body, score: 0.4 };
  assert.ok(needsSmallBodyConfirmation(weaker, true, detailRoi));
  assert.ok(!needsSmallBodyConfirmation(weaker, false, detailRoi));
  assert.ok(needsSmallBodyConfirmation(body, false, detailRoi));
  assert.ok(!needsSmallBodyConfirmation({ ...body, h: 64 }, true, detailRoi));
  assert.ok(!needsSmallBodyConfirmation({ ...body, x: detailRoi.cropX - 1 }, true, detailRoi));
});

test('regular blank searches keep their original clock and first 30 slots despite midpoint observations', () => {
  const frames = Array.from({ length: 350 }, (_, i) => ({
    t: i / 30, detectorMidpoint: i % 2 === 1, detections: i % 10 === 4 ? [body] : [],
  }));
  const isFiring = frames.map((_, i) => i > 3 && i !== 8);
  function searches(useOriginal) {
    let last = -Infinity;
    const observed = [];
    frames.forEach((f, i) => {
      const eligible = useOriginal
        ? i % 2 === 0 && isFiring[i] && observed.length < 30 && f.t - last >= 0.12
        : canSearchRegularFrame(f, isFiring[i], last, observed.length);
      if (eligible && !f.detections.some(d => d.label === 'enemy')) {
        observed.push(i);
        last = f.t;
      }
    });
    return observed;
  }
  const expected = searches(true);
  assert.equal(expected.length, 30);
  assert.deepEqual(searches(false), expected);
});

test('only remaining detail slots verify ordinary and midpoint observations, excluding search-only boxes', () => {
  const frames = Array.from({ length: 6 }, (_, i) => ({
    t: i / 30, detections: [body], detectorMidpoint: i % 2 === 1,
  }));
  frames[0].detailDetections = [body]; // The second scale supplied this sole detection.
  frames[1].detections = []; // An unobserved midpoint has nothing to cross-check.
  const keys = frames.map((_, i) => i);
  const crops = keys.map(() => ({ spec: centerCrop }));
  const isFiring = [true, true, true, true, true, false];
  const plan = remaining => selectDetectorConfirmations(frames, crops, keys, isFiring, remaining);
  assert.deepEqual(plan(30), [2, 3, 4]);
  assert.equal(plan(1).length, 1);
  assert.deepEqual(plan(0), []);
});

test('long regular windows keep the precise legacy floating-point thinning order', () => {
  const rows = Array.from({ length: 260 }, (_, i) => ({ t: i / 30 }));
  const crops = rows.map((_, i) => ({ cadence: i % 2 === 0 ? 'regular' : 'midpoint' }));
  const regular = rows.map((_, i) => i).filter(i => i % 2 === 0);
  const step = regular.length / 120;
  const oldIndices = Array.from({ length: 120 }, (_, k) => regular[Math.floor(k * step)]);
  const actual = selectDetectorKeyframes(rows, crops, {
    firingOnly: true, firingMode: 'hud', isFiring: rows.map(() => true),
    firingSpans: [{ sourceStart: 0, sourceEnd: rows.at(-1).t }],
  });
  assert.deepEqual(actual, oldIndices);
  assert.equal(actual[108], 232); // Reassociating k * (130 / 120) would select 234.
});

test('nested or partially overlapping enemies veto a pair on either scale; touching a neighbor is allowed', () => {
  const detailBody = { ...body, x: body.x + 1 };
  const nested = { ...body, y: body.y + 6, w: 12, h: 17 };
  const shifted = { ...body, x: body.x + 10, y: body.y + 15 };
  for (const rival of [nested, shifted]) {
    assert.deepEqual(confirmSmallBodyDetections([body], [detailBody, rival], true, detailRoi), [body]);
    assert.deepEqual(confirmSmallBodyDetections([body, rival], [detailBody], true, detailRoi), [body, rival]);
  }
  const neighbor = { ...body, x: body.x + body.w - 2 };
  assert.equal(confirmSmallBodyDetections([body], [detailBody, neighbor], true, detailRoi)[0].crossScaleConfirmed, true);
});

test('cached rechecking only revokes prior positives and cannot promote a single-scale search result', () => {
  const prior = { ...body, crossScaleConfirmed: true };
  const nested = { ...body, w: 9, h: 18 };
  assert.deepEqual(revalidateSmallBodyConfirmations([prior], [body, nested]), [body]);
  assert.deepEqual(revalidateSmallBodyConfirmations([prior], []), [body]);
  assert.deepEqual(revalidateSmallBodyConfirmations([prior], [body]), [prior]);
  assert.deepEqual(revalidateSmallBodyConfirmations([body], [body]), [body]);
  assert.equal(prior.crossScaleConfirmed, true);
});
