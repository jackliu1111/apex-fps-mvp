// node site/tests/recording-duration-smoke.mjs /path/to/helper
import assert from 'node:assert/strict';
import {copyFile, readdir} from 'node:fs/promises';
import {join} from 'node:path';
import * as MB from '../assets/vendor/mediabunny.mjs';
import {createLocalHelperClient} from '../local-helper-client.mjs';
import {createRecordingDurations} from '../recording-duration.mjs';
import {helperLab, until} from './desktop-helper-harness.mjs';

const origin = 'http://127.0.0.1:8793';
const fixtures = ['A.mp4', 'B.mp4', 'C.mp4'];
const lab = await helperLab(process.argv[2], origin, fixtures);
const reads = [], writes = [];
const client = createLocalHelperClient({storage: null, async fetchImpl(url, init) {
  if (init.method !== 'GET') writes.push(new URL(url).pathname);
  const res = await fetch(url, {...init, headers: {...init.headers, Origin: origin}});
  if (init.headers.Range) reads.push({
    id: new URL(url).pathname.split('/').at(-2), status: res.status,
    range: res.headers.get('Content-Range'), bytes: Number(res.headers.get('Content-Length')),
  });
  return res;
}});
const {recordings} = client;
let changes = 0;
const durations = createRecordingDurations({MB, recordings, onChange: () => changes++});
try {
  for (let n = 0; n < 6; n++) await lab.add(fixtures[n % fixtures.length], 'extra' + n + '.mp4');
  await copyFile(new URL('../demo-apex-clip.mp4', import.meta.url), join(lab.watch, 'demo-apex-clip.mp4'));
  assert.equal((await client.connect(await lab.start())).status, 'connected');
  const snapshot = await recordings.list();
  const {jobs, watchRevision} = snapshot;
  assert.equal(jobs.length, 10);
  assert(jobs.every(job => job.status === 'unanalyzed' && !job.duration));
  durations.update(snapshot);
  await until(() => changes === jobs.length, 10_000);
  for (const job of jobs) {
    const seconds = durations.get(job, watchRevision);
    const responses = reads.filter(read => read.id === job.id);
    const bytes = responses.reduce((sum, read) => sum + read.bytes, 0);
    console.log(job.name, seconds, 'seconds,', bytes, 'of', job.size, 'bytes', responses);
    assert.equal(seconds, job.name === 'demo-apex-clip.mp4' ? 14.1 : 60);
    assert(responses.every(read => read.status === 206));
    assert(bytes > 0 && bytes <= 32 * 1024 && bytes < job.size);
  }
  assert.deepEqual((await recordings.list()).jobs, jobs);
  assert.deepEqual(writes, []);
  assert.deepEqual(await readdir(lab.output), []);
  console.log('PASS unchanged history, no exports');
} finally {
  durations.dispose();
  await lab.stop();
}
