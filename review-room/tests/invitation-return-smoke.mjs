// node review-room/tests/invitation-return-smoke.mjs http://127.0.0.1:18812/
import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';

const url = new URL(process.argv[2]);
assert.equal(url.hostname, '127.0.0.1');
const browser = await chromium.launch({channel: process.env.REVIEW_BROWSER_CHANNEL || 'chrome', timeout:120000});
const joins = [], errors = [], pages = [];
async function profile() {
  const ctx = await browser.newContext({reducedMotion:'reduce'});
  ctx.setDefaultTimeout(60000);
  ctx.on('request', req => {
    if (req.method() === 'POST' && new URL(req.url()).pathname.endsWith('/join')) joins.push(req);
  });
  ctx.on('weberror', error => errors.push(error.error().message));
  return ctx;
}
async function open(ctx, href) {
  const page = await ctx.newPage();
  pages.push(page);
  await page.goto(href,{waitUntil:'domcontentloaded'});
  await page.waitForSelector('#room:visible,#entry:visible');
  return page;
}
async function enter(page, pass = '') {
  await page.fill('#name','同名选手');
  if (pass) await page.fill('#pass',pass);
  await page.uncheck('#directEnabled');
  await page.click('#submit');
  await page.waitForSelector('#room');
  return member(page);
}
async function member(page) {
  return page.evaluate(() => JSON.parse(sessionStorage.getItem('review-room.session.' + new URL(location.href).searchParams.get('room')))?.member);
}
async function expectReturn(page, id, count) {
  assert.equal(await page.isVisible('#entry'), false, 'invitation opened a fresh join form');
  assert.equal(await member(page), id, 'different member on return');
  await page.waitForFunction(n => document.querySelector('#count').textContent === n+' / 6', count);
  assert.equal(await page.locator('#members li').count(), count);
  assert.equal(new URL(page.url()).hash, '');
}
try {
  const first = await profile(), other = await profile();
  const creationId = crypto.randomUUID();
  const original = await open(first, url.href + '?createFor=' + creationId);
  const admissions = [];
  await original.route('**/api/rooms', async route => {
    const response = await route.fetch();
    const body = await response.text();
    const {room,member} = JSON.parse(body);
    admissions.push({room,member,attempt:route.request().postDataJSON().attempt});
    await route.fulfill({response,body:admissions.length===1 ? body.trimEnd().slice(0,-1) : body});
  });
  const owner = await enter(original);
  assert.equal(admissions.length, 2);
  assert.ok(admissions[0].attempt && admissions[0].member === owner);
  assert.deepEqual(admissions[0],admissions[1]);
  console.log('PASS truncated admission response retries the same creation and returns the original owner');
  assert.ok(!original.url().includes(creationId));
  assert.ok(!await original.evaluate(id => JSON.stringify([sessionStorage,localStorage]).includes(id), creationId));
  await original.click('#inviteButton');
  await original.waitForSelector('#inviteDialog');
  const invite = await original.inputValue('#invite');
  assert.ok(!invite.includes(creationId));
  const pass = await original.inputValue('#sharePass');
  await original.click('#inviteDialog [data-close]');
  const again = await open(first, invite);
  await expectReturn(again,owner,1);
  assert.equal(joins.length,0);
  await original.waitForSelector('#entryError');
  assert.match(await original.innerText('#entryError'),/其他标签页/);
  await original.reload({waitUntil:'domcontentloaded'});
  await original.waitForSelector('#entry:visible,#room:visible');
  assert.ok(await original.isVisible('#entry'), 'refreshing a displaced page took the socket back');
  await expectReturn(again,owner,1);
  console.log('PASS ordinary invite resumes original owner without /join or extra seat');

  const outsider = await open(other, invite);
  assert.ok(await outsider.isVisible('#entry'));
  const guest = await enter(outsider,pass);
  assert.notEqual(guest,owner);
  const resumed = await open(other, invite);
  await expectReturn(resumed,guest,2);
  assert.equal(joins.length,1);
  console.log('PASS separate browser profile needs admission and then resumes its own guest');

  const alternate = await open(first, invite+'&join=1');
  const second = await enter(alternate,pass);
  assert.notEqual(owner,second);
  const prior = await alternate.evaluate(() => {
    const room = new URL(location.href).searchParams.get('room');
    return JSON.parse(sessionStorage.getItem('review-room.session.'+room));
  });
  let dropped = false;
  await alternate.routeWebSocket('**/socket', socket => {
    const server = socket.connectToServer();
    if (dropped) return;
    server.onMessage(async data => {
      if (!JSON.parse(data).members) return socket.send(data);
      if (dropped) return;
      dropped = true;
      await Promise.all([server.close({code:4101}), socket.close({code:4101})]);
    });
  });
  await alternate.reload();
  await alternate.waitForSelector('#room');
  assert.equal(dropped,true);
  await expectReturn(alternate,second,3);
  const staleAttempt = await alternate.evaluate(async ({room,token,member,epoch}) => {
    const path = '/api/rooms/'+room;
    const current = JSON.parse(sessionStorage.getItem('review-room.session.'+room));
    const code = await new Promise(resolve => {
      const ws = new WebSocket('ws://'+location.host+path+'/socket');
      ws.onopen = () => ws.send(JSON.stringify({token,epoch,attempt:crypto.randomUUID()}));
      ws.onmessage = () => { resolve(0); ws.close(); };
      ws.onclose = event => resolve(event.code);
    });
    const response = await fetch(path+'/leave', {
      method:'POST', headers:{'X-Room-Recover':'1','Content-Type':'application/json',Authorization:'Bearer '+token},
      body:JSON.stringify({member,epoch}),
    });
    return {code, status:response.status, advanced:current.epoch===epoch+1};
  }, prior);
  assert.deepEqual(staleAttempt, {code:4000,status:410,advanced:true});
  await expectReturn(alternate,second,3);
  console.log('PASS lost first snapshot retries once, stale duplicate cannot take over or revoke the active socket');
  const host = await open(first, invite);
  await expectReturn(host,owner,3);
  assert.ok((await host.innerText('#team')).includes('我 · 房主'));
  await expectReturn(alternate,second,3);
  assert.equal(joins.length,2);
  console.log('PASS live host preferred despite same-name guest, guest refresh keeps guest');
  const requested = await open(first, invite+'&seat='+second);
  await expectReturn(requested,second,3);
  const missing = await open(first, invite+'&seat='+guest);
  assert.ok(await missing.isVisible('#entry'));
  assert.equal(joins.length,2);
  console.log('PASS explicit seat bypasses host, missing seat does not fall back to host');
  const [stale] = await Promise.all([
    host.waitForEvent('popup'),
    host.evaluate(href => { window.open(href, '_blank'); }, invite+'#viewer='+crypto.randomUUID()),
  ]);
  pages.push(stale);
  await stale.waitForSelector('#entry:visible,#room:visible');
  assert.ok(await stale.isVisible('#entry'), 'expired viewer link reused an inherited session');
  await stale.reload({waitUntil:'domcontentloaded'});
  await stale.waitForSelector('#entry:visible,#room:visible');
  assert.ok(await stale.isVisible('#entry'), 'refresh of expired link took another session');
  await expectReturn(host,owner,3);
  assert.equal(joins.length,2);
  console.log('PASS expired #viewer cannot silently use opener identity');
  const obsolete = await open(first, invite+'&seat='+owner+'#viewer='+crypto.randomUUID());
  assert.ok(await obsolete.isVisible('#entry'), 'stale viewer overrode a newer seat');
  await expectReturn(host,owner,3);
  const third = await open(other, invite+'&join=1');
  const thirdId = await enter(third,pass);
  const ambiguous = await open(other,invite);
  assert.ok(await ambiguous.isVisible('#entry'));
  assert.equal(joins.length,3);
  assert.equal(await ambiguous.locator('#recoverSeat button').count(), 2);
  await ambiguous.locator('#recoverSeat button').filter({hasText:thirdId.slice(-6)}).click();
  await ambiguous.waitForSelector('#room');
  await expectReturn(ambiguous,thirdId,4);
  await expectReturn(resumed,guest,4);
  console.log('PASS two local guest seats do not silently switch or join');

  await ambiguous.route('**/leave', route => route.abort('internetdisconnected'), {times:1});
  await ambiguous.click('#leave');
  await ambiguous.locator('#leave').filter({hasText:'重试退出'}).waitFor();
  const confirmed = ambiguous.waitForResponse(res => res.url().endsWith('/leave') && res.status() === 204);
  await ambiguous.reload();
  await confirmed;
  await ambiguous.waitForSelector('#entry');
  await expectReturn(resumed,guest,3);
  console.log('PASS reload retries an unconfirmed leave without restoring either same-name seat');
  await resumed.click('#leave');
  await resumed.waitForSelector('#entry');
  const afterLeave = await open(other, invite);
  assert.ok(await afterLeave.isVisible('#entry'));
  assert.equal(joins.length,3);
  assert.deepEqual(errors,[]);
  console.log('PASS explicit leave revokes local return');
} finally {
  for (const p of pages.reverse()) {
    if (!p.isClosed() && await p.isVisible('#crew')) await p.click('#leave',{timeout:2000}).catch(()=>{});
  }
  await browser.close();
}
