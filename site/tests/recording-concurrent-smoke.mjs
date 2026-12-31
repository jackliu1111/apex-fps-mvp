// node site/tests/recording-concurrent-smoke.mjs SITE HELPER ROOM [--two-rooms]
// Hold the first real PUT until the second clip is handed to the helper.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {copyFile, readdir} from 'node:fs/promises';
import {createServer, request} from 'node:http';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright-core';
import {openRoomMenu, helperLab, until} from './desktop-helper-harness.mjs';

const [site, executable, room] = process.argv.slice(2);
const twoRooms = process.argv.includes('--two-rooms');
const demo = '实战演示.mp4', other = 'B.mp4';
assert.match(room, /^http:\/\/127\.0\.0\.1:\d+$/);
const lab = await helperLab(executable, site, [other]);
await copyFile(new URL('../demo-apex-clip.mp4', import.meta.url), join(lab.watch, demo));
const blocked = Promise.withResolvers(), release = Promise.withResolvers();
let pair;
const proxy = createServer(async (req, res) => {
  if (req.method === 'PUT') {
    blocked.resolve();
    await release.promise;
    if (req.destroyed) return;
  }
  const upstream = request(room + req.url, {method: req.method, headers: {...req.headers, host: new URL(room).host}}, reply => {
    res.writeHead(reply.statusCode, reply.headers);
    reply.pipe(res);
  });
  upstream.on('error', e => res.destroy(e));
  res.on('close', () => upstream.destroy());
  if (!upstream.destroyed) req.pipe(upstream);
});
proxy.listen(0, '127.0.0.1');
await once(proxy, 'listening');
const origin = 'http://127.0.0.1:' + proxy.address().port;
const hosts = [];
async function createRoom() {
  const base = room + '/api/rooms';
  const host = await fetch(base, {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({name: '观察员'})}).then(r => r.json());
  host.base = base + '/' + host.room;
  host.headers = {Authorization: 'Bearer ' + host.token};
  const socket = host.socket = new WebSocket(host.base.replace('http', 'ws') + '/socket');
  hosts.push(host);
  socket.onmessage = e => {const value = JSON.parse(e.data); if (value.members) host.state = value;};
  await once(socket, 'open');
  socket.send(JSON.stringify({token: host.token, p2p: false}));
  await until(() => host.state?.members[0].online);
  return host;
}
const jobs = async () => (await lab.request('staging/deliveries')).jobs;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
async function received(host, job) {
  assert(job.roomId === host.room && job.origin === origin);
  const clip = await until(() => host.state.clips.find(c => c.id === job.clipId && c.ready.every(Boolean)));
  assert.equal(host.state.members.length, 1);
  const chunks = [];
  for (const index of clip.ready.keys()) {
    const response = await until(async () => {
      if (host.state.downloadFocus !== clip.id && !host.state.parallelDownloads?.includes(clip.id)) return;
      const res = await fetch(host.base + '/clips/' + clip.id + '/chunks/' + index, {headers: host.headers});
      if (res.status === 409) {
        await res.body.cancel();
        return;
      }
      return res;
    });
    assert.equal(response.status, 200);
    chunks.push(Buffer.from(await response.arrayBuffer()));
  }
  const data = Buffer.concat(chunks);
  assert.equal(data.length, job.size);
  const original = await fetch('http://' + pair.addr + '/local-api/staging/files/' + job.artifactId, {
    headers: {Origin: site, 'X-Helper-Token': pair.token},
  });
  assert.equal(original.status, 200);
  assert.equal(sha(data), sha(Buffer.from(await original.arrayBuffer())));
  host.socket.send(JSON.stringify({type: 'media_progress', clipId: clip.id, progress: 1, route: 'relay'}));
  console.log('received', data.length, job.requestedRange, job.actualRange, sha(data));
}
const browser = await chromium.launch({channel: 'chrome', timeout: 120_000});
const errors = [], writes = [], analyses = [], submits = [];
try {
  const a = await createRoom(), b = twoRooms ? await createRoom() : a;
  pair = await lab.start();
  const {addr} = pair;
  console.log('Chrome', browser.version(), 'rooms', hosts.length, 'lab', lab.dir);
  const recordings = (await lab.request('recordings')).jobs;
  const id = name => recordings.find(j => j.name === name).id;
  const page = await browser.newPage({viewport: {width: 1440, height: 900}});
  page.setDefaultTimeout(45_000);
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', r => {
    if (r.method() !== 'POST') return;
    const path = new URL(r.url()).pathname;
    if (path === '/local-api/recordings') analyses.push(r.postDataJSON().id);
    if (path === '/local-api/staging/writes') writes.push(r.postDataJSON().scope);
    if (path === '/local-api/staging/deliveries') submits.push(r.postDataJSON().roomId);
  });
  const row = name => page.locator('.rw-open').filter({hasText: name});
  const current = page.locator('.rw-head .rw-phase'), send = page.locator('[data-action=upload]');
  const start = page.locator('input[data-edge=start]');
  const switchTo = async name => {
    await row(name).click();
    await page.locator('.rw-head strong').filter({hasText: name}).waitFor();
    await page.locator('.rw-play:enabled').waitFor({timeout: 240_000});
  };
  const submit = async host => {
    await openRoomMenu(page);
    await send.dblclick();
    const dialog = page.locator('#desktop-target-dialog');
    await dialog.locator('textarea').fill(origin + '/?room=' + host.room + '\n房间口令：' + host.pass);
    await dialog.locator('input').fill('小林');
    await dialog.locator('[type=submit]').click();
  };
  const links = [];
  async function snapshot(label, expectedRoom) {
    assert.equal(await page.evaluate(() => !!document.fullscreenElement), false,
      'double-clicking upload must not put the underlying video in fullscreen');
    assert.equal(await send.count(), 1);
    if (expectedRoom) {
      const href = new URL(await page.locator('#desktop-room').getAttribute('href'));
      links.push([label, href.origin === origin && href.searchParams.get('room') === expectedRoom.room]);
    }
    const view = await page.evaluate(() => {
      const canvas = document.querySelector('[data-wave-canvas]');
      const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
      let green = 0;
      for (let i = 0; i < pixels.length; i += 4) if (pixels[i + 1] - pixels[i] > 45 && pixels[i + 1] - pixels[i + 2] > 25) green++;
      const text = sel => document.querySelector(sel).innerText;
      return {file: text('.rw-head strong'), phase: text('.rw-phase'), badge: text('.rw-badge'), green,
        rows: Array.from(document.querySelectorAll('.rw-open'), el => el.innerText), disabled: document.querySelector('[data-action=upload]').disabled};
    });
    console.log(label, view);
    await page.screenshot({path: join(lab.dir, label + '.png')});
    return view;
  }
  await page.goto(site + '/?helper=' + addr + '&recording=' + id(other), {waitUntil: 'domcontentloaded'});
  await page.locator('.rw-play:enabled').waitFor({timeout: 240_000});
  await start.fill('00:12.04');
  await start.press('Enter');
  await switchTo(demo);
  await submit(a);
  await Promise.race([blocked.promise, delay(60000, null, {ref: false}).then(() => assert.fail('no PUT'))]);
  await current.filter({hasText: /上传 1\/1 · [1-9]\d?%/}).waitFor();
  const original = await snapshot('first', a);
  assert(original.green > 30 && original.disabled);
  await switchTo(other);
  assert.equal(await start.inputValue(), '00:12.04');
  const blank = await snapshot('other');
  assert(!blank.green && !blank.disabled && !blank.badge);
  await submit(b);
  await until(async () => (await jobs()).length === 2);
  await current.filter({hasText: /上传 1\/1/}).waitFor();
  const both = await snapshot('both', b);
  assert(both.disabled);
  await switchTo(demo);
  const pending = (await jobs()).find(j => j.recordingId === id(demo));
  console.log('first still in helper', pending.state, pending.sent, pending.size);
  assert.equal(pending.state, 'uploading');
  assert(pending.sent > 0 && pending.sent < pending.size);
  const switched = await snapshot('switched', a);
  release.resolve();
  await until(async () => (await jobs()).filter(j => j.state === 'complete').length === 2);
  await switchTo(other);
  await current.filter({hasText: '已上传'}).waitFor();
  const complete = await snapshot('complete', b);
  assert(complete.green > 30 && complete.badge === '已上传');
  await switchTo(demo);
  await current.filter({hasText: '已上传'}).waitFor();
  const firstDone = await snapshot('first-complete', a);
  assert(firstDone.green > 30 && firstDone.badge === '已上传');
  const deliveries = await jobs();
  assert.equal(deliveries.length, 2);
  await Promise.all([[demo, a], [other, b]].map(async ([name, host]) => {
    const job = deliveries.find(j => j.recordingId === id(name));
    assert.equal(job.state, 'complete');
    if (name === other) assert.equal(job.requestedRange.start, 12.04);
    await received(host, job);
    assert.equal(host.state.clips.length, twoRooms ? 1 : 2);
  }));
  assert.deepEqual(await readdir(lab.output), []);
  assert.deepEqual(analyses, [id(other), id(demo)]);
  assert.deepEqual(writes, ['staging', 'staging']);
  assert(submits.length === 2 && submits[0] === a.room && submits[1] === b.room);
  assert.deepEqual(errors, []);
  console.log('receipts, clips and analysis counts checked, matching room links', links);
  assert(links.every(([, matches]) => matches), 'room link points to another selection');
  assert(switched.green > 30 && switched.disabled, 'first upload no longer visible');
  console.log('PASS');
} finally {
  release.resolve();
  await browser.close();
  await lab.stop();
  for (const host of hosts) {
    await fetch(host.base + '/leave', {method: 'POST', headers: host.headers});
    host.socket.close();
  }
  proxy.close();
  proxy.closeAllConnections();
}
