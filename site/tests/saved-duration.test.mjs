import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import * as MB from '../assets/vendor/mediabunny.mjs';
import {createBrowserConverter} from '../browser-export.mjs';
import {createLocalHelperClient} from '../local-helper-client.mjs';
import {savedClipProblem} from '../auto-cut-files.mjs';

const original = new File([readFileSync(new URL('../../tests/fixtures/recordings-v1/A.mp4', import.meta.url))], 'match.mp4');
const convert = createBrowserConverter({MB, preferPacketCopy: true, outputName: () => 'clip.mp4'});

async function save({offline = false, legacy = false, fault} = {}) {
  const controller = new AbortController();
  const folder = {configured: true, name: 'Recordings', revision: offline || legacy ? undefined : 2};
  const data = new Uint8Array(original.size + 65536);
  const receipt = {token: 'cut', modTimeMs: 42, roomUploadReady: legacy ? undefined : !offline, size: 0};
  const reads = [];
  let committed = false, cancelled = false;
  const client = createLocalHelperClient({storage: null, locationObj: {protocol: 'http:'},
    async fetchImpl(url, {method, headers, body, signal}) {
      const {pathname, searchParams} = new URL(url);
      const path = pathname.slice('/local-api/'.length);
      const reply = fields => Response.json({ok: true, ...fields});
      if (path === 'health') return reply({authenticated: true, scopes: {roomAutoCut: folder}});
      if (path === 'pick-dir') return reply({scopes: {roomAutoCut: {...folder, revision: 3}}});
      if (!path.startsWith('writes/')) assert.equal(searchParams.get('cutRevision'), offline || legacy ? null : '2');
      if (path === 'room-auto-cut/open') return reply({});
      if (path === 'room-auto-cut/exists') return reply({exists: committed, kind: 'file', ...receipt});
      if (path === 'writes') return reply({id: 'write'});
      if (path === 'writes/write' && method === 'PUT') {
        const start = Number(searchParams.get('offset'));
        data.set(body, start);
        receipt.size = Math.max(receipt.size, start + body.byteLength);
        return reply({});
      }
      if (path === 'writes/write/commit') {
        committed = true;
        return reply(receipt);
      }
      assert.equal(path, 'files/cut');
      assert.equal(searchParams.get('scope'), 'room-auto-cut');
      assert.equal(method, 'GET');
      assert.ok(committed);
      const range = headers.Range;
      if (!range || fault === 'ignored range') {
        reads.push(receipt.size);
        if (fault === 'replaced during sharing') receipt.modTimeMs++;
        return new Response(data.slice(0, receipt.size));
      }
      const [, start, end] = range.match(/^bytes=(\d+)-(\d+)$/).map(Number);
      assert.ok(0 <= start && start <= end && end < receipt.size);
      reads.push(end + 1 - start);
      if (fault === 'external folder change') {
        return Response.json({code: 'room_folder_changed'}, {status: 409});
      }
      if (fault === 'cancel') {
        return new Promise((_, reject) => {
          signal.addEventListener('abort', () => { cancelled = true; reject(signal.reason); }, {once: true});
          controller.abort();
        });
      }
      if (fault === 'folder') await client.pickDirectory('room-auto-cut');
      if (fault === 'modified') receipt.modTimeMs++;
      if (fault === 'lost receipt') receipt.roomUploadReady = false;
      const size = receipt.size + (fault === 'wrong size' ? 1 : 0);
      const first = start + (fault === 'wrong interval' ? 1 : 0);
      return new Response(data.slice(start, end + (fault === 'short' ? 0 : 1)), {
        status: 206, headers: {'Content-Range': 'bytes ' + first + '-' + end + '/' + size, 'Content-Length': String(end + 1 - start)},
      });
    },
  });
  await client.connect({token: 'test'});
  const directoryHandle = await client.createRoomAutoCutDirectoryHandle({localOnly: offline}).getDirectoryHandle('ApexLocalCut');
  const result = await convert({batch: {}, source: {file: original, directoryHandle, origin: 0},
    clip: {start: 2, end: 55}, signal: controller.signal});
  assert.equal(result.saved, true);
  assert.equal(result.bytes, receipt.size);
  assert.ok(committed && reads.length);
  if (fault === 'replaced before retry') receipt.modTimeMs++;
  const output = data.slice(0, receipt.size);
  if (legacy) data[receipt.size - 1] ^= 1;
  return {result, reads, cancelled, output};
}

test('older helpers share the checked bytes even after a same-size replacement with the same timestamp', async () => {
  const {result, reads, output} = await save({legacy: true});
  assert.equal(savedClipProblem(result), null);
  const file = await result.artifact.fileHandle.getFile();
  assert.deepEqual(reads, [output.length]);
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), output);
});

test('a second page changing folders does not look like a corrupt recording', async () => {
  const {result} = await save({fault: 'external folder change'});
  assert.match(result.verificationError, /录像目录已更改/);
});

for (const offline of [true, false]) {
  test('check duration with ranges and retain a complete File on demand, offline=' + offline, async () => {
    const {result, reads, output} = await save({offline});
    assert.equal(savedClipProblem(result), null);
    const bytes = reads.reduce((sum, count) => sum + count, 0);
    assert.ok(bytes < output.length, 'checked ' + bytes + ' of ' + output.length + ' bytes');
    const handle = result.artifact.fileHandle;
    assert.equal(!!handle.toSerializableDescriptor().roomUploadReady, !offline);
    const file = await handle.getFile();
    assert.ok(file instanceof File);
    assert.deepEqual(new Uint8Array(await file.arrayBuffer()), output);
    const probe = new MB.Input({source: new MB.BlobSource(file), formats: MB.ALL_FORMATS});
    try { assert.equal(result.measuredDuration, await probe.computeDuration()); }
    finally { probe.dispose(); }
  });
}

for (const fault of ['ignored range', 'short', 'wrong interval', 'wrong size', 'folder', 'modified', 'lost receipt', 'cancel']) {
  test('preserve the saved output but stop automatic sharing on ' + fault, {timeout: 5000}, async () => {
    const {result, cancelled} = await save({fault});
    assert.ok(result.verificationError);
    assert.ok(savedClipProblem(result));
    assert.equal(result.measuredDuration, null);
    if (fault === 'cancel') assert.ok(cancelled);
  });
}

for (const fault of ['replaced before retry', 'replaced during sharing']) {
  test('cannot share a different same-size video ' + fault, async () => {
    const {result, reads} = await save({fault});
    assert.equal(savedClipProblem(result), null);
    await assert.rejects(result.artifact.fileHandle.getFile(), {code: 'saved_clip_changed'});
    assert.equal(reads.includes(result.bytes), fault === 'replaced during sharing');
  });
}
