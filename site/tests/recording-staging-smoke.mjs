import {chromium} from 'playwright-core';
import {readFile, readdir, rename} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {helperLab, sample} from './desktop-helper-harness.mjs';

const [site, executable] = process.argv.slice(2);
const lab = await helperLab(executable, site, ['B.mp4']);
console.log('lab', lab.dir);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const source = await readFile(sample('B.mp4'));
const stageFiles = async () => (await readdir(lab.config + '.staging')).filter(v => v.endsWith('.mp4'));
const chrome = await chromium.launch({channel: 'chrome', timeout: 90000});
try {
  const page = await chrome.newPage();
  const writes = [], cuts = [];
  page.on('request', req => {
    const u = new URL(req.url());
    if (u.pathname.includes('/staging/writes') && req.method() === 'PUT') writes.push(u.pathname);
    if (u.pathname === '/local-api/staging/writes') cuts.push(req.postDataJSON().scope);
  });
  const boot = await lab.start();
  await page.goto(site, {waitUntil:'domcontentloaded'});
  const first = await page.evaluate(async boot => {
    const MB = await import('/assets/vendor/mediabunny.mjs');
    const {createLocalHelperClient} = await import('/local-helper-client.mjs');
    const {prepareRecordingClip} = await import('/recording-output.mjs');
    const {analyzeRecording} = await import('/recording-analysis.mjs');
    const client = createLocalHelperClient({storage: null});
    await client.connect(boot);
    const recordings = client.recordings;
    const {jobs:[job], watchRevision} = await recordings.list();
    const analysis = await analyzeRecording({MB, file: recordings.file(job, watchRevision)});
    const clip = analysis.rawCandidates[0];
    globalThis.prepare = scope => prepareRecordingClip({MB, recordings, job, watchRevision, analysis, clip, scope});
    return prepare('staging');
  }, boot);
  console.log(chrome.version(), 'actual browser cut', first);
  assert(!first.saved && !first.reused && first.exportMode === 'copy');
  assert.deepEqual(first.requestedRange,{start:11.84, end:33.84});
  assert(Math.abs(first.actualRange.start - 8.32) < .001 && Math.abs(first.actualRange.end - 33.9) < .001);
  assert.equal(first.size, 274636);
  assert.equal((await readdir(lab.output)).length, 0);
  const staged = await stageFiles();
  assert.equal(staged.length, 1);
  const bytes = await readFile(join(lab.config + '.staging', staged[0]));
  const chunks = writes.length;
  assert(chunks > 0);
  const hit = await page.evaluate(() => prepare('staging'));
  assert.equal(hit.id, first.id);
  assert(hit.reused && !hit.saved);
  const saved = await page.evaluate(() => prepare('saved'));
  console.log('saved from staging', saved);
  assert(saved.reused && saved.saved && saved.id !== first.id);
  const path = join(lab.output, saved.name);
  assert.deepEqual(await readFile(path), bytes);
  const preferred = await page.evaluate(() => prepare('staging'));
  assert.equal(preferred.id, saved.id);
  assert.equal(writes.length, chunks);
  assert.deepEqual(cuts, ['staging']);
  await lab.request('cache/idle', {method:'DELETE'});
  assert.deepEqual(await stageFiles(), []);
  assert.deepEqual(await readFile(path), bytes);
  assert.deepEqual(await readFile(join(lab.watch, 'B.mp4')), source);
  await lab.start();
  const key = {recordingId:saved.recordingId, watchRevision:saved.watchRevision,
    requestedRange:saved.requestedRange, trackIndex:saved.trackIndex, exportMode:'auto'};
  const lookup = () => lab.request('staging/lookup', {data:key});
  assert.equal((await lookup()).artifact.id, saved.id);
  await rename(join(lab.watch,'B.mp4'), join(lab.dir,'removed.mp4'));
  await lab.request('staging/lookup', {data:key, status:410});
  assert.deepEqual(await readFile(path), bytes);
  console.log('one real cut, saved priority, restart, cleanup, source invalidation PASS', path, sha(bytes));
} finally {
  await lab.stop();
  await chrome.close();
}
