// node review-room/tests/desktop-identity-smoke.mjs ROOM_URL HELPER SITE_URL
import assert from 'node:assert/strict';
import {copyFile} from 'node:fs/promises';
import {chromium} from 'playwright-core';
import {openRoomMenu, helperLab, until} from '../../site/tests/desktop-helper-harness.mjs';

const [roomURL, executable, workspaceURL] = process.argv.slice(2);
assert.equal(new URL(roomURL).hostname,'127.0.0.1');
const browser = await chromium.launch({channel:process.env.REVIEW_BROWSER_CHANNEL || 'chrome',timeout:120000});

async function run(automatic) {
  const context = await browser.newContext();
  context.setDefaultTimeout(45000);
  const lab = await helperLab(executable,workspaceURL);
  const status = () => lab.request('auto-upload');
  const errors = [];
  const streams = new Set();
  context.on('response', response => {
    if (response.ok() && new URL(response.url()).pathname === '/local-api/recordings/events') {
      streams.add(response.request());
    }
  });
  for (const event of ['requestfinished','requestfailed']) {
    context.on(event, request => streams.delete(request));
  }
  context.on('weberror', e=>errors.push(e.error().message));
  try {
    await copyFile(new URL('../../site/demo-apex-clip.mp4',import.meta.url), lab.watch+'/demo.mp4');
    const {addr} = await lab.start({workspaceURL,roomURL});
    const direct = workspaceURL+'/?helper='+addr+'&reviewRoomOrigin='+encodeURIComponent(roomURL);
    const main = await context.newPage();
    await main.goto(direct);
    await main.waitForSelector('.rw-open');
    assert.equal((await status()).active,false);
    async function sendFirst(page) {
      await page.bringToFront();
      await page.waitForSelector('.rw-task[data-stage] .rw-open');
      await page.locator('.rw-open').first().click();
      await page.locator('.rw-segment').first().waitFor({timeout:150000});
      await page.waitForSelector('.rw-play:enabled');
      const pick = page.locator('[data-action=select]');
      if (await pick.getAttribute('aria-pressed') !== 'true') await pick.click();
      await openRoomMenu(page);
      await page.click('[data-action=upload]');
    }
    if (automatic) {
      await openRoomMenu(main);
      await main.click('#desktop-auto');
    } else await sendFirst(main);
    const [a] = await Promise.all([context.waitForEvent('page'),main.click('#desktop-create-room')]);
    await a.fill('#name','同名成员');
    await a.click('#submit');
    await a.waitForSelector('#crew');
    const room = new URL(a.url()).searchParams.get('room');
    const member = page => page.evaluate(key=>JSON.parse(sessionStorage.getItem(key))?.member,'review-room.session.'+room);
    const first = await member(a);
    assert.ok(first);
    await main.waitForSelector('#desktop-target-dialog',{state:'hidden'});
    await openRoomMenu(main);
    await main.waitForSelector('#desktop-room[href*="seat="]');
    assert.equal(new URL(await main.getAttribute('#desktop-room','href')).searchParams.get('seat'), first);
    async function checkUpload(author) {
      await until(async ()=>(await lab.request('staging/deliveries')).jobs.some(j=>j.member===author && j.state==='complete'),90000);
      await a.locator('[data-clip-id]').first().waitFor({state:'attached'});
    }
    if (!automatic) {
      await checkUpload(first);
      assert.equal((await status()).active,false);
      await a.waitForFunction(()=>document.querySelector('#count').textContent==='1 / 6');
      console.log('PASS create from selection resumed manual delivery as original sole host');
      return;
    }
    await a.waitForSelector('#roomAutoUpload[aria-pressed=true]');
    assert.equal((await status()).member,first);
    assert.equal((await lab.request('staging/deliveries')).jobs.length,0);
    console.log('PASS create and bind once, no automatic delivery of earlier recording');
    await sendFirst(main);
    const mainConfirm = main.locator('#desktop-target-dialog[open] button[type=submit]');
    if (await mainConfirm.waitFor({timeout: 1500}).then(() => true, () => false)) {
      await mainConfirm.click();
    }
    await checkUpload(first);
    assert.equal((await status()).member,first);
    assert.equal((await lab.request('staging/deliveries')).jobs.length,1);
    console.log('PASS bound host manually delivered the first selection without changing the binding');
    await a.click('#inviteButton');
    const pass = await a.inputValue('#sharePass');
    await a.click('#inviteDialog [data-close]');
    const b = await context.newPage();
    await b.goto(roomURL+'/?room='+room+'&join=1&helper='+addr);
    await b.fill('#name','同名成员');
    await b.fill('#pass',pass);
    await b.click('#submit');
    const open = b.locator('#openMainWorkspace[href*="#control="]');
    await open.waitFor();
    const second = await member(b);
    assert.notEqual(first,second);
    await b.waitForSelector('#roomAutoUpload[data-foreign=true]:disabled');
    const active = await status();
    const stop = {action:'stop', generation:active.generation};
    await lab.request('auto-upload',{data:stop,status:403});
    const grant = await b.evaluate(async room => {
      const {token} = JSON.parse(sessionStorage.getItem('review-room.session.'+room));
      const response = await fetch('/api/rooms/'+room+'/viewer-grant',{
        method:'POST', headers:{Authorization:'Bearer '+token},
      });
      return (await response.json()).grant;
    },room);
    assert.ok(grant);
    await lab.request('auto-upload',{as:roomURL,status:403,
      data:{...stop, memberToken:grant, origin:roomURL, roomId:room, name:'同名成员'}});
    assert.equal((await status()).member,first);
    console.log('PASS helper rejected both an unproven stop and another member’s grant');
    const selection = await context.newPage();
    await selection.goto(await open.getAttribute('href'));
    await openRoomMenu(selection);
    await selection.waitForSelector('#desktop-auto[data-foreign=true]:disabled');
    assert.equal(new URL(selection.url()).hash,'');
    assert.equal(new URL(await selection.getAttribute('#desktop-room','href')).searchParams.get('seat'),second);
    await sendFirst(selection);
    const selectionConfirm = selection.locator('#desktop-target-dialog[open] button[type=submit]');
    if (await selectionConfirm.waitFor({timeout: 1500}).then(() => true, () => false)) {
      assert.equal(await selectionConfirm.innerText(), '上传选片');
      await selectionConfirm.click();
    }
    await checkUpload(second);
    const origins = [...streams].map(req => new URL(req.frame().url()).origin);
    assert.deepEqual(origins.sort(),[new URL(roomURL).origin,new URL(workspaceURL).origin].sort());
    console.log('PASS four tabs use one recording stream per origin, two streams total');
    assert.equal((await status()).member,first);
    await a.waitForFunction(()=>document.querySelector('#count').textContent==='2 / 6');
    console.log('PASS same-name guest manual delivery, original owner still bound, two seats');
    await main.bringToFront();
    await openRoomMenu(main);
    await main.click('#desktop-switch');
    await main.fill('#desktop-target-dialog textarea','#MZ8-7WAF_8devgRE X9kP2mQ7');
    await main.fill('#desktop-target-dialog input','同名成员');
    await main.click('#desktop-target-dialog [type=submit]');
    await main.waitForSelector('#desktop-notice:visible');
    assert.equal((await status()).generation,active.generation);
    assert.equal((await status()).member,first);
    console.log('PASS failed replacement preserves the original owner and generation');
    await openRoomMenu(main);
    await main.click('#desktop-switch');
    const [other] = await Promise.all([context.waitForEvent('page'),main.click('#desktop-create-room')]);
    await other.fill('#name','另一个房间的房主');
    await other.click('#submit');
    // The button also shows an active binding owned by another room while
    // the replacement is pending. Wait for this room to own the control.
    await other.waitForSelector('#roomAutoUpload[aria-pressed=true]:enabled:not([data-foreign])');
    const switched = await status();
    assert.notEqual(switched.roomId,room);
    assert.equal(switched.roomId,new URL(other.url()).searchParams.get('room'));
    assert.equal(new URL(await main.getAttribute('#desktop-room','href')).searchParams.get('seat'),first);
    assert.equal(new URL(await selection.getAttribute('#desktop-room','href')).searchParams.get('seat'),second);
    await openRoomMenu(main);
    await main.click('#desktop-auto');
    await until(async ()=>!(await status()).active);
    await other.click('#leave');
    await other.close();
    console.log('PASS confirmed room switch leaves both manual identities unchanged');
    await selection.close();
    await b.close();
    await main.close();
    await a.close();
    await lab.stop();
    const restart = await lab.start({workspaceURL,roomURL,listenPort:Number(addr.split(':')[1])});
    assert.equal(restart.addr,addr);
    const fresh = await status();
    assert.equal(fresh.active,false);
    assert.ok(fresh.recentRooms.some(item=>item.member===first));
    const reopened = await context.newPage();
    await reopened.goto(direct+'&room='+room+'&seat='+first);
    await openRoomMenu(reopened);
    await reopened.waitForSelector('#desktop-room[href*="seat="]');
    const [returned] = await Promise.all([context.waitForEvent('page'),reopened.click('#desktop-room')]);
    await returned.waitForSelector('#crew');
    assert.equal(await member(returned),first);
    await returned.waitForSelector('#openMainWorkspace[href*="#control="]');
    await returned.click('#roomAutoUpload');
    await until(async ()=>(await status()).member===first && (await status()).active);
    await returned.click('#leave');
    await until(async ()=>!(await status()).active && !(await status()).recentRooms?.some(item=>item.member===first));
    console.log('PASS helper restart recovered original seat, active leave revoked automatic uploads');
    assert.deepEqual(errors,[]);
  } catch (error) {
    for (const page of context.pages()) {
      console.log(new URL(page.url()).pathname, await page.locator('#desktop-notice:visible,#desktop-target-hint:visible,#desktop-target-dialog [role=alert]:visible,#entryError:visible,#status:visible').allTextContents().catch(()=>[]));
    }
    console.log(errors);
    throw error;
  } finally {
    await context.close();
    await lab.stop();
  }
}

try {
  await run(true);
  await run(false);
} finally {
  await browser.close();
}
