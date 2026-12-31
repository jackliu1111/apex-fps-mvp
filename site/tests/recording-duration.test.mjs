import assert from 'node:assert/strict';
import {openAsBlob} from 'node:fs';
import test from 'node:test';
import {setImmediate} from 'node:timers/promises';
import * as MB from '../assets/vendor/mediabunny.mjs';
import {createRecordingDurations} from '../recording-duration.mjs';
import {sample, until} from './desktop-helper-harness.mjs';

const b = await openAsBlob(sample('B.mp4'));
const demo = await openAsBlob(new URL('../demo-apex-clip.mp4', import.meta.url));
const history = {id: 'match', status: 'unanalyzed', size: b.size, modTimeMs: 200};
const snapshot = (...jobs) => ({available: true, enabled: true, watchRevision: 1, jobs});

function setup(t, read) {
  const requests = [];
  let changes = 0;
  const recordings = {
    file(job, revision, {signal}) {
      return {
        size: job.size,
        slice(start, end) {
          return {arrayBuffer() {
            const request = {job, revision, signal, start, end};
            requests.push(request);
            return read(request, requests.length);
          }};
        },
      };
    },
  };
  const queue = createRecordingDurations({MB, recordings, onChange: () => changes++});
  t.after(() => queue.dispose());
  return {queue, requests, changes: () => changes, waitFor: n => until(() => changes === n, 2000, 5)};
}

test('recent history and live jobs share serial metadata reads across progress updates', async t => {
  const gate = Promise.withResolvers();
  const {queue, requests, waitFor} = setup(t, async ({start, end}, count) => {
    if (count === 1) await gate.promise;
    return b.slice(start, end).arrayBuffer();
  });
  const jobs = Array.from({length: 10}, (_, n) => ({...history, id: 'match-' + n}));
  jobs.push({...history, id: 'waiting', status: 'queued'}, {...history, id: 'current', status: 'analyzing'});
  queue.update(snapshot(...jobs));
  await until(() => requests.length, 2000, 5);
  queue.update(snapshot(...jobs.map(job => ({...job, percent: 20}))));
  await setImmediate();
  assert.equal(requests.length, 1);
  gate.resolve();
  await waitFor(jobs.length);
  for (const job of jobs) {
    assert.equal(queue.get(job, 1), 60);
    assert.equal(queue.get(job, 2), undefined);
    assert.equal(queue.get({...job, modTimeMs: 201}, 1), undefined);
    assert.equal(queue.get({...job, size: job.size + 1}, 1), undefined);
    assert.equal(queue.get({...job, status: 'unavailable'}, 1), undefined);
    assert.equal(queue.get({...job, duration: 60.25, status: 'ready'}, 1), 60.25);
  }
  queue.update(snapshot(...jobs.map(job => ({...job, status: 'analyzing'}))));
  await setImmediate();
  assert.equal(requests.length, jobs.length);
  assert(requests.every(({start, end}) => start === 0 && end <= 32 * 1024));
});

for (const replacement of ['watchRevision', 'modTimeMs', 'id']) {
  test('ignore late bytes after a change to ' + replacement, async t => {
    const gate = Promise.withResolvers();
    const {queue, requests, changes, waitFor} = setup(t, async ({start, end}, count) => {
      if (count === 1) await gate.promise;
      return b.slice(start, end).arrayBuffer();
    });
    const next = {...history}, changed = snapshot(next);
    if (replacement === 'watchRevision') changed.watchRevision = 2;
    else next[replacement] = replacement === 'id' ? 'other' : 201;
    queue.update(snapshot(history));
    await until(() => requests.length, 2000, 5);
    queue.update(changed);
    assert(requests[0].signal.aborted);
    gate.resolve();
    await waitFor(1);
    assert.equal(queue.get(history, 1), undefined);
    assert.equal(queue.get(next, changed.watchRevision), 60);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].revision, changed.watchRevision);
    assert.equal(changes(), 1);
  });
}

test('unavailable folder, a completed job and disposal stop pending work', async t => {
  const {queue, requests, changes} = setup(t, ({signal}) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), {once: true});
  }));
  const pending = snapshot(history, {...history, id: 'later'});
  const ready = {...history, status: 'ready', duration: 60};
  for (const next of [{...pending, available: false}, {...pending, enabled: false}, snapshot(ready), null]) {
    const prior = requests.length;
    queue.update(pending);
    await until(() => requests.length > prior, 2000, 5);
    if (next) queue.update(next);
    else queue.dispose();
    assert(requests.at(-1).signal.aborted);
  }
  queue.update(pending);
  await setImmediate();
  assert.equal(requests.length, 4);
  assert.equal(changes(), 0);
  assert.equal(queue.get(history, 1), undefined);
});

test('invalid and revoked files stay blank without starving the next file or retrying on render', async t => {
  const {queue, requests, waitFor} = setup(t, ({job, start, end}) => {
    if (job.id === 'missing') throw new Error('原录像不可用');
    if (job.id === 'damaged') return b.slice(100, 100 + end - start).arrayBuffer();
    if (job.id === 'truncated') return b.slice(start, end).arrayBuffer();
    return demo.slice(start, end).arrayBuffer();
  });
  const known = {...history, id: 'known', duration: 12};
  const skip = ['pending', 'failed', 'unavailable'].map(status => ({...history, id: status, status}));
  const damaged = {...history, id: 'damaged'}, missing = {...history, id: 'missing'};
  const truncated = {...history, id: 'truncated', size: 12000};
  const actual = {...history, id: 'demo', size: demo.size, status: 'queued'};
  const data = snapshot(known, ...skip, damaged, missing, truncated, actual);
  queue.update(data);
  await waitFor(1);
  assert.equal(queue.get(actual, 1), 14.1);
  assert.equal(queue.get(known, 1), 12);
  for (const job of [...skip, damaged, missing, truncated]) assert.equal(queue.get(job, 1), undefined);
  queue.update(data);
  await setImmediate();
  assert.deepEqual(requests.map(({job}) => job.id).sort(), ['damaged', 'demo', 'missing', 'truncated']);
});
