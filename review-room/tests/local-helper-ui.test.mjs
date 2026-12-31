import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { createLocalHelperClient, helperDownload, HELPER_VERSION } from '../../site/local-helper-client.mjs';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('review-room embeds minimal shared modules from RoomCutAssets and preserves full CutAssets', () => {
  const roomCutAssets = fs.readFileSync(path.join(root, 'site/room_cut_assets.go'), 'utf8');
  assert.match(roomCutAssets, /local-helper-client\.mjs/);
  assert.match(roomCutAssets, /recording-client\.mjs/);
  assert.match(roomCutAssets, /recording-delivery-status\.mjs/);
  assert.match(roomCutAssets, /media-time\.mjs/);
  assert.match(roomCutAssets, /ui-feedback\.mjs/);
  assert.doesNotMatch(roomCutAssets, /onnx|wasm|mediabunny|browser-analysis|browser-export|inference-worker|recording-workspace|auto-cut-files/);

  const embedded = new Set(
    [...roomCutAssets.matchAll(/^\/\/go:embed (.+)$/gm)].flatMap(match => match[1].trim().split(/\s+/)),
  );
  const webDir = path.join(root, 'review-room/web');
  for (const name of fs.readdirSync(webDir)) {
    if (!/\.(?:m?js)$/.test(name)) continue;
    const text = fs.readFileSync(path.join(webDir, name), 'utf8');
    for (const [, mod] of text.matchAll(/(?:import|export)[\s\S]*?from\s+["']\/cut\/([^"']+)["']/g)) {
      assert.ok(embedded.has(mod), `review-room/web/${name} imports /cut/${mod}, missing from site/room_cut_assets.go`);
    }
  }

  const cutAssets = fs.readFileSync(path.join(root, 'site/cut_assets.go'), 'utf8');
  assert.match(cutAssets, /fmn10-tf256\.onnx|assets\/efficientsed\/\*\.onnx/);
  assert.match(cutAssets, /assets\/vendor/);
  assert.match(cutAssets, /recording-delivery-status\.mjs/);

  const roomUI = fs.readFileSync(path.join(root, 'review-room/web/room-local-helper-ui.mjs'), 'utf8');
  assert.match(roomUI, /from "\/cut\/local-helper-client\.mjs"/);

  const roomHtml = fs.readFileSync(path.join(root, 'review-room/web/index.html'), 'utf8');
  assert.match(roomHtml, /id="localHelperToggle"/);
  assert.match(roomHtml, /id="localHelperDialog"/);
  assert.match(roomHtml, /id="roomAutoUpload"/);
  assert.match(roomHtml, /<a id="openMainWorkspace"[^>]*target="_blank"[^>]*rel="noopener noreferrer"/);
  assert.doesNotMatch(roomHtml, /<a id="openMainWorkspace"[^>]*\bhidden\b/);
  assert.match(roomHtml, /<a id="chooseCut"[^>]*target="_blank"[^>]*rel="noopener noreferrer"/);
  assert.doesNotMatch(roomHtml, /id="(?:roomPick|roomWorkspace|cutDialog|autoCut|cutActivity|updateWatch)"|recording-workspace\.css/);

  const roomRecordings = fs.readFileSync(path.join(root, 'review-room/web/room-recordings.mjs'), 'utf8');
  assert.match(roomRecordings, /from "\/cut\/recording-delivery-status\.mjs"/);
  assert.doesNotMatch(roomRecordings, /recording-workspace\.mjs/);

  const roomJs = fs.readFileSync(path.join(root, 'review-room/web/room.js'), 'utf8');
  const mountIdx = roomJs.indexOf('mountRoomLocalHelperUI');
  const handoffIdx = roomJs.indexOf('const hashParams = new URLSearchParams');
  assert.ok(mountIdx > 0 && handoffIdx > 0, 'both mountRoomLocalHelperUI and handoff parsing must exist');
  assert.ok(mountIdx < handoffIdx, 'local helper fragment extraction must run before handoff hash cleanup');
});

