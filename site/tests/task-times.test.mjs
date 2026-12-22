import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTaskTimes } from '../task-feedback.mjs';

test('analysis and export timers survive progress, freeze independently and reset on retry', () => {
  const times = createTaskTimes();
  const analysis = { id: 'record', active: true };
  const batch = { id: 'batch', active: false };
  assert.equal(times.sync([analysis, batch], 100), true);
  assert.equal(times.seconds('batch', 500), null);
  batch.active = true;
  times.sync([batch, analysis], 1100);
  assert.equal(times.seconds('record', 2100), 2);
  assert.equal(times.seconds('batch', 2100), 1);
  analysis.active = false;
  assert.equal(times.sync([batch, analysis], 3100), true);
  batch.active = false;
  assert.equal(times.sync([batch, analysis], 4200), false);
  assert.equal(times.seconds('record', 6100), 3);
  assert.equal(times.seconds('batch', 6100), 3.1);
  analysis.active = true;
  times.sync([analysis], 7000);
  assert.equal(times.seconds('record', 7250), 0.25);
  assert.equal(times.seconds('batch', 7250), null);
});
