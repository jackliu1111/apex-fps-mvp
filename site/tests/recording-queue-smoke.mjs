import {readFile, readdir, stat, rename, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {helperLab, referenceFight, until} from './desktop-helper-harness.mjs';

const [site, executable] = process.argv.slice(2);
const lab = await helperLab(executable, site);
const videos = ['A.mp4','B.mp4','C.mp4'];
const as = 'http://127.0.0.1:8799';
const list = () => lab.request('recordings');
const path = id => join(lab.config + '.analysis', id + '.json');
const state = async (total, name) => {
  let prev;
  return until(async () => {
    const s = await list();
    const summary = s.jobs.map(j => [j.name, j.status, Math.floor(j.percent/25) * 25]).join(' ');
    if (summary !== prev) console.log(new Date().toISOString(), summary);
    prev = summary;
    if (s.error) throw new Error(s.error);
    for (const job of s.jobs) {
      if (['failed','unavailable'].includes(job.status)) throw new Error(job.name + ': ' + job.error);
    }
    return s.jobs.length === total && s.jobs.every(j => ['ready','empty'].includes(j.status)) &&
      (!name || s.jobs.some(j=>j.name===name)) && s;
  }, 300000, 250);
};
try {
  console.log('lab',lab.dir);
  const boot = await lab.start();
  const {watchRevision} = await list();
  for (const v of videos) await lab.add(v);
  const run = await state(3);
  const before = new Map();
  const get = (id, options) => lab.request('recordings/' + id + '/analysis?watchRevision=' + watchRevision, options);
  const act = (id, action, origin) => lab.request('recordings', {data:{id,watchRevision,action}, as:origin});
  for (const j of run.jobs) {
    assert(videos.includes(j.name));
    const [a,b] = await Promise.all([get(j.id), get(j.id,{as})]);
    assert.deepEqual(a,b);
    assert(a.waveform.length > 0 && a.waveform.length <= 2000 && a.gunshot.length === a.waveform.length);
    assert.equal(a.model, 'efficientsed');
    assert.equal(a.strategy, 'room-cut-v3');
    assert.equal(a.duration, 60);
    assert.equal(a.rawCandidates.length,j.count);
    assert(!JSON.stringify(a).includes(lab.watch));
    if (j.name === 'B.mp4') {
      assert.deepEqual(a.rawCandidates, [await referenceFight()]);
      assert.deepEqual(a.roomCandidates,a.rawCandidates);
    }
    const meta = await stat(path(j.id)), text = await readFile(path(j.id),'utf8');
    assert(meta.size <= 50000 && !text.includes(boot.token) && !/claimToken|memberToken|pass(word)?|selected|ignored/i.test(text));
    const stored = JSON.parse(text);
    assert.equal(stored.source.recordingId, j.id);
    console.log(j.name,j.status,j.id,'bytes',meta.size,'buckets',a.waveform.length,'candidates',a.rawCandidates,a.roomCandidates);
    before.set(j.id, meta.mtimeMs);
  }
  const mp4 = (await readdir(lab.dir,{recursive:true})).filter(f => f.endsWith('.mp4')).sort();
  assert.deepEqual(mp4, videos.map(v=>join('Recordings',v)));
  console.log('only inputs present',mp4);
  await lab.start();
  const restart = await list();
  assert.deepEqual(restart.jobs,run.jobs);
  for (const j of run.jobs) {
    const both = await Promise.all([act(j.id,'analyze'),act(j.id,'analyze',as)]);
    for (const s of both) assert.deepEqual(s.jobs,restart.jobs);
    assert.equal((await stat(path(j.id))).mtimeMs,before.get(j.id));
  }
  console.log('restart and concurrent requests preserved all analysis files');
  const {id}=run.jobs.find(j=>j.name==='B.mp4');
  await writeFile(path(id),'{');
  await get(id,{status:409});
  assert.equal((await list()).jobs.find(j=>j.id===id).status,'failed');
  await act(id, 'retry', as);
  await state(3);
  assert.equal((await get(id)).rawCandidates.length,1);
  await rename(join(lab.watch,'B.mp4'),join(lab.dir,'moved.mp4'));
  await get(id,{status:409,as});
  assert.equal((await list()).jobs.find(j=>j.id===id).status,'unavailable');
  console.log('corrupt record, individual retry and removed source PASS');
} finally { await lab.stop(); }
