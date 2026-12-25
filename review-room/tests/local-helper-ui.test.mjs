import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('review-room embeds shared local-helper-client.mjs and mounts before handoff parsing', () => {
  const cutAssets = fs.readFileSync(path.join(root, 'site/cut_assets.go'), 'utf8');
  assert.match(cutAssets, /local-helper-client\.mjs/);

  const roomUI = fs.readFileSync(path.join(root, 'review-room/web/local-helper-ui.mjs'), 'utf8');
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
