import {exerciseLocalCopy} from "./workspace-local-copy.mjs";
import {loopbackPort} from "./loopback-port.mjs";
import {exerciseReuse} from "./workspace-reuse.mjs";
import {exerciseTransfers,exerciseFaults} from "./workspace-faults.mjs";
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright-core');

const ROOT = path.resolve(new URL('../..', import.meta.url).pathname);
const SITE_PORT = await loopbackPort();
const ROOM_PORT = await loopbackPort();
const SITE_URL = `http://127.0.0.1:${SITE_PORT}`;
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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-direct-e2e-'));
  const binPath = path.join(tmpDir, 'review-room');

  // 1. Build review-room Go binary
  await new Promise((resolve, reject) => {
    const goBin = fs.existsSync('/opt/homebrew/bin/go') ? '/opt/homebrew/bin/go' : 'go';
    const build = spawn(goBin, ['build', '-o', binPath, '.'], {
      cwd: path.join(ROOT, 'review-room'),
      stdio: 'inherit',
    });
    build.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`go build failed (${code})`))));
  });

  // 2. Start review-room server & site static server on separate loopback ports (cross-origin!)
  const roomProc = spawn(binPath, [], {
    cwd: path.join(ROOT, 'review-room'),
    env: { ...process.env, REVIEW_ROOM_ADDR: `127.0.0.1:${ROOM_PORT}`, TMPDIR: tmpDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const siteProc = spawn('python3', [path.join(ROOT, 'model_web_ui/browser.prototype/serve.py'), '--port', String(SITE_PORT)], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let browser;
  try {
    await Promise.all([waitHttp(`${ROOM_URL}/api/config`), waitHttp(`${SITE_URL}/index.html`)]);
    browser = await chromium.launch({
      executablePath: findChrome(),
      headless: true,
      args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'],
    });
    const context = await browser.newContext();
    const sitePage = await context.newPage();
    const errors = [];
    const sourceUpdates = [];
    sitePage.on('websocket', socket => socket.on('framesent', ({payload}) => {
      const update = JSON.parse(payload.toString());
      if (update.type === 'upload_sources') sourceUpdates.push(update);
    }));
    sitePage.on('pageerror', (err) => errors.push(`site pageerror: ${err.message}`));

    // Load site with cross-origin reviewRoomOrigin override
    await sitePage.goto(`${SITE_URL}/index.html?reviewRoomOrigin=${encodeURIComponent(ROOM_URL)}`, { waitUntil: 'domcontentloaded' });

    // Import demo-apex-clip.mp4 into the local clipping workspace
    const demoFile = path.join(ROOT, 'site/demo-apex-clip.mp4');
    await sitePage.locator('#files').setInputFiles(demoFile);

    // Wait for video loaded & quick-manual enabled, then add a manual clip (no local export directory picked!)
    await sitePage.waitForFunction(() => {
      const btn = document.getElementById('quick-manual');
      return btn && !btn.disabled;
    }, { timeout: 20000 });
    await sitePage.click('#quick-manual');

    await sitePage.waitForFunction(() => {
      const btn = document.getElementById('upload-to-room-btn');
      return btn && !btn.disabled;
    }, { timeout: 10000 });

    // Trigger direct upload -> Create New Room
    await sitePage.click('#upload-to-room-btn');
    await sitePage.waitForSelector('#room-upload-dialog[open]');
    const firstId = await sitePage.locator('#room-upload-clip-list input:checked').inputValue();
    await sitePage.click('#room-upload-mode-create');
    await sitePage.fill('#room-upload-nickname', 'ApexHost');
    await sitePage.click('#room-upload-submit');

    // Wait for clip 1 to finish Mediabunny OPFS encode + cross-origin upload to review-room!
    await sitePage.waitForFunction(() => {
      const items = document.querySelectorAll('#room-upload-tasks .room-upload-task.is-completed');
      return items.length >= 1;
    }, { timeout: 45000 });

    const tray = sitePage.locator('#room-upload-tray');
    const toggle = sitePage.locator('#room-upload-tray-toggle');
    async function checkWorkspaceUnobstructed() {
      for (const id of ['export', 'export-format', 'upload-to-room-btn']) {
        assert.ok(await sitePage.locator('#' + id).evaluate(el => {
          const r = el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
        }), id + ' should be reachable while uploads run in the background');
      }
      assert.ok(await toggle.isVisible());
      assert.ok(await tray.isHidden());
    }
    await checkWorkspaceUnobstructed();
    await toggle.click();
    await sitePage.locator('#room-upload-open-room').waitFor();
    await sitePage.keyboard.press('Escape');
    await checkWorkspaceUnobstructed();
    await toggle.click();

    // Consume the handoff but lose the HTTP response. The same attempt must
    // rejoin the pending seat and must not allocate a second viewer.
    const consumed=Promise.withResolvers();
    await context.route('**/handoff',async route=>{
      const response=await route.fetch();
      consumed.resolve(await response.json());
      await route.abort();
    });
    const [lost] = await Promise.all([context.waitForEvent('page'),sitePage.click('#room-upload-open-room')]);
    const pending=await consumed.promise;
    await lost.close();
    await context.unroute('**/handoff');
    // Open review-room via one-time #handoff link
    const [roomPage] = await Promise.all([
      context.waitForEvent('page'),
      sitePage.click('#room-upload-open-room'),
    ]);
    roomPage.on('pageerror', (err) => errors.push(`room pageerror: ${err.message}`));
    await roomPage.waitForSelector('#room:not([hidden])', { timeout: 15000 });

    // Verify URL hash #handoff was stripped cleanly
    const member = await roomPage.evaluate(()=>JSON.parse(sessionStorage.getItem('review-room.session.'+new URLSearchParams(location.search).get('room'))).member);
    assert.ok(member===pending.member,'lost response must recover the same seat');
    const finalHash = await roomPage.evaluate(() => location.hash);
    assert.equal(finalHash, '', '#handoff fragment must be stripped after redemption');

    // Verify uploaded clip plays in review-room with real decoded video dimensions & duration!
    const videoInfo = await roomPage.waitForFunction(() => {
      const v = document.getElementById('player');
      if (!v || v.hidden || !v.videoWidth || !v.videoHeight || !(v.duration > 0)) return null;
      return { width: v.videoWidth, height: v.videoHeight, duration: v.duration, clipCount: document.getElementById('clipCount')?.textContent };
    }, { timeout: 25000 });
    const info = await videoInfo.jsonValue();
    assert.ok(info.width > 0 && info.height > 0 && info.duration > 0, `unexpected video info: ${JSON.stringify(info)}`);
    assert.equal(info.clipCount, '1');
    await roomPage.click('#network');
    await roomPage.getByText('连接详情', {exact: true}).click();
    assert.equal(await roomPage.locator('#networkMode').innerText(), '服务器中转');
    assert.equal(await roomPage.locator('#relayHost').innerText(), '中转地址 · ' + new URL(ROOM_URL).host);
    await roomPage.click('#networkDialog [data-close]');

    // Verify silent one-click 2nd clip upload from site/ (NO modal!) arrives in the already-open room without disconnecting host!
    await sitePage.click('#upload-to-room-btn');
    await checkWorkspaceUnobstructed();
    const dialogStillClosed = await sitePage.evaluate(() => !document.getElementById('room-upload-dialog').open);
    assert.equal(dialogStillClosed, true, '2nd upload to bound room must not open modal dialog');

    await sitePage.waitForFunction(() => {
      return document.querySelectorAll('#room-upload-tasks .room-upload-task.is-completed').length >= 2;
    }, { timeout: 45000 });

    await roomPage.waitForFunction(() => document.getElementById('clipCount')?.textContent === '2', { timeout: 15000 });
    const hostStillConnected = await roomPage.evaluate(() => document.getElementById('connection')?.textContent);
    assert.equal(hostStillConnected, '已连接', 'host tab must stay connected during background workspace upload');

    assert.equal(info.width,960); assert.equal(info.height,540); assert.ok(Math.abs(info.duration-5)<0.25);
    async function checkRoomPlayback() {
      await roomPage.click('#playToggle[aria-label="播放"]');
      await roomPage.waitForFunction(() => {
        const video = document.querySelector('#player');
        return !video.paused && video.currentTime > 0.2 &&
          video.webkitAudioDecodedByteCount > 0 && video.webkitDecodedFrameCount > 0;
      });
      await roomPage.click('#playToggle[aria-label="暂停"]');
      await roomPage.waitForSelector('#playToggle[aria-label="播放"]');
    }
    await checkRoomPlayback();
    // Change both the interval and container, then use the bound-room batch menu.
    const wave = await sitePage.locator('#prediction-wave').boundingBox();
    await sitePage.mouse.click(wave.x + wave.width * 0.57, wave.y + wave.height / 2);
    await sitePage.click('#quick-manual');
    await sitePage.selectOption('#export-format','webm');
    await sitePage.click('#upload-to-room-menu-btn');
    assert.ok(await sitePage.isChecked('#room-upload-mode-join'));
    const inputs=sitePage.locator('#room-upload-clip-list input');
    assert.ok(await inputs.count()>=2);
    assert.equal(await sitePage.locator('#room-upload-clip-list input:checked').count(),1);
    await sitePage.locator('#room-upload-clip-list input[value="'+firstId+'"]').check();
    assert.equal(await sitePage.locator('#room-upload-clip-list input:checked').count(),2);
    const registrations=[];
    sitePage.on('request',req=>{
      if(req.method()==='POST' && req.url().endsWith('/clips')) registrations.push(req.postDataJSON());
    });
    await sitePage.click('#room-upload-submit');
    await sitePage.waitForFunction(()=>document.querySelectorAll('.room-upload-task.is-completed').length===4);
    await roomPage.waitForFunction(()=>document.querySelector('#clipCount').textContent==='4');
    assert.equal(registrations.length,2);
    assert.notEqual(registrations[0].fingerprint,registrations[1].fingerprint);
    assert.ok(registrations.every(m=>m.name.endsWith('.webm') && m.width===960 && m.height===540 && Math.abs(m.duration-5)<0.25));
    await roomPage.locator('.clip-select').last().click();
    await roomPage.waitForFunction(()=>document.querySelector('.clip-row:last-child.is-active') && document.querySelector('#player').videoWidth===960);
    await checkRoomPlayback();
    console.log('PASS distinct WebM selections', registrations.map(m=>m.duration));
    const announced = new Set(), finished = new Set();
    for (const {clipId, clipIds} of sourceUpdates) {
      assert.ok(clipId && Array.isArray(clipIds), 'each update must identify its clip and keep the legacy list');
      (clipIds.includes(clipId) ? announced : finished).add(clipId);
    }
    assert.equal(announced.size, 4);
    assert.deepEqual(finished, announced);

    // Commit registration but withhold the response until the user cancels.
    const releaseResponse=Promise.withResolvers();
    await sitePage.route('**/clips',async route=>{
      const response=await route.fetch();
      await releaseResponse.promise;
      await route.fulfill({response});
    });
    await sitePage.click('#upload-to-room-btn');
    await roomPage.waitForFunction(()=>document.querySelector('#clipCount').textContent==='5');
    await checkWorkspaceUnobstructed();
    await toggle.click();
    await sitePage.locator('.room-upload-task.is-uploading button').click();
    await sitePage.waitForSelector('.room-upload-task.is-cancelled');
    await roomPage.waitForFunction(()=>document.querySelector('#clipCount').textContent==='4');
    releaseResponse.resolve();
    await sitePage.unrouteAll({behavior:'wait'});
    console.log('PASS cancel while registration response pending');
    await exerciseLocalCopy(browser, ROOM_URL);
    await exerciseReuse(sitePage,tmpDir);
    await exerciseTransfers(sitePage,browser,ROOM_URL,demoFile);
    await exerciseFaults(sitePage,ROOM_URL);
    assert.deepEqual(errors, [], `unexpected page errors: ${errors.join('; ')}`);
    console.log('PASS workspace-direct-upload E2E:', JSON.stringify(info));
  } finally {
    await browser?.close();
    roomProc.kill('SIGTERM');
    siteProc.kill('SIGTERM');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
