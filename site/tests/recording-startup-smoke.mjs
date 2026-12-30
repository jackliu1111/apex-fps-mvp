// node site/tests/recording-startup-smoke.mjs http://127.0.0.1:8793 /path/to/helper
import assert from 'node:assert/strict';
import {copyFile, mkdir, readdir, readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {chromium} from 'playwright-core';
import {openRoomMenu, helperLab, assertSingleSidedWave} from './desktop-helper-harness.mjs';

const [site, executable] = process.argv.slice(2);
assert.equal(process.platform, 'darwin');
const lab = await helperLab(executable, site);
const media = join(lab.watch, '实战演示.mp4');
await copyFile(new URL('../demo-apex-clip.mp4', import.meta.url), media);
const HOME = join(lab.dir, 'FreshHome');
await mkdir(HOME);
const browser = await chromium.launch({channel: 'chrome', timeout: 120_000});
try {
  console.log('Chrome', browser.version(), 'lab', lab.dir);
  const {addr, token} = await lab.start({env: {...process.env, HOME, TMPDIR: media}});
  const page = await browser.newPage({viewport: {width: 1280, height: 780}});
  page.setDefaultTimeout(120_000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const snapshot = () => lab.request('recordings');
  const {jobs: [{id}], watchRevision} = await snapshot();
  await page.addInitScript(() => {
    function inspectFrame() {
      if ([...document.querySelectorAll('.app-header, #clipping-workspace')].some(el => el.checkVisibility({visibilityProperty: true}))) {
        window.browserWorkspaceFlashed = true;
      }
      if (!document.querySelector('#desktop-local:not([hidden])')) requestAnimationFrame(inspectFrame);
    }
    requestAnimationFrame(inspectFrame);
  });
  await page.goto(site + '/?helper=' + addr + '&recording=' + id);
  const message = page.locator('.rw-message');
  await message.filter({hasText: '临时目录'}).waitFor();
  assert(!await page.evaluate(() => window.browserWorkspaceFlashed), 'ordinary workspace flashed on a tray launch');
  await openRoomMenu(page);
  await page.click('#desktop-auto');
  const dialog = page.locator('#desktop-target-dialog');
  await dialog.waitFor();
  const title = await dialog.locator('strong').boundingBox();
  await page.mouse.move(title.x + 2, title.y + 2);
  await page.mouse.down();
  await page.mouse.move(10, 10, {steps: 8});
  await page.mouse.up();
  assert(await dialog.isVisible(), 'releasing outside after dragging from the dialog must not dismiss it');
  await page.mouse.click(10, 10);
  assert(await dialog.isHidden(), 'a backdrop click must dismiss the dialog');
  const [failed] = (await snapshot()).jobs;
  assert.equal(failed.errorCode, 'browser_profile_failed');
  assert.equal(await message.innerText(), failed.error);
  assert.equal(await page.locator('.rw-status').innerText(), '启动失败');
  assert.match(failed.error, /权限.*重试/);
  assert(!failed.error.includes('原录像'));
  const saved = await readFile(lab.config + '.recordings.json', 'utf8');
  for (const value of [HOME, token, executable, '--user-data-dir', 'X-Offline-Key']) {
    assert(!saved.includes(value) && !JSON.stringify(failed).includes(value));
  }
  console.log(failed.errorCode, failed.error);
  await page.screenshot({path: join(lab.dir, 'start-failed.png')});
  await lab.start({listenPort: Number(addr.split(':').at(-1)), env: {...process.env, HOME}});
  assert.equal((await snapshot()).jobs[0].errorCode, 'browser_profile_failed');
  await page.reload();
  await message.filter({hasText: '重试'}).waitFor();
  await page.locator('.rw-retry').click();
  await page.locator('.rw-play:enabled').waitFor();
  await assertSingleSidedWave(page);
  const [job] = (await snapshot()).jobs;
  assert.equal(job.status, 'ready');
  assert(!job.error && !job.errorCode);
  assert(await message.isHidden());
  assert(await page.locator('.rw-retry').isHidden());
  assert.deepEqual(await readdir(lab.output), []);
  const data = await lab.request('recordings/' + id + '/analysis?watchRevision=' + watchRevision);
  assert.equal(data.rawCandidates.length, 1);
  assert.deepEqual(data.roomCandidates, data.rawCandidates);
  assert.deepEqual(errors, []);
  await page.screenshot({path: join(lab.dir, 'start-retry.png')});
  console.log('PASS startup, restart, retry, zero exports', job.status, data.rawCandidates, data.waveform.length);
} finally {
  await browser.close();
  await lab.stop();
}
