// The native tests supply actual menu links. Only the browser launch is
// redirected so the test uses a new profile instead of the player's browser.
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {chromium} from 'playwright-core';

import {openRoomMenu, referenceFight} from './desktop-helper-harness.mjs';
import {formatTime} from '../media-time.mjs';

const expected = await referenceFight();
const [recordingURL, bindURL, roomURL] = process.argv.slice(2);
const recording = new URL(recordingURL);
const helper = recording.searchParams.get('helper');
const id = recording.searchParams.get('recording');
assert.match(helper, /^127\.0\.0\.1:\d+$/);
assert.match(id, /^[0-9a-f]{32}$/);
for (const target of [recording, new URL(bindURL), new URL(roomURL)]) {
  assert.match(target.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(target.searchParams.get('helper'), helper);
  assert(!target.hash && !target.username && !target.password);
}
assert.equal(new URL(bindURL).searchParams.get('bind'), '1');
assert.equal(new URL(roomURL).searchParams.has('room'), false);

const channel = process.env.APEX_TRAY_CHANNEL || 'chrome';
const browser = await chromium.launch({channel, timeout: 120_000});
const shots = process.env.APEX_TRAY_SCREENSHOTS;
const capture = async (page, name) => {
  if (shots) await page.screenshot({path: join(shots, name + '.png')});
};
try {
  const context = await browser.newContext({viewport: {width: 1440, height: 900}});
  context.setDefaultTimeout(60_000);
  const recordings = [];
  let errors = 0;
  context.on('weberror', () => errors++);
  context.on('request', req => {
    const url = new URL(req.url());
    if (url.pathname === '/local-api/recordings' && req.method() === 'POST') {
      const {action, id} = req.postDataJSON();
      recordings.push({helper: url.host, action, id});
    }
  });

  console.error('Browser', channel, browser.version());
  const review = await context.newPage();
  await review.goto(recordingURL);
  const play = review.locator('.rw-play:enabled');
  await play.waitFor({timeout: 240_000});
  assert.equal(await review.locator('.rw-task.active strong').innerText(), 'B.mp4');
  assert.equal(await review.getByRole('textbox', {name: '选片起点'}).inputValue(), formatTime(expected.start, 2));
  assert.equal(await review.getByRole('textbox', {name: '选片终点'}).inputValue(), formatTime(expected.end, 2));
  await play.click();
  await review.waitForFunction(() => document.querySelector('.rw-now').innerText.startsWith('00:12'));
  await play.click();
  await capture(review, 'tray-playback');
  await review.reload();
  await play.waitFor();
  assert.deepEqual(recordings, [{helper, action: 'analyze', id}]);
  console.error('PASS history selects B.mp4 and plays reference interval, one analysis request after reload', expected);

  const room = await context.newPage();
  await room.goto(roomURL);
  await room.locator('#directEnabled').uncheck();
  await room.fill('#name', '托盘联调');
  await room.click('#submit');
  await room.waitForSelector('#openMainWorkspace[href*="helper="]');
  await room.click('#inviteButton');
  await room.waitForSelector('#inviteDialog');
  const link = await room.inputValue('#invite');
  const pass = await room.inputValue('#sharePass');
  await room.click('#inviteDialog [data-close]');
  assert.equal(new URL(link).origin, new URL(roomURL).origin);
  const roomId = new URL(link).searchParams.get('room');
  assert(roomId && pass);
  const auto = room.locator('#roomAutoUpload');
  assert.equal(await auto.getAttribute('aria-pressed'), 'false');

  const binding = await context.newPage();
  await binding.goto(bindURL);
  const dialog = binding.locator('#desktop-target-dialog');
  await dialog.waitFor();
  assert.equal(await dialog.locator('input').inputValue(), '托盘联调');
  assert.equal(await dialog.locator('textarea').inputValue(), '#' + roomId);
  // A tray link opened before sign-in must get the viewer's consent. The
  // authorization tab takes over the same seat from the original room tab.
  const [authorizedRoom] = await Promise.all([
    context.waitForEvent('page'),
    dialog.locator('[type=submit]').click(),
  ]);
  await authorizedRoom.locator('#recoverSeat button').filter({hasText:'确认并授权选片 · 托盘联调'}).click();
  await authorizedRoom.waitForSelector('#crew');
  assert.equal(new URL(authorizedRoom.url()).searchParams.get('room'), roomId);
  await dialog.waitFor({state:'hidden'});
  const label = '房间号：' + roomId;
  for (const page of [review, binding]) {
    await openRoomMenu(page);
    await page.locator('#desktop-auto[aria-pressed=true]').waitFor();
    await page.locator('#desktop-room').filter({hasText:label}).waitFor();
  }
  await authorizedRoom.locator('#roomAutoUpload[aria-pressed=true]').filter({hasText:label}).waitFor();
  await capture(review, 'tray-bound');
  await capture(authorizedRoom, 'tray-room-bound');
  console.error('PASS workspace and room show', label);
  process.stdout.write('BOUND\n');

  await Promise.all([review, binding].map(page => page.locator('#desktop-auto[aria-pressed=false]').waitFor()));
  await authorizedRoom.locator('#roomAutoUpload[aria-pressed=false]').waitFor();
  assert.equal(await authorizedRoom.locator('#roomAutoUpload').innerText(), '自动上传');
  await capture(authorizedRoom, 'tray-room-stopped');
  await authorizedRoom.click('#leave');
  await authorizedRoom.waitForSelector('#entry');
  assert.equal(errors, 0);
  assert.deepEqual(recordings, [{helper, action: 'analyze', id}]);
  console.error('PASS native stop reflected in both workspace tabs and room, no duplicate analysis');
} finally {
  await browser.close();
}
