import assert from 'node:assert/strict';
import {copyFile} from 'node:fs/promises';
import {chromium} from 'playwright-core';
import {helperLab, until} from '../../site/tests/desktop-helper-harness.mjs';

const [roomURL, executable, workspaceURL] = process.argv.slice(2);
assert.equal(new URL(roomURL).hostname, '127.0.0.1');
const lab = await helperLab(executable, workspaceURL);
const shot = async (page, name) => {
  if (process.env.REVIEW_SMOKE_SCREENSHOTS) await page.screenshot({path: process.env.REVIEW_SMOKE_SCREENSHOTS + '/' + name + '.png'});
};
let browser;
try {
  await copyFile(new URL('../../site/demo-apex-clip.mp4', import.meta.url), lab.watch + '/demo.mp4');
  const {addr} = await lab.start({workspaceURL, roomURL});
  browser = await chromium.launch({channel: process.env.REVIEW_BROWSER_CHANNEL || 'chrome', timeout: 120000});
  const context = await browser.newContext({viewport:{width:1440, height:850}});
  context.setDefaultTimeout(45000);
  const owner = await context.newPage();
  await owner.goto(roomURL + '/?helper=' + addr);
  await owner.fill('#name', '房主测试');
  await owner.click('#submit');
  const entry = owner.locator('#openMainWorkspace[href*="#control="]');
  await entry.waitFor();
  const workspace = new URL(await entry.getAttribute('href'));
  assert.equal(workspace.origin, new URL(workspaceURL).origin);
  const id = workspace.searchParams.get('room');
  const member = tab => tab.evaluate(room => JSON.parse(sessionStorage.getItem('review-room.session.'+room))?.member, id);
  const original = await member(owner);
  assert.ok(original);
  const main = await context.newPage();
  context.on('weberror', error => console.log('browser error', error.error().message));
  await main.goto(workspace.href);
  await main.locator('.rw-open').first().waitFor();
  await main.click('#desktop-auto');
  const dialog = main.locator('#desktop-target-dialog');
  await dialog.waitFor();
  await shot(main, 'bind');
  assert.equal(await dialog.locator('input').inputValue(), '房主测试', 'current room identity missing');
  assert.equal(await dialog.locator('input').isEditable(), false);
  await dialog.locator('button[type=submit]').click();
  await dialog.waitFor({state:'hidden'});
  await main.waitForSelector('#desktop-auto[aria-pressed=true]');
  assert.equal((await lab.request('auto-upload')).member, original);
  const link = main.locator('#desktop-room');
  assert.equal(await link.innerText(), '房间号：'+id);
  assert.equal(await main.locator('#desktop-cache').count(), 0);
  await owner.locator('#roomAutoUpload[aria-pressed=true]').waitFor();
  assert.ok((await owner.innerText('#roomAutoUpload')).includes('房间号：'+id));
  for (const width of [1440, 1024, 835, 420]) {
    await owner.setViewportSize({width, height:800});
    await shot(owner, 'room-'+width);
    const overflow = await owner.evaluate(() => ['roomAutoUpload', 'leave', 'openMainWorkspace'].filter(name => {
      const rect = document.getElementById(name).getBoundingClientRect();
      return rect.left < -1 || rect.right > innerWidth + 1;
    }));
    assert.deepEqual(overflow, [], 'room actions out of view at ' + width);
  }
  await owner.setViewportSize({width:1440,height:850});
  await main.locator('.rw-open').first().click();
  await main.locator('.rw-segment').first().waitFor({timeout:150000});
  await main.waitForSelector('.rw-play:enabled');
  const pick = main.locator('[data-action=select]');
  if (await pick.getAttribute('aria-pressed') !== 'true') await pick.click();
  await shot(main, 'active');
  for (const width of [835, 420, 1440]) {
    await main.setViewportSize({width, height:800});
    const fits = await main.locator('#desktop-actions').evaluate(group =>
      [...group.children].every(node => node.getBoundingClientRect().right <= innerWidth + 1 && node.clientWidth >= node.scrollWidth - 1));
    assert.ok(fits, 'toolbar clipped at '+width);
  }
  await main.click('[data-action=upload]');
  await dialog.waitFor();
  assert.equal(await dialog.locator('input').inputValue(), '房主测试');
  await dialog.locator('button[type=submit]').click();
  await until(async () => (await lab.request('staging/deliveries')).jobs[0]?.state === 'complete', 90000);
  await owner.locator('[data-clip-id]').first().waitFor({state:'attached'});
  console.log('PASS signed-in viewer, binding, room number, grouped controls, upload');
  const tray = await context.newPage();
  await tray.goto(workspaceURL+'/?helper='+addr);
  const boundLink = tray.locator('#desktop-room[href*="#viewer="]');
  await boundLink.waitFor();
  assert.equal(await boundLink.innerText(), '房间号：'+id);
  const [returned] = await Promise.all([context.waitForEvent('page'), boundLink.click()]);
  await tray.close();
  await returned.waitForSelector('#crew');
  assert.equal(await member(returned), original, 'returned in another seat');
  assert.equal(await returned.locator('#pass').isVisible(), false);
  assert.equal(new URL(returned.url()).hash, '');
  await main.click('#desktop-auto');
  await main.waitForSelector('#desktop-auto[aria-pressed=false]');
  await returned.click('#leave');
  await until(async () => !(await lab.request('auto-upload')).viewers?.length);
  console.log('PASS same seat after return, leave revoked upload identity');

  await Promise.all([main.close(),returned.close(),owner.close()]);
  // The next binding uses an invitation, independent of any online viewer.
  const host = await browser.newPage();
  await host.goto(roomURL);
  await host.fill('#name', '邀请者');
  await host.click('#submit');
  await host.click('#inviteButton');
  const invite = await host.inputValue('#invite');
  const pass = await host.inputValue('#sharePass');
  await host.click('#inviteDialog [data-close]');
  const invitedId = new URL(invite).searchParams.get('room');
  const direct = await context.newPage();
  await direct.goto(workspaceURL+'/?helper='+addr+'&reviewRoomOrigin='+encodeURIComponent(roomURL));
  await direct.click('#desktop-auto');
  const form = direct.locator('#desktop-target-dialog');
  await form.locator('textarea').fill(invite+'\n房间口令：'+pass);
  await form.locator('input').fill('本机选手');
  await form.locator('[type=submit]').click();
  await direct.waitForSelector('#desktop-auto[aria-pressed=true]');
  const back = direct.locator('#desktop-room');
  assert.equal(await back.innerText(), '房间号：'+invitedId);
  assert.ok((await back.getAttribute('href')).includes('#bound='));
  const [joined] = await Promise.all([context.waitForEvent('page'), back.click()]);
  await joined.waitForSelector('#crew');
  assert.equal(await joined.locator('#pass').isVisible(), false);
  assert.equal(new URL(joined.url()).hash, '');
  assert.equal(new URL(joined.url()).searchParams.get('room'), invitedId);
  assert.ok(!joined.url().includes(pass));
  console.log('PASS invite-only guest joined without an additional password');
  await joined.locator('#roster').click();
  await joined.getByText('本机选手', {exact:true}).first().waitFor();
  await direct.bringToFront();
  await direct.waitForSelector('#desktop-room[href*="#viewer="]');
  await direct.click('#desktop-auto');
  await direct.waitForSelector('#desktop-auto[aria-pressed=false]');
  await joined.keyboard.press('Escape');
  await joined.click('#leave');
  await host.click('#leave');
  console.log('PASS invitation-only binding, enter as named guest without repeated invitation');
} finally {
  await browser?.close();
  await lab.stop();
}
