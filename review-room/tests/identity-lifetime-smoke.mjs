// node review-room/tests/identity-lifetime-smoke.mjs http://127.0.0.1:18861/
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {chromium} from 'playwright-core';

const url = new URL(process.argv[2]);
assert.equal(url.hostname, '127.0.0.1');
const profile = await mkdtemp(join(tmpdir(),'room-lifetime-'));
const options = {channel:process.env.REVIEW_BROWSER_CHANNEL || 'chrome',timeout:120000};
const other = await chromium.launch(options);
let first, admissions = 0;
async function restart() {
  const context = await chromium.launchPersistentContext(profile, {...options, headless:true});
  context.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/join')) admissions++;
  });
  return context;
}
async function enter(page, address, pass) {
  await page.goto(address);
  await page.fill('#name','同名队友');
  if (pass) await page.fill('#pass', pass);
  await page.uncheck('#directEnabled');
  await page.click('#submit');
  await page.waitForSelector('#room');
  return member(page);
}
async function member(page) {
  return page.evaluate(() => JSON.parse(sessionStorage.getItem('review-room.session.' +
    new URL(location.href).searchParams.get('room')))?.member);
}
const count = (page, n) => page.waitForFunction(n => document.querySelector('#count').textContent === n+' / 6',n);
try {
  first = await restart();
  const owner = await first.newPage();
  const a = await enter(owner, url.href);
  await owner.click('#inviteButton');
  const invite = await owner.inputValue('#invite');
  const pass = await owner.inputValue('#sharePass');
  const bPage = await other.newPage(), cPage = await other.newPage();
  const b = await enter(bPage, invite, pass), c = await enter(cPage, invite, pass);
  assert.equal(new Set([a,b,c]).size, 3);
  await count(bPage,3);
  await first.close();
  await count(bPage,2);
  await wait(31500);
  assert.ok((await bPage.innerText('#team')).includes('我 · 房主'));
  first = await restart();
  const returned = await first.newPage();
  await returned.goto(invite);
  await returned.waitForSelector('#entry:visible,#room:visible');
  assert.ok(await returned.isVisible('#room'), 'browser restart after 30s lost the room member');
  assert.equal(await member(returned),a);
  await count(bPage,3);
  assert.ok((await bPage.innerText('#team')).includes('我 · 房主'));
  assert.equal(admissions,0);
  console.log('PASS fresh browser process after 30s restored the original member, kept the elected host and made no join');
  await returned.click('#leave');
  await count(bPage,2);
  await returned.waitForSelector('#entry');
  await returned.goto(invite);
  await returned.waitForSelector('#entry:visible,#room:visible');
  assert.ok(await returned.isVisible('#entry'));
  assert.equal(admissions,0);
  await cPage.click('#leave');
  await count(bPage,1);
  await bPage.click('#leave');
  await bPage.waitForSelector('#entry');
  const ended = await fetch(new URL('api/rooms/'+new URL(invite).searchParams.get('room')+'/join',url),{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'新成员',pass}),
  });
  assert.equal(ended.status,404);
  console.log('PASS individual leave revoked recovery, final leave rejected the old invite');
} finally {
  await first?.close();
  await other.close();
  await rm(profile,{recursive:true,force:true});
}