test('existing saved file handles remain readable after removing in-room browser cutter', async () => {
  assert.equal(fs.existsSync(path.join(root, 'review-room/web/auto-cut.mjs')), false);
  assert.equal(fs.existsSync(path.join(root, 'review-room/web/auto-cut-engine.mjs')), false);
  assert.equal(fs.existsSync(path.join(root, 'review-room/web/manual-cut.mjs')), false);
  assert.equal(fs.existsSync(path.join(root, 'review-room/web/manual-cut-engine.mjs')), false);
  assert.equal(fs.existsSync(path.join(root, 'review-room/web/manual-cut-staging.mjs')), false);

  const clipsJs = fs.readFileSync(path.join(root, 'review-room/web/clips.mjs'), 'utf8');
  assert.match(clipsJs, /toSerializableDescriptor/);
  assert.match(clipsJs, /readFileFromDescriptor/);
  assert.doesNotMatch(clipsJs, /auto-cut|autoCut|mountAutoCut/);

  const clientJs = fs.readFileSync(path.join(root, 'site/local-helper-client.mjs'), 'utf8');
  assert.match(clientJs, /readFileFromDescriptor/);
});

test('room-cache wires disk cache UI, Range playback, worker backend, and cloud restore', () => {
  const roomHtml = fs.readFileSync(path.join(root, 'review-room/web/index.html'), 'utf8');
  assert.match(roomHtml, /id="localHelperCacheSection"/);
  assert.match(roomHtml, /id="localHelperPickCache"/);
  assert.match(roomHtml, /id="localHelperClearCache"/);
  assert.doesNotMatch(roomHtml, /id="(?:localCuts|assistantUploads|localHelperCacheLimit)"/);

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

test('helper UX uses zero-token auto-connect without in-room cut dialog', () => {
  const roomHtml = fs.readFileSync(path.join(root, 'review-room/web/index.html'), 'utf8');
  assert.doesNotMatch(roomHtml, /id="localHelperToken"/);
  assert.doesNotMatch(roomHtml, /id="cutHelperToken"/);
  assert.doesNotMatch(roomHtml, /id="cut(?:Dialog|OpenHelper|AllowBrowser|HelperGate|HelperRetryBtn|HelperDownload)"/);
  assert.match(roomHtml, /id="localHelperToggle"[^>]*hidden/);
  assert.match(roomHtml, /class="helper-download-link"/);

  const siteHtml = fs.readFileSync(path.join(root, 'site/index.html'), 'utf8');
  assert.doesNotMatch(siteHtml, /id="local-helper-token"/);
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
      if (specifier.startsWith('/cut/')) return resolve('../../site/' + specifier.slice(5), context);
      return resolve(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const {mountRoomLocalHelperUI} = await import('../web/room-local-helper-ui.mjs');
  const html = fs.readFileSync(path.join(root, 'review-room/web/index.html'), 'utf8');
  const ui = Object.fromEntries([...html.matchAll(/id="(localHelper\w+|browserCache\w+|openBrowserCache|cacheDialog\w*)"/g)]
    .map(([, id]) => [id, {dataset: {}}]));
  ui.cacheDialog.showModal = () => { ui.cacheDialog.open = true; };
  ui.cacheDialog.append = () => { throw new Error('browserCachePanel must not move between dialogs'); };
  ui.localHelperDialog.showModal = () => { ui.localHelperDialog.open = true; };
  globalThis.document = {getElementById: id => ui[id]};
  t.after(() => { delete globalThis.document; });
  return {ui, mountRoomLocalHelperUI};
}

test('download follows the current public release and desktop platform', () => {
  const prefix = 'https://github.com/jackliu1111/apex-fps-mvp/releases/download/local-helper-v' + HELPER_VERSION + '/';
  assert.equal(helperDownload('Win32').url, prefix + 'Apex-Local-Helper-Windows-x64.exe');
  assert.equal(helperDownload('MacIntel').url, prefix + 'Apex-Local-Helper-macOS-arm64.zip');
});

test('older helpers keep cache controls but cannot start obsolete recording modes', async t => {
  const {ui, mountRoomLocalHelperUI} = await roomHelperPanel(t);
  const {render} = mountRoomLocalHelperUI({client: createLocalHelperClient({storage: null})});
  const capabilities = ['room-cache', 'room-cache-lifetime', 'room-upload', 'offline-cut'];
  render({status: 'connected', version: '0.6.1', capabilities});
  assert.equal(ui.localHelperSetup.hidden, false);
  assert.equal(ui.localHelperConnect.hidden, true);
  assert.equal(ui.localHelperCacheSection.hidden, false);
  assert.equal(ui.localHelperWatch.hidden, true);
  assert.equal(ui.localHelperCacheDir.textContent, '未设置助手缓存目录');
  assert.equal(ui.localHelperCacheStats.textContent, '设置目录后可清理闲置缓存');
  assert.equal(ui.localHelperClearCache.disabled, true);
  assert.equal(ui.localHelperStatus.textContent, '已连接 · v0.6.1');
  assert.equal(ui.localHelperIntro.hidden, false);
  assert.equal(ui.localHelperLnaGuide.hidden, true);
  assert.equal(ui.localHelperDisconnect.hidden, false);
  assert.equal(ui.browserCachePanel.hidden, false);
  assert.match(ui.localHelperFeedback.textContent, /更新助手/);
  assert.equal(ui.localHelperFeedback.dataset.tone, 'info');
  render({status: 'connected', version: '0.7.0', capabilities: ['recording-watch', 'room-cache']});
  assert.equal(ui.localHelperStatus.textContent, '已连接 · v0.7.0');
  assert.equal(ui.localHelperSetup.hidden, false);
  assert.equal(ui.localHelperIntro.hidden, false);
  assert.equal(ui.localHelperWatch.hidden, true);
  assert.match(ui.localHelperFeedback.textContent, /更新助手/);
  render({status: 'connected', capabilities: ['recording-watch', 'room-cache', 'staging', 'auto-upload'],
    scopes: {watch: {name: '录像'}}});
  assert.equal(ui.localHelperStatus.textContent, '已连接');
  assert.equal(ui.localHelperSetup.hidden, true);
  assert.equal(ui.localHelperIntro.hidden, true);
  assert.equal(ui.localHelperLnaGuide.hidden, true);
  assert.equal(ui.localHelperDisconnect.hidden, false);
  assert.equal(ui.localHelperWatch.hidden, false);
  assert.equal(ui.localHelperWatchDir.textContent, '录像');
  assert.equal(ui.localHelperFeedback.hidden, true);
  assert.ok(!ui.localHelperDialog.open);
});

test('helper mode and workspace URL builders enforce capability consistency and safe HTTP URLs', async t => {
  const hooks = registerHooks({
    resolve(specifier, context, resolve) {
      if (specifier.startsWith('/cut/')) return resolve('../../site/' + specifier.slice(5), context);
      return resolve(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const {getHelperMode, buildWorkspaceUrl} = await import('../web/room-local-helper-ui.mjs');
  const watchOnly = getHelperMode({status: 'connected', capabilities: ['recording-watch', 'room-cache']});
  assert.equal(watchOnly.canPickRecordings, false);
  assert.equal(watchOnly.canAutoUpload, false);
  assert.equal(watchOnly.needsUpgrade, true);
  const full = getHelperMode({status: 'connected', capabilities: ['recording-watch', 'staging', 'auto-upload']});
  assert.equal(full.canPickRecordings, true);
  assert.equal(full.canAutoUpload, true);
  assert.equal(full.needsUpgrade, false);

  const connected = {status: 'connected', addr: '127.0.0.1:18795', workspaceUrl: 'http://127.0.0.1:8793/'};
  assert.equal(
    buildWorkspaceUrl({state: connected, roomId: 'abcdefghijklmnop', loc: {origin: 'https://review.example', pathname: '/review/'}, backHref: 'https://fallback.example/'}),
    'http://127.0.0.1:8793/?room=abcdefghijklmnop&helper=127.0.0.1%3A18795',
  );
  assert.equal(
    buildWorkspaceUrl({state: {...connected, workspaceUrl: 'javascript:alert(1)'}, roomId: 'room1', loc: {origin: 'https://review.example', pathname: '/review/'}, backHref: 'https://fallback.example/'}),
    'https://review.example/?room=room1&helper=127.0.0.1%3A18795',
  );
  assert.equal(
    buildWorkspaceUrl({state: {...connected, workspaceUrl: 'data:text/html,hi'}, roomId: 'room2', loc: {origin: 'https://review.example', pathname: '/'}, backHref: 'https://fallback.example/'}),
    'https://fallback.example/?room=room2&helper=127.0.0.1%3A18795',
  );
  assert.equal(
    buildWorkspaceUrl({state: {status: 'disconnected'}, roomId: 'room3', loc: {origin: 'https://review.example', pathname: '/'}, backHref: 'file:///etc/passwd'}),
    '',
  );
});

test('browser cache dialog stays independent without moving DOM nodes across dialogs', async t => {
  const {ui, mountRoomLocalHelperUI} = await roomHelperPanel(t);
  mountRoomLocalHelperUI({client: createLocalHelperClient({storage: null})});
  ui.openBrowserCache.onclick();
  assert.equal(ui.cacheDialog.open, true);
  assert.equal(ui.browserCachePanel.hidden, false);
});

test('no background probe without pairing and no fallback to arbitrary local ports', async t => {
  const {ui, mountRoomLocalHelperUI} = await roomHelperPanel(t);
  const calls = [];
  const client = createLocalHelperClient({
    storage: null, locationObj: {protocol: 'https:'},
    async fetchImpl(url) {
      calls.push(new URL(url).origin);
      throw new TypeError('Failed to fetch');
    },
  });
  const view = mountRoomLocalHelperUI({client, search: '?helper=example.com:18888'});
  await view.reconnect();
  await ui.localHelperToggle.onclick();
  assert.deepEqual(calls, []);
  assert.equal(ui.browserCachePanel.hidden, false);
  assert.equal(ui.localHelperConnect.textContent, '连接助手');
  const explicit = mountRoomLocalHelperUI({client, search: '?helper=127.0.0.1:18888'});
  await explicit.reconnect();
  assert(calls.length);
  assert.deepEqual([...new Set(calls)], ['http://127.0.0.1:18888']);
  assert.equal(ui.localHelperConnect.textContent, '重新连接');
  assert.equal(ui.localHelperFeedback.dataset.error, 'true');
  assert.equal(ui.localHelperFeedback.dataset.tone, 'error');
  assert.match(ui.localHelperFeedback.textContent, /允许浏览器访问本地网络/);
  view.render({...client.getState(), errorCode: 'timeout'});
  assert.equal(ui.localHelperFeedback.textContent, '连接超时，请重试。');
});

test('changing the watch directory uses the read-only scope and cache failures are visible', async t => {
  const {ui, mountRoomLocalHelperUI} = await roomHelperPanel(t);
  const picked = [];
  let cleanup;
  const client = createLocalHelperClient({
    storage: null, locationObj: {protocol: 'https:'},
    async fetchImpl(url, options) {
      const path = new URL(url).pathname;
      if (path === '/local-api/pair/auto') return Response.json({
        ok: true, authenticated: true, token: 'test', version: '0.7.0',
        capabilities: ['room-cache', 'room-cache-lifetime', 'recording-watch', 'auto-upload', 'staging'],
        scopes: {roomCache: {configured: true, name: '磁盘'}},
      });
      if (path === '/local-api/pick-dir') {
        picked.push(JSON.parse(options.body).scope);
        return Response.json({ok: true, scopes: {watch: {configured: true, name: '录像'}}});
      }
      if (path === '/local-api/cache/stats') return Response.json({
        ok: true, configured: true, maxBytes: 8589934592, usedBytes: 524698663, clipCount: 1, activeClips: 1,
      });
      if (path === '/local-api/cache/idle' && cleanup) return Response.json({ok:true, ...cleanup});
      return Response.json({ok: false}, {status: 503});
    },
  });
  mountRoomLocalHelperUI({client});
  await ui.localHelperConnect.onclick();
  assert.match(ui.localHelperCacheDir.textContent, /磁盘.*ApexRoomCache/);
  assert.match(ui.localHelperCacheStats.textContent, /使用中 1 段/);
  await ui.localHelperPickWatch.onclick();
  assert.equal(ui.localHelperWatchDir.textContent, '录像');
  await ui.localHelperPickCache.onclick();
  assert.deepEqual(picked, ['watch', 'room-cache']);
  await ui.localHelperClearCache.onclick();
  assert.equal(ui.localHelperCacheResult.dataset.error, 'true');
  assert.equal(ui.localHelperClearCache.disabled, false);
  assert.match(ui.localHelperCacheStats.textContent, /524.7 MB/);
  cleanup = {removed:0, activeClips:1};
  await ui.localHelperClearCache.onclick();
  assert.match(ui.localHelperCacheResult.textContent, /正在使用/);
  cleanup = {removed:1, cleanupMessage:'已清理 612.0 MB，524.7 MB 正在使用'};
  await ui.localHelperClearCache.onclick();
  assert.equal(ui.localHelperCacheResult.textContent, cleanup.cleanupMessage);
  assert.equal(ui.localHelperCacheResult.dataset.error, 'false');
});

test('unified helper dialog shows version, disconnect action, LNA guide, and unset cache hint', async t => {
  const {ui, mountRoomLocalHelperUI} = await roomHelperPanel(t);
  let disconnectCalls = 0;
  const client = createLocalHelperClient({
    storage: null,
    locationObj: {protocol: 'https:'},
    async fetchImpl(url) {
      const pathname = new URL(url).pathname;
      if (pathname === '/local-api/pair/auto') return Response.json({
        ok: true, authenticated: true, token: 'tok', version: '0.7.2',
        capabilities: ['room-cache', 'room-cache-lifetime', 'recording-watch', 'auto-upload', 'staging'],
        scopes: {roomCache: {configured: false}},
      });
      if (pathname === '/local-api/cache/stats') return Response.json({
        ok: true, configured: false, maxBytes: 0, usedBytes: 0, clipCount: 0, activeClips: 0,
      });
      return Response.json({ok: false}, {status: 404});
    },
  });
  const realDisconnect = client.disconnect.bind(client);
  client.disconnect = () => { disconnectCalls++; return realDisconnect(); };

  const view = mountRoomLocalHelperUI({client});
  // Initial disconnected state: intro visible, LNA guide visible & collapsed, disconnect hidden
  assert.equal(ui.localHelperStatus.textContent, '未连接');
  assert.equal(ui.localHelperIntro.hidden, false);
  assert.equal(ui.localHelperLnaGuide.hidden, false);
  assert.equal(ui.localHelperLnaGuide.open, false);
  assert.equal(ui.localHelperDisconnect.hidden, true);
  assert.equal(ui.localHelperFooter.hidden, true);

  // LNA error auto-opens the troubleshooting guide; other errors keep it collapsed
  view.render({status: 'error', errorCode: 'lna_blocked_or_not_running', capabilities: []});
  assert.equal(ui.localHelperLnaGuide.hidden, false);
  assert.equal(ui.localHelperLnaGuide.open, true);
  view.render({status: 'error', errorCode: 'timeout', capabilities: []});
  assert.equal(ui.localHelperLnaGuide.hidden, false);
  assert.equal(ui.localHelperLnaGuide.open, false);

  // Connected with unconfigured cache: shows version, hides intro/LNA guide, shows unset cache hint & disconnect
  await ui.localHelperConnect.onclick();
  assert.equal(ui.localHelperStatus.textContent, '已连接 · v0.7.2');
  assert.equal(ui.localHelperStatus.dataset.state, 'connected');
  assert.equal(ui.localHelperIntro.hidden, true);
  assert.equal(ui.localHelperLnaGuide.hidden, true);
  assert.equal(ui.localHelperLnaGuide.open, false);
  assert.equal(ui.localHelperDisconnect.hidden, false);
  assert.equal(ui.localHelperFooter.hidden, false);
  assert.equal(ui.localHelperClearCache.disabled, true);
  assert.equal(ui.localHelperCacheStats.textContent, '设置目录后可清理闲置缓存');

  // Empty version falls back cleanly to 已连接
  view.render({...client.getState(), version: ''});
  assert.equal(ui.localHelperStatus.textContent, '已连接');

  // Clicking disconnect delegates to client.disconnect() and restores disconnected dialog state
  ui.localHelperDisconnect.onclick();
  assert.equal(disconnectCalls, 1);
  assert.equal(ui.localHelperStatus.textContent, '未连接');
  assert.equal(ui.localHelperSetup.hidden, false);
  assert.equal(ui.localHelperIntro.hidden, false);
  assert.equal(ui.localHelperLnaGuide.hidden, false);
  assert.equal(ui.localHelperDisconnect.hidden, true);
  assert.equal(ui.localHelperFooter.hidden, true);

  // Reopening the dialog after manual disconnect must not silently reconnect via ?helper=
  let pairCount = 0;
  const stickyClient = createLocalHelperClient({
    storage: null, locationObj: {protocol: 'https:'},
    async fetchImpl(url) {
      if (new URL(url).pathname === '/local-api/pair/auto') {
        pairCount++;
        return Response.json({
          ok: true, authenticated: true, token: 'tok', version: '0.7.2',
          capabilities: ['recording-watch', 'staging', 'auto-upload'],
        });
      }
      return Response.json({ok: false}, {status: 404});
    },
  });
  const sticky = mountRoomLocalHelperUI({client: stickyClient, search: '?helper=127.0.0.1:18799'});
  await sticky.reconnect();
  assert.equal(stickyClient.isConnected(), true);
  const beforeDisconnectPairs = pairCount;
  ui.localHelperDisconnect.onclick();
  assert.equal(stickyClient.isConnected(), false);
  await sticky.reconnect();
  assert.equal(pairCount, beforeDisconnectPairs);
  assert.equal(stickyClient.isConnected(), false);
  await ui.localHelperConnect.onclick();
  assert.equal(stickyClient.isConnected(), true);
});
