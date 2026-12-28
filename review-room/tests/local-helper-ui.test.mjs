import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { createLocalHelperClient, helperDownload } from '../../site/local-helper-client.mjs';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('review-room embeds shared local-helper-client.mjs and mounts before handoff parsing', () => {
  const cutAssets = fs.readFileSync(path.join(root, 'site/cut_assets.go'), 'utf8');
  assert.match(cutAssets, /local-helper-client\.mjs/);

  const roomUI = fs.readFileSync(path.join(root, 'review-room/web/room-local-helper-ui.mjs'), 'utf8');
  assert.match(roomUI, /from "\/cut\/local-helper-client\.mjs"/);

  const roomHtml = fs.readFileSync(path.join(root, 'review-room/web/index.html'), 'utf8');
  assert.match(roomHtml, /id="localHelperToggle"/);
  assert.match(roomHtml, /id="localHelperDialog"/);
  assert.match(roomHtml, /id="localHelperLnaGuide"/);

  const roomJs = fs.readFileSync(path.join(root, 'review-room/web/room.js'), 'utf8');
  const mountIdx = roomJs.indexOf('mountRoomLocalHelperUI');
  const handoffIdx = roomJs.indexOf('const hashParams = new URLSearchParams');
  assert.ok(mountIdx > 0 && handoffIdx > 0, 'both mountRoomLocalHelperUI and handoff parsing must exist');
  assert.ok(mountIdx < handoffIdx, 'local helper fragment extraction must run before handoff hash cleanup');
});

test('auto-cut wires localHelper, sanitized failure reasons, and serializable handle descriptors', async () => {
  const autoCutJs = fs.readFileSync(path.join(root, 'review-room/web/auto-cut.mjs'), 'utf8');
  assert.match(autoCutJs, /localHelper\.pickDirectory\("room-auto-cut"\)/);
  assert.match(autoCutJs, /task\.reason/);

  const clipsJs = fs.readFileSync(path.join(root, 'review-room/web/clips.mjs'), 'utf8');
  assert.match(clipsJs, /toSerializableDescriptor/);
  assert.match(clipsJs, /readFileFromDescriptor/);

  const clientJs = fs.readFileSync(path.join(root, 'site/local-helper-client.mjs'), 'utf8');
  assert.match(clientJs, /createRoomAutoCutDirectoryHandle/);
  assert.match(clientJs, /readFileFromDescriptor/);
});

