import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRelativeTrajectory } from '../../../site/aim-review-trajectory.mjs';
import { computeErrorCurveScale } from '../../../site/aim-review-charts.mjs';

function observation(t, trackId = 1, overrides = {}) {
  return { t, target: { trackId }, inGate: true, errNorm: [-1.4, 0.75], ...overrides };
}

test('trajectory uses replay timestamps and signed target-relative offsets', () => {
  const data = buildRelativeTrajectory([
    observation(0), observation(0.04, 1, { targetSource: 'propagated' }), observation(0.09),
    observation(0.1, 1, { inGate: false }),
  ], 25);
  assert.deepEqual(data.points[0], { x: -1.4, y: 0.75, time: 0, track: 1, estimated: false, connected: false });
  assert.ok(data.points[1].connected && data.points[1].estimated);
  assert.ok(data.points[2].connected && !data.points[2].estimated);
  assert.equal(data.points[3], null);
  assert.equal(data.duration, 0.1);
  assert.equal(data.extent, 2);
});

test('trajectory breaks at missing targets, evidence gates, track switches, unknown identities and time gaps', () => {
  const frames = [observation(0),
    observation(0.04, 1, { target: null }), observation(0.08),
    observation(0.12, 1, { inGate: false }), observation(0.16),
    observation(0.2, 2), observation(0.24, null), observation(0.28, null),
    observation(0.32, 2), observation(0.8, 2), observation(0.84, 2)];
  assert.deepEqual(buildRelativeTrajectory(frames, 25).points.map(p => p?.connected),
    [false, undefined, false, undefined, false, false, false, false, false, false, true]);
});

test('visible confirmed tracks keep true distant offsets independently of the scoring gate', () => {
  const data = buildRelativeTrajectory([
    observation(0),
    observation(0.04, 1, {
      inGate: false, target: { trackId: 1, supported: true }, errNorm: [-32.5, 18.375],
    }),
    observation(0.08, 1, { inGate: true, target: { trackId: 1, supported: false } }),
  ], 25);
  assert.deepEqual(data.points[1], {
    x: -32.5, y: 18.375, time: 0.04, track: 1, estimated: false, connected: true,
  });
  assert.equal(data.extent, 33);
  assert.equal(data.points[2], null);
});

test('displayExtent caps extreme distant outliers while keeping exact extent and normal combat unclipped', () => {
  const combat = [
    ...Array.from({ length: 10 }, (_, k) => observation(k * 0.04, 1, { errNorm: [1.1, -0.8] })),
    observation(0.4, 1, { inGate: false, target: { trackId: 1, supported: true }, errNorm: [24, -15] }),
  ];
  const data = buildRelativeTrajectory(combat, 25);
  assert.equal(data.extent, 24);
  assert.equal(data.displayExtent, 2);

  const normal = buildRelativeTrajectory([observation(0, 1, { errNorm: [3.2, -1.5] })], 25);
  assert.equal(normal.extent, 4);
  assert.equal(normal.displayExtent, 4);
});

test('computeErrorCurveScale keeps combat range unclipped and caps distant-target outliers', () => {
  assert.deepEqual(computeErrorCurveScale([null, null]), { maxV: 4, clipped: false });
  assert.deepEqual(computeErrorCurveScale([0.4, 1.2, 2.7, 5.1]), { maxV: 5.5, clipped: false });
  assert.deepEqual(
    computeErrorCurveScale([0.5, 0.8, 1.1, 1.2, 1.4, 1.5, 1.6, 1.8, 2.0, 2.1, 22.5]),
    { maxV: 4, clipped: true },
  );
  assert.deepEqual(
    computeErrorCurveScale([12, 15, 18, 20]),
    { maxV: 8, clipped: true },
  );
});
