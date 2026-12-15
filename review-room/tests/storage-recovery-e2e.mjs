import {loopbackPort} from "./loopback-port.mjs";
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright-core');

const ROOT = path.resolve(new URL('../..', import.meta.url).pathname);
const ROOM_PORT = await loopbackPort();
const ROOM_URL = `http://127.0.0.1:${ROOM_PORT}`;

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('Chrome/Chromium binary not found; set CHROME_PATH');
}

async function waitHttp(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storage-recovery-e2e-'));
  const binPath = path.join(tmpDir, 'review-room');

  await new Promise((resolve, reject) => {
    const goBin = fs.existsSync('/opt/homebrew/bin/go') ? '/opt/homebrew/bin/go' : 'go';
    const build = spawn(goBin, ['build', '-o', binPath, '.'], {
      cwd: path.join(ROOT, 'review-room'),
      stdio: 'inherit',
    });
    build.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`go build failed (${code})`))));
  });

  const roomProc = spawn(binPath, [], {
    cwd: path.join(ROOT, 'review-room'),
    env: { ...process.env, REVIEW_ROOM_ADDR: `127.0.0.1:${ROOM_PORT}`, TMPDIR: tmpDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let browser;
  try {
    await waitHttp(`${ROOM_URL}/api/config`);
    browser = await chromium.launch({
      executablePath: findChrome(),
      headless: true,
      args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'],
    });

    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    const ctxC = await browser.newContext();
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();
    const pageC = await ctxC.newPage();
    const errors = [];
    for (const [label, p] of [['A', pageA], ['B', pageB], ['C', pageC]]) {
      p.on('pageerror', (err) => errors.push(`${label}: ${err.message}`));
    }

    // 1. Alice creates a room in relay mode (disable P2P to test server cache lifecycle cleanly)
    await pageA.goto(ROOM_URL);
    await pageA.uncheck('#directEnabled');
    await pageA.fill('#name', 'Alice');
    await pageA.click('#submit');
    await pageA.waitForSelector('#room:not([hidden])');
    await pageA.click('#inviteButton');
    const inviteHref = await pageA.inputValue('#invite');
    const pass = await pageA.inputValue('#sharePass');
    await pageA.click('#inviteDialog [data-close]');

    // 2. Bob joins with rate limit UI check
    await pageB.goto(inviteHref);
    await pageB.uncheck('#directEnabled');
    await pageB.fill('#name', 'Bob');
    await pageB.fill('#pass', pass);
    await pageB.click('#submit');
    await pageB.waitForSelector('#room:not([hidden])');

    // Configure download rate limit (10 MB/s) in Bob's network dialog and verify badge updates
    await pageB.click('#network');
    await pageB.selectOption('#downloadRatePreset', '10');
    await pageB.click('#networkDialog [data-close]');
    const badgeText = await pageB.textContent('#rateControlBadge');
    assert.ok(badgeText.includes('↓10MB/s'), `expected download rate badge, got ${badgeText}`);

    // 3. Alice uploads demo clip -> Bob downloads it into OPFS -> both reach 2/2 ready
    const demoFile = path.join(ROOT, 'site/demo-apex-clip.mp4');
    await pageA.locator('#clipPicker').setInputFiles(demoFile);
    await pageA.waitForFunction(() => document.querySelector('.clip-row'));
    assert.ok(fs.readdirSync(tmpDir,{recursive:true}).some(f=>String(f).endsWith('.part')));
    await pageB.waitForFunction(() => {
      const v = document.getElementById('player');
      return v && !v.hidden && v.videoWidth > 0 && v.duration > 0;
    }, { timeout: 25000 });
    await pageA.waitForFunction(() => document.getElementById('readinessSummary')?.textContent?.includes('2/2'), { timeout: 15000 });

    // 4. Wait past the 5s auto-purge debounce -> server file auto-deletes while Bob keeps playing!
    await new Promise((r) => setTimeout(r, 6500));
    const roomPartFiles = fs.readdirSync(tmpDir, { recursive: true }).filter((f) => String(f).endsWith('.part'));
    assert.equal(roomPartFiles.length, 0, `expected server .part files to auto-purge after all downloaded, found: ${roomPartFiles}`);

    // Verify Bob still has playable video in OPFS after auto-purge (clip NOT removed from playlist!)
    const bobStillPlayable = await pageB.evaluate(() => {
      const v = document.getElementById('player');
      return !v.hidden && v.videoWidth > 0 && document.getElementById('clipCount')?.textContent === '1';
    });
    assert.equal(bobStillPlayable, true, 'Bob must keep playable clip after server auto-purge');

    // 5. Charlie joins late -> sees "服务端中转缓存已清理" -> Bob clicks ONE-CLICK RESTORE (zero file dialog, from OPFS!) -> Charlie receives & plays!
    await pageC.goto(inviteHref);
    await pageC.uncheck('#directEnabled');
    await pageC.fill('#name', 'Charlie');
    await pageC.fill('#pass', pass);
    await pageC.click('#submit');
    await pageC.waitForSelector('#room:not([hidden])');

    // Charlie should see the purged waiting message, and Bob should see the one-click restore button
    await pageC.waitForFunction(() => document.getElementById('receiveStage')?.textContent?.includes('中转缓存已清理'), { timeout: 10000 });
    await pageB.waitForSelector('.clip-restore:not([hidden])', { timeout: 10000 });

    // Bob (NOT original uploader Alice!) clicks 一键补传 -> reads from OPFS with ZERO file picker -> restores to server!
    const puts = [];
    for (const [sender,page] of [['A',pageA],['B',pageB],['C',pageC]]) {
      page.on('response',r=>{ if (r.request().method()==='PUT') puts.push([sender,r.status()]); });
    }
    let pickers=0;
    pageB.on('filechooser',()=>pickers++);
    for(const status of [507,409]) {
      await pageB.route('**/restore',route=>route.fulfill({status,json:{error:'Injected '+status}}),{times:1});
      await pageB.click('.clip-restore');
      await pageB.waitForFunction(()=>!document.querySelector('.clip-restore').disabled);
      assert.equal(pickers,0);
    }
    if (process.env.INTERRUPT_RESTORE) {
      await pageA.close();
      const committed=pageB.waitForResponse(r=>r.request().method()==='PUT' && r.url().endsWith('/chunks/0') && r.status()===204);
      const stalled = Promise.withResolvers();
      await pageB.route('**/chunks/1',route => {
        if (route.request().method()==='PUT') stalled.resolve();
        else return route.continue();
      });
      await pageB.click('.clip-restore');
      await Promise.race([stalled.promise, new Promise((_,reject)=>setTimeout(()=>reject(Error('no second PUT')),10000).unref())]);
      await committed;
      await pageB.reload();
      await pageB.unroute('**/chunks/1');
      await pageB.waitForSelector('.clip-restore:not([hidden])',{timeout:5000});
      await pageB.waitForFunction(()=>document.querySelector('#player').videoWidth>0);
    }
    await pageB.click('.clip-restore');

    // Charlie downloads restored clip and plays real video!
    const charlieVideo = await pageC.waitForFunction(() => {
      const v = document.getElementById('player');
      if (!v || v.hidden || !v.videoWidth || !v.videoHeight || !(v.duration > 0)) return null;
      return { width: v.videoWidth, height: v.videoHeight, duration: v.duration };
    }, { timeout: 25000 });
    const info = await charlieVideo.jsonValue();
    assert.ok(info.width > 0 && info.height > 0 && info.duration > 0, `Charlie playback failed: ${JSON.stringify(info)}`);

    assert.equal(puts.length,2);
    assert.ok(puts.length && puts.every(([who,status])=>who==='B' && status===204),JSON.stringify(puts));
    await pageC.waitForFunction(n=>document.querySelector('#readinessSummary').textContent.includes(n),process.env.INTERRUPT_RESTORE?'2/2':'3/3');
    await pageC.evaluate(()=>document.querySelector('#player').play());
    await pageC.waitForFunction(()=>document.querySelector('#player').currentTime>0.1);
    console.log('restore PUTs',puts);
    assert.deepEqual(errors, [], `unexpected page errors: ${errors.join('; ')}`);
    console.log('PASS storage-recovery E2E:', JSON.stringify(info));
  } finally {
    await browser?.close();
    roomProc.kill('SIGTERM');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