test('room-cache wires disk cache UI, Range playback, worker backend, and cloud restore', () => {
  const roomHtml = fs.readFileSync(path.join(root, 'review-room/web/index.html'), 'utf8');
  assert.match(roomHtml, /id="localHelperCacheSection"/);
  assert.match(roomHtml, /id="localHelperPickCache"/);
  assert.match(roomHtml, /id="localHelperCacheLimit"/);

  const workerJs = fs.readFileSync(path.join(root, 'review-room/web/opfs-worker.mjs'), 'utf8');
  assert.match(workerJs, /openHelperCacheStore/);
  assert.match(workerJs, /\/local-api\/cache\/clips\/open/);

  const clipsJs = fs.readFileSync(path.join(root, 'review-room/web/clips.mjs'), 'utf8');
  assert.match(clipsJs, /getRoomCacheConfig/);
  assert.match(clipsJs, /createCachedClipMedia/);
  assert.match(clipsJs, /readCachedClipFile/);
  assert.match(clipsJs, /clearRoomCache/);

  const filmstripJs = fs.readFileSync(path.join(root, 'review-room/web/filmstrip.mjs'), 'utf8');
  assert.match(filmstripJs, /local-api\\\/cache\\\//);
});

test('helper UX uses zero-token auto-connect and links auto-cut context cleanly', () => {
  const roomHtml = fs.readFileSync(path.join(root, 'review-room/web/index.html'), 'utf8');
  assert.doesNotMatch(roomHtml, /id="localHelperToken"/);
  assert.doesNotMatch(roomHtml, /id="cutHelperToken"/);
  assert.match(roomHtml, /id="cutOpenHelper"[^>]*aria-controls="localHelperDialog"/);
  assert.doesNotMatch(roomHtml, /id="cut(?:AllowBrowser|HelperGate|HelperRetryBtn|HelperDownload)"/);
  assert.match(roomHtml, /id="localHelperToggle"[^>]*hidden/);
  assert.match(roomHtml, /class="helper-download-link"/);

  const siteHtml = fs.readFileSync(path.join(root, 'site/index.html'), 'utf8');
  assert.doesNotMatch(siteHtml, /id="local-helper-token"/);
  assert.match(siteHtml, /id="local-helper-cap-export"/);
  assert.match(siteHtml, /id="local-helper-cap-watch"/);
  assert.match(siteHtml, /class="helper-download-link"/);

  const landingHtml = fs.readFileSync(path.join(root, 'site/landing.html'), 'utf8');
  assert.doesNotMatch(landingHtml, /id="landing-helper-bar"/);
});

test('review-room/web top-level filenames do not collide with site/ on single-origin deployments', () => {
  const siteEntries = new Set(fs.readdirSync(path.join(root, 'site')));
  const roomEntries = fs.readdirSync(path.join(root, 'review-room/web'));
  const collisions = roomEntries.filter((name) => name !== 'index.html' && siteEntries.has(name));
  assert.deepEqual(collisions, [], `single-origin filename collisions: ${collisions.join(', ')}`);
});

async function roomHelperPanel(t) {
  const hooks = registerHooks({
    resolve(specifier, context, resolve) {
      if (specifier === '/cut/local-helper-client.mjs') return resolve('../../site/local-helper-client.mjs', context);
      return resolve(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const {mountRoomLocalHelperUI} = await import('../web/room-local-helper-ui.mjs');
  const html = fs.readFileSync(path.join(root, 'review-room/web/index.html'), 'utf8');
  const ui = Object.fromEntries([...html.matchAll(/id="(localHelper\w+|browserCache\w+)"/g)]
    .map(([, id]) => [id, {dataset: {}}]));
  ui.localHelperDialog.showModal = () => { ui.localHelperDialog.open = true; };
  ui.localHelperCacheLimit.options = [{value: '8589934592'}];
  ui.localHelperIntro.textContent = html.match(/id="localHelperIntro"[^>]*>([^<]+)/)[1];
  ui.localHelperDownload = {
    firstChild: {textContent: html.match(/id="localHelperDownload"[^>]*>([^<]+)/)[1]},
    get textContent() { return this.firstChild.textContent; },
  };
  globalThis.document = {getElementById: id => ui[id]};
  t.after(() => { delete globalThis.document; });
  return {ui, mountRoomLocalHelperUI};
}

test('the download matches the desktop platform and the release with faster local cuts', () => {
  const prefix = 'https://github.com/jackliu1111/apex-fps-mvp/releases/download/local-helper-v0.6.1/';
  assert.equal(helperDownload('Win32').url, prefix + 'Apex-Local-Helper-Windows-x64.exe');
  assert.equal(helperDownload('MacIntel').url, prefix + 'Apex-Local-Helper-macOS-arm64.zip');
});

test('a working 0.6.0 helper gets an optional local cut update and keeps its controls', async t => {
  const {ui, mountRoomLocalHelperUI} = await roomHelperPanel(t);
  const {render} = mountRoomLocalHelperUI({client: createLocalHelperClient({storage: null})});
  const setup = ui.localHelperIntro.textContent;
  const label = ui.localHelperDownload.textContent;
  const capabilities = ['room-cache', 'room-cache-lifetime', 'room-upload', 'offline-cut'];
  const current = {status: 'connected', version: '0.6.0', capabilities};
  render(current);
  assert.equal(ui.localHelperStatus.textContent, '已连接 · v0.6.0');
  assert.equal(ui.localHelperDownload.hidden, false);
  assert.match(ui.localHelperDownload.textContent, /下载.*0\.6\.1/);
  assert.equal(ui.localHelperIntro.hidden, false);
  assert.match(ui.localHelperIntro.textContent, /本机剪辑.*时长/);
  assert.equal(ui.localHelperCacheSection.hidden, false);
  assert.equal(ui.localHelperDisconnect.hidden, false);
  assert.equal(ui.localHelperFeedback.hidden, true);
  assert.ok(!ui.localHelperDialog.open);

  for (const version of ['0.6.1', '0.6.10', '1.0.0', '', 'dev']) {
    render({...current, version});
    assert.equal(ui.localHelperDownload.hidden, true);
    assert.equal(ui.localHelperIntro.hidden, true);
  }
  render({...current, capabilities: ['room-cache', 'room-cache-lifetime']});
  assert.equal(ui.localHelperDownload.hidden, false);
  assert.equal(ui.localHelperIntro.hidden, true);
  assert.match(ui.localHelperFeedback.textContent, /本次由网页上传/);
  render(current);
  render({status: 'disconnected'});
  assert.equal(ui.localHelperDownload.textContent, label);
  assert.equal(ui.localHelperIntro.textContent, setup);
  assert.equal(ui.localHelperIntro.hidden, false);
});

test('the desktop assistant waits for a first click, explains blocked access, and protects active clips', async t => {
  const {ui, mountRoomLocalHelperUI} = await roomHelperPanel(t);

  const requests = [];
  let running = false;
  const client = createLocalHelperClient({
    storage: null, locationObj: {protocol: 'https:'},
    async fetchImpl(url) {
      const path = new URL(url).pathname;
      requests.push(path);
      if (!running) throw new TypeError('Failed to fetch');
      if (path === '/local-api/pair/auto') return Response.json({
        ok: true, authenticated: true, token: 'test', version: '0.5.0',
        capabilities: ['room-cache', 'room-cache-lifetime'], scopes: {roomCache: {configured: true, name: '录像'}},
      });
      if (path === '/local-api/cache/stats') return Response.json({
        ok: true, configured: true, maxBytes: 8589934592, usedBytes: 1024, clipCount: 1, activeClips: 1,
      });
      return Response.json({ok: false}, {status: 503});
    },
  });
  const view = mountRoomLocalHelperUI({client});
  assert.equal(ui.localHelperDownload.href, helperDownload().url);
  assert.match(ui.localHelperDownload.title, /v0\.6\.1.*(Windows x64|Apple 芯片)/);
  await ui.localHelperToggle.onclick();
  assert.deepEqual(requests, []);
  assert.equal(ui.localHelperConnect.textContent, '连接助手');
  assert.equal(ui.localHelperLnaGuide.hidden, true);
  assert.equal(ui.localHelperCacheSection.hidden, true);
  await ui.localHelperConnect.onclick();
  assert.equal(ui.localHelperLnaGuide.hidden, false);
  assert.equal(ui.localHelperConnect.textContent, '重新连接');
  view.render({...client.getState(), errorCode: 'timeout'});
  assert.equal(ui.localHelperFeedback.textContent, '连接超时，请重试。');
  assert.equal(ui.localHelperLnaGuide.hidden, true);

  running = true;
  await ui.localHelperConnect.onclick();
  assert.equal(ui.localHelperLnaGuide.hidden, true);
  assert.equal(ui.localHelperCacheSection.hidden, false);
  assert.equal(ui.localHelperStatus.textContent, '已连接 · v0.5.0');
  assert.equal(ui.localHelperDownload.hidden, false);
  assert.match(ui.localHelperFeedback.textContent, /本次由网页上传/);
  assert.match(ui.localHelperCacheDir.textContent, /录像.*ApexRoomCache/);
  assert.equal(ui.localHelperClearCache.disabled, true);
  assert.match(ui.localHelperCacheStats.textContent, /使用中 1 段/);
  ui.localHelperCacheLimit.value = '2147483648';
  await ui.localHelperCacheLimit.onchange();
  assert.equal(ui.localHelperCacheLimit.value, '8589934592');
  assert.equal(ui.localHelperCacheResult.dataset.error, 'true');
});
