import assert from 'node:assert/strict';
import test from 'node:test';
import { buildAimReviewAnalysis, hasAimVisualEvidence } from '../../../site/aim-review-engine.mjs';
import { createAimPickController } from '../../../site/aim-review-pick.mjs';

const enemy = (x, score = 0.88) => ({ label: 'enemy', x, y: 320, w: 28, h: 70, score });

function analyze(detections, manualTarget, options = {}) {
  return buildAimReviewAnalysis({
    width: 1280, height: 720, fps: 30, firingOnly: false,
    rawFrames: detections.map((boxes, i) => ({ t: i / 30, detections: boxes, dgX: 0, dgY: 0, gunScore: 0 })),
    manualTarget, ...options,
  });
}

test('a pick between keyframes follows the selected alternative in both directions; clearing restores automatic selection', () => {
  const detections = Array.from({ length: 9 }, (_, i) => i % 2 ? null : [enemy(628), enemy(676 + i)]);
  const auto = analyze(detections, null);
  const picked = analyze(detections, { frame: 3, point: [690, 344] });
  assert.ok(auto.frames[3].targetBox[0] < 650);
  assert.ok(picked.frames.every(f => f.target && f.targetBox[0] >= 676 && f.inGate));
  assert.equal(picked.frames[3].targetSource, 'propagated');
  assert.deepEqual(analyze(detections, null), auto);
});

test('a point outside observations, a teammate, and overlapping seeds remain point-only', () => {
  const selections = [
    [[enemy(600)], [640, 350]],
    [[{ ...enemy(600), label: 'mate' }], [609, 350]],
    [[enemy(600), enemy(605)], [609, 350]],
  ];
  for (const [candidates, point] of selections) {
    const data = analyze([candidates, candidates, candidates], { frame: 1, point });
    assert.deepEqual(data.meta.manualTarget.point, point);
    assert.equal(data.summary.gatedFrames, 0);
    assert.ok(data.frames.every(f => !f.target));
  }
});

test('a reliably observed target far from the crosshair stays visible without contributing to aim scores', () => {
  const observations = [[enemy(810)], null, [enemy(812)], [], [enemy(817)]];
  for (const selection of [null, { frame: 1, point: [822, 345] }]) {
    const data = analyze(observations, selection);
    assert.ok(data.frames.slice(0, 3).every(f => f.target.supported && hasAimVisualEvidence(f)));
    assert.ok(data.frames.slice(0, 3).every(f => f.state === 'off_gate' && !f.inGate));
    assert.equal(data.summary.gatedFrames, 0);
    assert.deepEqual(data.missSegments, []);
  }
  assert.equal(hasAimVisualEvidence({ target: {}, inGate: true }), true);
  assert.equal(hasAimVisualEvidence({ target: { supported: false }, inGate: true }), false);
  assert.equal(hasAimVisualEvidence({ target: null, inGate: true }), false);
});

test('no reconnection after empty detector frames, ambiguous crossings or long gaps', () => {
  for (const interruption of [[], [enemy(602), enemy(607)]]) {
    const data = analyze([[enemy(600)], null, [enemy(602)], interruption, [enemy(604)], [enemy(606)]], { frame: 0, point: [610, 345] });
    assert.ok(data.frames[2].inGate);
    assert.ok(data.frames.slice(3).every(f => !f.target));
  }
  const long = analyze([[enemy(600)], ...Array(8).fill(null), [enemy(602)]], { frame: 0, point: [608, 345] });
  assert.ok(long.frames[0].target);
  assert.equal(long.summary.gatedFrames, 0);
  assert.ok(long.frames.slice(1).every(f => !f.target));
});

test('automatic evidence stops across an evaluated detector miss and resumes after an independent pair', () => {
  const body = [enemy(628)];
  const coverage = mid => {
    const analysis = analyze([body, null, body, mid, body, null, body], null);
    return [analysis.frames.map(hasAimVisualEvidence), analysis.frames.map(f => f.inGate)];
  };
  const continuous = Array(7).fill(true);
  assert.deepEqual(coverage(null), [continuous, continuous]);
  const interrupted = [true, true, true, false, true, true, true];
  for (const miss of [[], [{ ...enemy(628), label: 'mate' }], [enemy(1000)]]) {
    assert.deepEqual(coverage(miss), [interrupted, interrupted]);
  }
  const isolated = analyze([body, null, [], null, body], null);
  assert.ok(isolated.frames.every(f => !hasAimVisualEvidence(f) && !f.inGate));
});

test('ambiguous reverse association and weapon swaps stop a selection', () => {
  const parallel = analyze([[enemy(600), enemy(614)], [enemy(607)]], { frame: 0, point: [604, 340] });
  assert.ok(!parallel.frames[1].target);
  const rawFrames = Array.from({ length: 6 }, (_, i) => ({
    t: i / 30, detections: [enemy(600)], weaponSwap: i === 3, gunScore: 0,
  }));
  const result = analyze([], { frame: 1, point: [608, 345] }, { rawFrames });
  assert.ok(result.frames[2].inGate);
  assert.ok(result.frames.slice(3).every(f => !f.target));
});

test('manual selection does not produce assessments outside an active firing filter', () => {
  const rawFrames = Array.from({ length: 50 }, (_, i) => ({
    t: i / 30, detections: [enemy(610)], gunScore: i >= 12 && i <= 25 ? 0.99 : 0, hasAudioScore: true,
  }));
  const input = { rawFrames, firingOnly: true };
  const result = analyze([], { frame: 1, point: [620, 345] }, input);
  assert.ok(result.frames.some(f => f.firing && f.target));
  assert.ok(result.frames.every(f => f.firing || (!f.target && !f.inGate)));
  assert.equal(result.meta.manualTarget.frame, 1);
});

test('picker maps displayed CSS pixels to the analysis frame and drops stale clicks across seeks or sessions', () => {
  function element() {
    return {
      dataset: {}, attributes: {}, listeners: {},
      setAttribute(key, value) { this.attributes[key] = value; },
      addEventListener(name, cb) { this.listeners[name] = cb; },
      click(e = {}) { this.listeners.click(e); },
    };
  }
  const button = element(), clear = element(), status = element(), stage = element();
  stage.getBoundingClientRect = () => ({ left: 20, top: 10, width: 640, height: 360 });
  const els = { '[data-aim-pick]': button, '[data-aim-pick-clear]': clear, '[data-aim-pick-status]': status };
  let frame = 1, assisted = true, changes = 0;
  const session = { analysis: analyze([[], [], []], null) };
  const pick = createAimPickController({ root: { querySelector: k => els[k] }, stageCanvas: stage,
    getSession: () => session, getFrame: () => frame, canPick: () => assisted,
    pause() {}, redraw() {}, onChange() { changes++; }, t: k => k });
  pick.paint(null, frame, 640, 360, true);
  button.click();
  frame = 2;
  stage.click({ clientX: 340, clientY: 190 });
  assert.equal(changes, 0);
  pick.paint(null, frame, 640, 360, true);
  stage.click({ clientX: 340, clientY: 190 });
  assert.deepEqual(pick.selection, { frame: 2, point: [640, 360] });
  clear.click();
  assert.equal(changes, 2);
  button.click();
  pick.reset();
  stage.click({ clientX: 100, clientY: 50 });
  assert.equal(changes, 2);
  assisted = false;
  button.click();
  assert.equal(pick.armed, false);
});
