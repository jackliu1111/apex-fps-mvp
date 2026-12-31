// Real MP4 input, real loopback range reads, no browser or file system mocks.
import {chromium} from 'playwright-core';
import {readFile, readdir, copyFile} from 'node:fs/promises';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {helperLab, sample} from './desktop-helper-harness.mjs';

const [site, executable] = process.argv.slice(2);
const lab = await helperLab(executable, site, ['B.mp4']);
const src = await readFile(sample('B.mp4'));
const browser = await chromium.launch({channel:'chrome', timeout:150_000});
console.log(browser.version(), lab.dir);
try {
  const boot = await lab.start();
  const page = await browser.newPage();
  await page.goto(site, {waitUntil:'domcontentloaded',timeout:90000});
  const key = await page.evaluate(async boot => {
    const MB = await import('/assets/vendor/mediabunny.mjs');
    const {createLocalHelperClient} = await import('/local-helper-client.mjs');
    const {prepareRecordingClip} = await import('/recording-output.mjs');
    const {analyzeRecording} = await import('/recording-analysis.mjs');
    const client = createLocalHelperClient({storage:null});
    await client.connect(boot);
    const recordings = client.recordings;
    const {watchRevision,jobs:[job]} = await recordings.list();
    const analysis = await analyzeRecording({MB,file:recordings.file(job,watchRevision)});
    globalThis.cut = (clip, scope) => prepareRecordingClip({MB,recordings,job,watchRevision,analysis,clip,scope});
    return {recordingId:job.id,watchRevision,trackIndex:analysis.outputAudioTrackIndex};
  },boot);
  const clip = {start:0.1,end:59.999};
  const fallback = await page.evaluate(c => cut(c,'saved'),clip);
  console.log('fallback', fallback.exportMode, fallback.fallbackReason, fallback.requestedRange, fallback.actualRange, fallback.measuredDuration, fallback.size);
  assert.equal(fallback.exportMode,'transcode');
  assert.match(fallback.fallbackReason,/关键帧/);
  assert.deepEqual(fallback.actualRange,clip);
  assert(fallback.saved && Math.abs(fallback.measuredDuration-59.899)<0.2);
  const attempt = async (name, scope, requestedRange) => {
    const {id} = await lab.request('staging/writes',{data:{...key,name,scope,exportMode:'copy',requestedRange},status:201});
    const response = await fetch('http://'+boot.addr+'/local-api/staging/writes/'+id+'?offset=0',{
      method:'PUT',headers:{Origin:new URL(site).origin,'X-Helper-Token':boot.token,'Content-Type':'application/octet-stream'},body:src,
    });
    assert.equal(response.status,200);
    return id;
  };
  const conflict = 'same.mp4';
  const id = await attempt(conflict,'saved',{start:3,end:12});
  await copyFile(sample('A.mp4'),join(lab.output,conflict));
  const commit = (id, end, status) => lab.request('staging/writes/'+id+'/commit',{
    data:{size:src.length,width:320,height:180,actualRange:{start:0,end}},status});
  await commit(id,60,409);
  assert.deepEqual(await readFile(join(lab.output,conflict)),await readFile(sample('A.mp4')));
  const {saved} = await lab.request('staging/deliveries');
  assert.deepEqual(saved.map(f=>f.id),[fallback.id]);
  console.log('commit failure did not overwrite a competing file or leave a receipt');
  // Invalid metadata, authentic 60-second B.mp4. A cache hit must still pass playback duration checks.
  const shorter = {start:1,end:4};
  const wrong = await attempt('mismatch.mp4','staging',shorter);
  await commit(wrong,5,200);
  await assert.rejects(page.evaluate(c=>cut(c,'saved'),shorter),/时长校验失败/);
  assert.equal((await readdir(lab.output)).length,2);
  console.log('PASS mismatched duration refused, no false save');
} finally {
  await browser.close();
  await lab.stop();
}
