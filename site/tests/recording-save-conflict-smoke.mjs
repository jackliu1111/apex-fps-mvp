import assert from 'node:assert/strict';
import {readFile, readdir, rename} from 'node:fs/promises';
import {join} from 'node:path';
import {chromium} from 'playwright-core';
import {ALL_FORMATS, BlobSource, Input} from '../assets/vendor/mediabunny.mjs';

const [site, addr, base, scenario] = process.argv.slice(2);
const browser = await chromium.launch({channel: process.env.APEX_SAVE_CHANNEL || 'chrome', timeout: 120_000});
try {
  await checkSave();
} finally {
  await browser.close();
}

async function checkSave() {
  const page = await browser.newPage({viewport: {width: 1440, height: 900}});
  page.setDefaultTimeout(60_000);
  const errors = [], requests = [], analyzed = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('requestfailed', req => {
    if (req.method() === 'POST' && req.url().endsWith('/commit')) requests.push('commit interrupted');
    if (req.method() === 'DELETE') requests.push('DELETE interrupted');
  });
  page.on('response', res => {
    const {pathname} = new URL(res.url());
    const req = res.request();
    if (req.method() === 'DELETE') requests.push('DELETE ' + res.status());
    if (req.method() !== 'POST') return;
    if (pathname === '/local-api/recordings') analyzed.push(req.postDataJSON().action);
    if (/\/(pick-dir|writes|commit)$/.test(pathname)) requests.push(pathname.split('/').pop() + ' ' + res.status());
  });
  await page.goto(site + '/?helper=' + addr, {waitUntil: 'domcontentloaded'});
  await page.locator('.rw-open').filter({hasText: 'demo-apex-clip.mp4'}).click();
  await page.waitForSelector('.rw-play:enabled', {timeout: 120_000});
  if (scenario === 'stale') await rename(join(base, 'Missing'), join(base, 'Moved'));
  await page.click('[data-action=save]');
  await page.locator('[data-action=save]').filter({hasText: '保存到本机'}).waitFor();
  const notice = (await page.locator('#desktop-notice, .rw-cleanup p').allTextContents()).join('');
  const outputs = {};
  const cleanupDenied = scenario === 'conflictCleanup' || scenario === 'abortCleanup';
  const partial = [];
  const original = await readFile(new URL('../demo-apex-clip.mp4', import.meta.url));
  for (const dir of await readdir(base)) {
    if (!/^(?:Busy\d|Final|Moved)$/.test(dir)) continue;
    outputs[dir] = await readdir(join(base, dir));
    for (const file of outputs[dir]) {
      if (cleanupDenied && /^\.apex-write-[a-f0-9]+\.tmp$/.test(file)) {
        partial.push(file);
        continue;
      }
      if (dir.startsWith('Busy')) assert((await readFile(join(base, dir, file))).equals(original), dir + ' changed');
    }
  }
  console.log(browser.version(), scenario, JSON.stringify({requests, notice, outputs}));
  if (process.env.APEX_SAVE_EVIDENCE) {
    await page.screenshot({path: join(process.env.APEX_SAVE_EVIDENCE, scenario + '.png')});
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(analyzed, ['analyze']);
  assert.doesNotMatch(notice, /遗留文件|清理失败|删除/);
  if (cleanupDenied) {
    assert.equal(partial.length, 1);
    assert(notice.includes(partial[0]), notice);
    assert.match(notice, /清理/);
    assert.doesNotMatch(notice, /\.mp4|已保存|\/Volumes\//);
    assert.equal(await page.locator('.rw-badge').filter({hasText: '已保存'}).count(), 0);
    assert(await page.locator('[data-action=save]').isEnabled());
    if (scenario === 'conflictCleanup') {
      assert.match(notice, /同名成片已存在/);
      assert.equal(outputs.Busy1.length, 2);
      assert.deepEqual(requests, ['writes 201', 'commit 500']);
      await page.click('[data-action=save]');
      await page.locator('.rw-badge').filter({hasText: '已保存'}).waitFor();
      assert.deepEqual(await readdir(join(base, 'Busy1')), outputs.Busy1);
      assert.equal((await readdir(join(base, 'Final'))).length, 1);
      assert.deepEqual(requests.slice(2), ['writes 409', 'writes 403', 'pick-dir 200', 'writes 201', 'commit 200']);
      assert((await readFile(join(base, 'Busy1', outputs.Busy1.find(file => file.endsWith('.mp4'))))).equals(original));
      assert.deepEqual(analyzed, ['analyze']);
      console.log('retry after cleanup failure', requests, await page.locator('#desktop-notice').textContent());
    } else {
      assert.match(notice, /未能确认写入结果/);
      assert.deepEqual(outputs.Final, partial);
      assert.deepEqual(requests, ['writes 201', 'commit interrupted', 'DELETE 500']);
    }
    await page.locator('#desktop-notice').waitFor({state: 'hidden'});
    const warning = page.getByText(partial[0], {exact: false});
    assert(await warning.isVisible(), 'cleanup warning disappeared before acknowledgement');
    assert((await warning.textContent()).includes(scenario === 'conflictCleanup' ? '「Busy1」' : '「Final」'));
    if (process.env.APEX_SAVE_EVIDENCE) {
      await page.screenshot({path: join(process.env.APEX_SAVE_EVIDENCE, scenario + '-retained.png')});
    }
    await page.getByRole('button', {name: '关闭清理提示'}).click();
    assert.equal(await warning.count(), 0);
    console.log('cleanup warning retained until dismissed');
    return;
  }
  const disconnected = ['interrupted', 'lostReply', 'lostCleanup'].includes(scenario);
  const conflicts = {renamed: 0, stale: 1, repeat: 2, cancel: 3, interrupted: 0, lostReply: 1, lostCleanup: 1, incomplete: 0}[scenario];
  const expected = scenario === 'stale' ? ['writes 403', 'pick-dir 200'] : [];
  if (scenario === 'renamed') expected.push('writes 201', 'commit 403', 'pick-dir 200');
  for (let i = 1; i <= conflicts; i++) {
    assert.equal(outputs['Busy' + i].length, 1);
    if (!disconnected) expected.push('writes 201', 'commit 409', 'pick-dir 200');
  }
  const badge = page.locator('.rw-badge').filter({hasText: '已保存'});
  if (scenario === 'stale' || scenario === 'renamed') assert.deepEqual(outputs.Moved, []);
  if (disconnected) {
    const pending = scenario === 'interrupted';
    expected.push('writes 201', 'commit interrupted', pending ? 'DELETE 200' : scenario === 'lostCleanup' ? 'DELETE interrupted' : 'DELETE 404');
    if (pending) assert.deepEqual(outputs.Final, []);
    assert.match(notice, /检查桌面助手连接后重试/);
    if (scenario === 'lostCleanup') assert.match(notice, /未能确认临时写入是否已清理/);
  }
  if (scenario === 'incomplete') {
    expected.push('writes 201', 'commit 422');
    assert.deepEqual(outputs.Final, []);
    assert.match(notice, /成片未完整写入/);
  }
  if (scenario === 'cancel' || disconnected || scenario === 'incomplete') {
    assert.equal(await badge.count(), 0);
    assert(await page.locator('[data-action=save]').isEnabled());
    assert.doesNotMatch(notice, /已保存/);
  } else {
    expected.push('writes 201', 'commit 200');
    await badge.waitFor();
    assert.match(notice, /已保存 1 段/);
    assert.equal(outputs.Final.length, 1);
    assert.match(outputs.Final[0], /\.mp4$/);
    const bytes = await readFile(join(base, 'Final', outputs.Final[0]));
    const media = new Input({formats: ALL_FORMATS, source: new BlobSource(new Blob([bytes]))});
    try {
      assert(await media.getPrimaryVideoTrack());
      assert(await media.getPrimaryAudioTrack());
      const duration = await media.computeDuration();
      assert(duration > 0 && duration < 14.1);
      console.log(scenario, 'saved MP4', bytes.length, 'bytes,', duration, 'seconds');
    } finally {
      media.dispose();
    }
  }
  assert.deepEqual(requests, expected);
}
