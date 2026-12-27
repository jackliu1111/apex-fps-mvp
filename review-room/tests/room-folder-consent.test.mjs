import test from 'node:test';
import assert from 'node:assert/strict';
import {createLocalHelperClient} from '../../site/local-helper-client.mjs';

async function connectFolder(revision) {
  const calls = [];
  const folder = {configured: true, name: 'Recordings', revision};
  const client = createLocalHelperClient({
    storage: null, locationObj: {protocol: 'https:'},
    async fetchImpl(url, init) {
      const u = new URL(url);
      if (u.pathname.endsWith('/health')) return Response.json({
        ok: true, authenticated: true, version: revision == null ? '0.5.0' : '0.6.0',
        capabilities: revision == null ? [] : ['offline-cut'],
        scopes: {roomAutoCut: {...folder}},
      });
      calls.push({path: u.pathname.slice(11), rev: u.searchParams.get('cutRevision')});
      if (u.pathname.endsWith('/files/raw')) return new Response('x', {status: 206});
      if (u.pathname.endsWith('/files/out') && init.method === 'GET') return new Response('x');
      if (u.pathname.endsWith('/files')) return Response.json({ok: true, files: [
        {name: 'match.mp4', token: 'raw', size: 1, ready: true, modTimeMs: 1},
      ]});
      if (u.pathname.endsWith('/exists')) return Response.json({
        ok: true, exists: true, kind: 'file', token: 'out', size: 1, modTimeMs: 1,
      });
      if (u.pathname.endsWith('/writes')) return Response.json({ok: true, id: 'id'});
      if (u.pathname.endsWith('/pick-dir')) {
        folder.revision++;
        return Response.json({ok: true, name: folder.name, scopes: {roomAutoCut: {...folder}}});
      }
      return Response.json({ok: true});
    },
  });
  await client.connect({token: 'folder-test'});
  return {client, calls};
}

for (const revision of [0, 7, undefined]) {
  test('room folder metadata, range, output, writes and events use the confirmed revision ' + (revision ?? 'legacy'), async () => {
    const {client, calls} = await connectFolder(revision);
    const root = client.createRoomAutoCutDirectoryHandle();
    const dir = await root.getDirectoryHandle('ApexLocalCut', {create: true});
    for await (const [, source] of root.entries()) {
      const recording = await source.getFile();
      await recording.slice(0, 1).arrayBuffer();
    }
    const out = await dir.getFileHandle('clip.mp4');
    await out.getFile();
    await dir.removeEntry('clip.mp4');
    const fresh = await dir.getFileHandle('new.mp4', {create: true});
    await fresh.createWritable();
    class Events {
      constructor(url) { calls.push({path: 'watch', rev: new URL(url).searchParams.get('cutRevision')}); }
      addEventListener() {}
      removeEventListener() {}
      close() {}
    }
    client.subscribeWatch(() => {}, {scope: 'room-auto-cut', cutRevision: root.cutRevision, EventSourceImpl: Events})();
    client.subscribeWatch(() => {}, {scope: 'room-auto-cut', EventSourceImpl: Events})();
    assert.deepEqual(calls.map(c => c.path), [
      'room-auto-cut/open', 'files', 'files/raw', 'room-auto-cut/exists', 'files/out', 'files/out', 'writes', 'watch', 'watch',
    ]);
    assert.deepEqual([...new Set(calls.map(c => c.rev))], [revision == null ? null : String(revision)]);
  });
}

test('two identically named folders cannot reuse a prior room handle or its ranges', async () => {
  const {client, calls} = await connectFolder(0);
  const root = client.createRoomAutoCutDirectoryHandle();
  const file = await (await root.entries().next()).value[1].getFile();
  await client.pickDirectory('room-auto-cut');
  const prior = calls.length;
  await assert.rejects(root.getDirectoryHandle('ApexLocalCut'), {code: 'room_folder_changed'});
  await assert.rejects(file.slice(0, 1).arrayBuffer(), {code: 'room_folder_changed'});
  assert.equal(calls.length, prior);
  const fresh = client.createRoomAutoCutDirectoryHandle();
  await fresh.getDirectoryHandle('ApexLocalCut');
  assert.equal(calls.at(-1).rev, '1');
  client.disconnect();
  await assert.rejects(fresh.getDirectoryHandle('ApexLocalCut'), {code: 'room_folder_changed'});
});
