// node site/tests/recording-workspace-smoke.mjs http://127.0.0.1:8793 /path/to/helper
import assert from 'node:assert/strict';
import {readdir, stat} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {chromium} from 'playwright-core';
import {formatTime} from '../media-time.mjs';
import {assertSingleSidedWave, helperLab, referenceFight} from './desktop-helper-harness.mjs';

const [site, executable] = process.argv.slice(2);
const expected = await referenceFight();
const lab = await helperLab(executable, site, ['A.mp4', 'B.mp4', 'C.mp4']);
const browser = await chromium.launch({channel: 'chrome', timeout: 90_000});
console.log(browser.version(), 'lab', lab.dir);
try {
  const {addr} = await lab.start();
  const list = () => lab.request('recordings');
  const initial = await list();
  assert.equal(initial.jobs.length, 3);
  assert(initial.jobs.every(job => job.status === 'unanalyzed'));
  const {id} = initial.jobs.find(job => job.name === 'B.mp4');
  const page = await browser.newPage({viewport: {width: 1280, height: 780}});
  page.setDefaultTimeout(45_000);
  const requests = [], errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', req => {
    const path = new URL(req.url()).pathname;
    if (path.startsWith('/local-api/') || path.endsWith('.onnx')) requests.push(req.method() + ' ' + path);
  });
  const action = name => page.locator('.recording-workspace [data-action="' + name + '"]');
  const row = name => page.locator('.rw-open').filter({hasText: name});
  const edge = page.getByRole('textbox', {name: '选片起点'});
  const play = page.locator('.rw-play:enabled');
  const picture = name => page.screenshot({path: join(lab.dir, name + '.png')});
  await page.goto(site + '/?helper=' + addr + '&recording=' + id);
  await play.waitFor({timeout: 240_000});
  const path = join(lab.config + '.analysis', id + '.json');
  const before = await stat(path);
  assert.equal(await edge.inputValue(), formatTime(expected.start, 2));
  assert.equal((await list()).jobs.find(job => job.name === 'A.mp4').status, 'unanalyzed');
  assert.deepEqual(await readdir(lab.output), []);
  for (const history of ['A.mp4', 'C.mp4']) {
    await row(history).locator('.rw-length').filter({hasText: '01:00'}).waitFor();
    assert.equal((await list()).jobs.find(job => job.name === history).status, 'unanalyzed');
  }
  assert.equal(requests.filter(item => item === 'POST /local-api/recordings').length, 1);
  console.log('A/C history durations visible with only B analyzed');
  await picture('ready');
  await assertSingleSidedWave(page);
  await play.click();
  await page.waitForFunction(() => document.querySelector('.rw-now').textContent.startsWith('00:12'));
  await play.click();
  await action('select').click();
  assert.equal(await action('select').getAttribute('aria-pressed'), 'false');
  assert.equal(await action('ignore').innerText(), '忽略');
  assert(await action('save').isDisabled());
  assert(await page.locator('.rw-segment.unchecked').isVisible());
  await action('ignore').click();
  assert.equal(await action('ignore').innerText(), '恢复');
  await action('ignore').click();
  assert.equal(await action('select').getAttribute('aria-pressed'), 'true');
  for (let step = 0; step < 3; step++) await action('in').click();
  await page.locator('[data-wave-canvas][data-resolution="detail"]').waitFor();
  await assertSingleSidedWave(page);
  await edge.press('ArrowUp');
  assert.equal(await edge.inputValue(), formatTime(expected.start + 0.01, 2));
  await edge.press('Enter');
  const handle = await page.locator('[data-handle=start]').boundingBox();
  await page.mouse.move(handle.x + handle.width / 2, handle.y + 25);
  await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2 + 25, handle.y + 25, {steps: 8});
  await page.mouse.up();
  const adjusted = await edge.inputValue();
  assert.notEqual(adjusted, formatTime(expected.start + 0.01, 2));
  await picture('zoomed');
  await row('C.mp4').click();
  await play.waitFor({timeout: 240_000});
  assert.equal(await action('select').isVisible(), false);
  assert.equal(await page.locator('.rw-phase').innerText(), '无候选片段');
  await play.click();
  await page.locator('.rw-stage[data-playing=true]').waitFor();
  await row('B.mp4').click();
  await play.waitFor();
  assert.equal(await edge.inputValue(), adjusted);
  assert.equal((await stat(path)).mtimeMs, before.mtimeMs);
  assert.deepEqual(await readdir(lab.output), []);
  assert.equal(requests.filter(item => item === 'POST /local-api/recordings').length, 2);
  assert.equal(requests.some(item => item.endsWith('.onnx')), false);
  console.log('B deep link, empty C playback, keep, ignore, zoom, keyboard, drag, no reanalysis PASS', adjusted);
  await action('save').click();
  await page.locator('.rw-badge').filter({hasText: '已保存'}).waitFor();
  await picture('saved');
  const {saved} = await lab.request('staging/deliveries?recordingId=' + id);
  assert.equal(saved.length, 1);
  const [out] = saved;
  assert.deepEqual(await readdir(lab.output), [out.name]);
  assert.equal(out.requestedRange.start, Number(adjusted.split(':').at(-1)));
  assert.equal(out.requestedRange.end, expected.end);
  assert(out.actualRange.start <= out.requestedRange.start && out.actualRange.end >= out.requestedRange.end);
  assert.equal(requests.filter(item => item === 'POST /local-api/staging/writes').length, 1);
  await page.reload();
  await play.waitFor();
  assert.equal(await edge.inputValue(), formatTime(expected.start, 2));
  await edge.fill(adjusted);
  await edge.press('Enter');
  await page.locator('.rw-badge').filter({hasText: '已保存'}).waitFor();
  assert(await action('save').isDisabled());
  const movie = await browser.newPage();
  await movie.goto(pathToFileURL(join(lab.output, out.name)).href);
  await movie.locator('video').evaluate(async video => {
    video.muted = true;
    await video.play();
  });
  await movie.waitForFunction(() => document.querySelector('video')?.currentTime > 0.5);
  const decoded = await movie.locator('video').evaluate(video => ({
    duration: video.duration, frames: video.getVideoPlaybackQuality().totalVideoFrames,
    audioBytes: video.webkitAudioDecodedByteCount, error: video.error?.message,
  }));
  assert(decoded.frames > 1 && decoded.audioBytes > 0 && !decoded.error);
  assert(Math.abs(decoded.duration - (out.actualRange.end - out.actualRange.start)) < 0.2);
  assert.deepEqual(errors, []);
  console.log('one confirmed saved file, restored after reload, playable in Chrome PASS', out.name, out.requestedRange, out.actualRange, decoded);
} finally {
  await lab.stop();
  await browser.close();
}
