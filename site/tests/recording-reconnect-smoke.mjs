// A running tab must recover from a new helper process on the same port.
// Never replay a prior analysis, upload, or binding in response to a 401.
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {stat} from 'node:fs/promises';
import {chromium} from 'playwright-core';
import {helperLab, until} from './desktop-helper-harness.mjs';

const [site, executable] = process.argv.slice(2);
const lab = await helperLab(executable, site, ['B.mp4']);
const browser = await chromium.launch({channel:'chrome', timeout:120000});
try {
  const first = await lab.start();
  const {jobs:[{id}]} = await lab.request('recordings');
  const page = await browser.newPage({viewport:{width:1280, height:800}});
  const pairs = [], posts = [], errors = [];
  page.on('response', res => {
    const {origin, pathname} = new URL(res.url());
    if (pathname === '/local-api/pair/auto') pairs.push([origin,res.status()]);
    else if (pathname.startsWith('/local-api/') && res.request().method()==='POST') posts.push(pathname);
  });
  page.on('pageerror',e=>errors.push(e.message));
  await page.goto(site+'/?helper='+first.addr+'&recording='+id, {waitUntil:'domcontentloaded'});
  await page.locator('.rw-play:enabled').waitFor({timeout:240000});
  const start = page.locator('[data-edge=start]');
  const original = await start.inputValue();
  await start.press('Shift+ArrowUp');
  await start.blur();
  const changed = await start.inputValue();
  assert.notEqual(changed,original);
  const record = join(lab.config+'.analysis',id+'.json');
  const before = await stat(record);
  assert.deepEqual(posts, ['/local-api/recordings']);
  console.log('Chrome',browser.version(),'initial pairing',pairs,'adjusted',changed,'lab',lab.dir);
  const next = await lab.start({listenPort:Number(first.addr.split(':')[1])});
  assert.notEqual(next.token, first.token);
  assert.equal(next.addr, first.addr);
  try {
    await until(()=>pairs.length>=2,20000);
    await page.locator('.rw-play:enabled').waitFor({timeout:45000});
    assert.equal(await start.inputValue(), changed);
    await page.locator('.rw-play').click();
    await page.locator('.rw-stage[data-playing=true]').waitFor();
    assert.equal((await stat(record)).mtimeMs, before.mtimeMs);
    assert.deepEqual(pairs,Array(2).fill(['http://'+first.addr,200]));
    assert.deepEqual(posts,['/local-api/recordings']);
    assert.deepEqual(errors,[]);
    console.log('PASS paired to same helper, boundary retained, playback and record unchanged',pairs,posts);
  } finally {
    console.log('connections',pairs,'actions',posts,'message',await page.locator('.rw-message').textContent().catch(()=>null));
  }
} finally {
  await browser.close();
  await lab.stop();
}
