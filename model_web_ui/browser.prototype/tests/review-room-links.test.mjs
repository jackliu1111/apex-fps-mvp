import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewRoomUrl } from '../../../site/review-room-links.mjs';
import { batchSummary, hasSavedClips } from '../../../site/task-feedback.mjs';

test('public site links carry only the review room action, independent of the site hostname', () => {
  const origin = 'https://review.fpslocalcut.top/';
  for (const hostname of ['www.fpslocalcut.top', 'localhost.example.com', '127.0.0.1.example.com']) {
    assert.equal(reviewRoomUrl(hostname, 'create'), origin);
    assert.equal(reviewRoomUrl(hostname, 'join'), origin + '?join=1');
  }
});

test('local previews point to the loopback room, including direct join', () => {
  for (const hostname of ['127.0.0.1', 'localhost', '[::1]']) {
    assert.equal(reviewRoomUrl(hostname, 'create'), 'http://127.0.0.1:18811/');
    assert.equal(reviewRoomUrl(hostname, 'join'), 'http://127.0.0.1:18811/?join=1');
  }
});

test('the team review prompt requires a saved file, regardless of batch status', () => {
  assert.equal(hasSavedClips([]), false);
  assert.equal(hasSavedClips([
    { status: 'running', progress: 1 },
    { status: 'completed', outputs: [{ available: true, saved: false }] }
  ]), false);
  assert.equal(hasSavedClips([
    { status: 'queued', outputs: [] },
    { status: 'cancelled', outputs: [{ saved: true, available: false }] }
  ]), true);
});

test('English export summaries distinguish missing outcomes from partial saves', () => {
  const batch = { clips: [{}, {}] };
  assert.match(batchSummary(batch, 'en').text, /details unavailable/);
  batch.clipResults = [{ status: 'completed' }, { status: 'failed' }];
  assert.equal(batchSummary(batch, 'en').text, 'Completed 1 / 2 · 1 failed');
});
