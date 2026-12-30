import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import * as MB from '../assets/vendor/mediabunny.mjs';
import {prepareRecordingClip} from '../recording-output.mjs';
import {createLocalHelperClient} from '../local-helper-client.mjs';

const original = readFileSync(new URL('../../tests/fixtures/recordings-v1/A.mp4', import.meta.url));
const job = {id: 'match', name: 'match.mp4', size: original.length};
const clip = {start: 2, end: 55};

function readRange(bytes, header, fault) {
  if (fault === 'ignored range') return new Response(bytes);
  const [, start, end] = header.match(/^bytes=(\d+)-(\d+)$/).map(Number);
  assert(start >= 0 && start <= end && end < bytes.length);
  const first = start + (fault === 'wrong interval' ? 1 : 0);
  const size = bytes.length + (fault === 'wrong size' ? 1 : 0);
  return new Response(bytes.subarray(start, end + (fault === 'short' ? 0 : 1)), {
    status: 206, headers: {
      'Content-Range': 'bytes ' + first + '-' + end + '/' + size,
      'Content-Length': String(end + 1 - start),
    },
  });
}

// The production converter writes real packets from A.mp4. Only the transport
// is injected so a damaged range or a revoked grant can be tested precisely.
async function output(scope, fault) {
  const controller = new AbortController();
  const data = Buffer.alloc(original.length + 65536);
  let input, artifact, checked = 0, cancelled = false, withdrawn = false;
  const client = createLocalHelperClient({storage: null, locationObj: {protocol: 'http:'},
    async fetchImpl(url, {method, headers, body, signal}) {
      const {pathname, searchParams} = new URL(url);
      const path = pathname.slice('/local-api/'.length);
      if (path === 'health') return Response.json({ok: true, authenticated: true, capabilities: ['recording-watch','staging']});
      if (path === 'recordings/match/source') {
        assert.equal(searchParams.get('watchRevision'), '2');
        return readRange(original, headers.Range);
      }
      if (path === 'staging/lookup') return Response.json({artifact: null});
      if (path === 'staging/writes') {
        input = JSON.parse(body);
        assert.equal(input.scope, scope);
        assert.deepEqual(input.requestedRange, clip);
        return Response.json({id: 'write'}, {status: 201});
      }
      if (path === 'staging/writes/write' && method === 'PUT') {
        data.set(body, Number(searchParams.get('offset')));
        return Response.json({});
      }
      if (path === 'staging/writes/write' && method === 'DELETE') {
        withdrawn = true;
        return new Response(null, {status: 204});
      }
      if (path === 'staging/writes/write/commit') {
        artifact = {...input, ...JSON.parse(body), id: 'ready', saved: scope === 'saved'};
        return Response.json(artifact);
      }
      assert.equal(path, 'staging/files/ready');
      assert.equal(method, 'GET');
      assert(artifact);
      if (fault === 'folder') return Response.json({code: 'room_folder_changed'}, {status: 409});
      if (fault === 'modified') return Response.json({code: 'recording_unavailable', error: '原录像不可用'}, {status: 410});
      if (fault === 'lost receipt') return Response.json({code: 'missing', error: '成片不可用'}, {status: 404});
      if (fault === 'cancel') {
        return new Promise((_, reject) => {
          signal.addEventListener('abort', () => { cancelled = true; reject(signal.reason); }, {once: true});
          controller.abort();
        });
      }
      const response = readRange(data.subarray(0, artifact.size), headers.Range, fault);
      checked += Number(response.headers.get('Content-Length'));
      return response;
    },
  });
  await client.connect({token: 'test'});
  const result = prepareRecordingClip({MB, recordings: client.recordings, job, watchRevision: 2, scope,
    analysis: {duration: 60, origin: 0, outputAudioTrackIndex: 0}, clip, signal: controller.signal});
  if (fault) {
    await assert.rejects(result, err => {
      assert.equal(err.saved, scope === 'saved');
      assert.equal(err.artifact?.id, 'ready');
      if (fault === 'folder') assert.match(err.message, /录像目录已更改/);
      return true;
    });
    assert.equal(cancelled, fault === 'cancel');
    assert.equal(withdrawn, false, 'a verified close must not be rolled back on a failed check');
    return;
  }
  const ready = await result;
  assert.equal(ready.saved, scope === 'saved');
  assert.equal(ready.reused, false);
  assert(checked > 0 && checked < ready.size, 'verified ' + checked + ' of ' + ready.size);
  const bytes = data.subarray(0, ready.size);
  const probe = new MB.Input({source: new MB.BlobSource(new Blob([bytes])), formats: MB.ALL_FORMATS});
  try { assert.equal(ready.measuredDuration, await probe.computeDuration()); }
  finally { probe.dispose(); }
  const range = client.recordings.staging.file(ready);
  assert.deepEqual(Buffer.from(await range.slice().arrayBuffer()), bytes);
  client.disconnect();
  await assert.rejects(range.slice(0, 1024).arrayBuffer(), {name: 'AbortError'});
}

for (const scope of ['saved','staging']) {
  test('range verification matches full file duration, ' + scope, () => output(scope));
  for (const fault of ['ignored range', 'short', 'wrong interval', 'wrong size', 'folder', 'modified', 'lost receipt', 'cancel']) {
    test('block delivery after ' + fault + ' without deleting closed output, ' + scope,
      {timeout: 5000}, () => output(scope, fault));
  }
}

test('an upgraded room can still read an old saved clip without obtaining write access', async () => {
  const client = createLocalHelperClient({storage: null, async fetchImpl(url, {method}) {
    if (url.endsWith('/health')) return Response.json({ok: true, authenticated: true});
    assert.equal(method,'GET');
    assert.equal(new URL(url).pathname,'/local-api/files/legacy');
    assert.equal(new URL(url).searchParams.get('scope'),'room-auto-cut');
    return new Response(original);
  }});
  await client.connect({token: 'test'});
  const saved = await client.readFileFromDescriptor({kind:'local-helper',token:'legacy',name:'old.mp4'});
  assert.deepEqual(Buffer.from(await saved.arrayBuffer()), original);
  assert.equal(client.createRoomAutoCutDirectoryHandle,undefined);
});
