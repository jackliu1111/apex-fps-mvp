import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { loadCachedModel } from '../../../site/model-cache.mjs';

async function fixture() {
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const sha256 = Buffer.from(await webcrypto.subtle.digest('SHA-256', bytes)).toString('hex');
  const entries = new Map();
  const cache = {
    keys: async () => [...entries.keys()].map(key => new Request(key)),
    match: async key => entries.get(key)?.clone(),
    put: async (key, response) => entries.set(key, response),
    delete: async key => entries.delete(key),
  };
  let downloads = 0;
  const args = { url: 'https://example.test/model.onnx', manifest: { sha256, bytes: bytes.length },
    crypto: webcrypto, storage: { open: async () => cache },
    download: async () => { downloads++; return bytes; } };
  return { args, cache, entries, bytes, downloads: () => downloads };
}

test('a new loader reuses verified saved bytes without a second download', async () => {
  const f = await fixture();
  await loadCachedModel(f.args);
  assert.deepEqual(await loadCachedModel({ ...f.args }), f.bytes);
  assert.equal(f.downloads(), 1);
});

const roomA = 'https://review.test/_web/a/web-A/assets/efficientsed/fmn10-tf256.onnx';
const roomB = 'https://review.test/_web/b/web-B.2+hotfix/assets/efficientsed/fmn10-tf256.onnx';

test('switching review releases keeps one verified ONNX entry and downloads from the pinned URL', async () => {
  const f = await fixture();
  const downloads = [];
  for (const url of [roomA, roomB, roomA.replace('web-A', 'web-C')]) {
    const actual = await loadCachedModel({ ...f.args, url, download: async source => {
      downloads.push(source);
      return f.bytes;
    } });
    assert.deepEqual(actual, f.bytes);
  }
  assert.deepEqual(downloads, [roomA]);
  assert.equal(f.entries.size, 1);
});

test('a valid legacy release entry is reused in place even after a damaged entry', async () => {
  const f = await fixture();
  const suffix = '?region=1&sha256=' + f.args.manifest.sha256;
  const original = new Response(f.bytes);
  f.entries.set(roomA.replace('web-A', 'unreadable') + suffix,
    new Response(new ReadableStream({ start(controller) { controller.error(new Error('read failure')); } })));
  f.entries.set(roomA.replace('web-A', 'older') + suffix, new Response(new Uint8Array([9, 9, 9, 9])));
  f.entries.set(roomA + suffix, original);
  assert.deepEqual(await loadCachedModel({ ...f.args, url: roomB + '?region=1' }), f.bytes);
  assert.equal(f.downloads(), 0);
  assert.equal(f.entries.get(roomA + suffix), original);
  assert.equal(original.bodyUsed, false);
  assert.equal(f.entries.size, 3);
});

test('legacy candidates from other origins, queries or models do not satisfy a room request', async () => {
  const f = await fixture();
  const key = roomA + '?region=1&sha256=' + f.args.manifest.sha256;
  for (const foreign of [
    key.replace('review.test', 'other.test'), key.replace('region=1', 'region=2'),
    key.replace('fmn10', 'different'), key.replace('/_web/a/web-A', ''),
  ]) f.entries.set(foreign, new Response(f.bytes));
  assert.deepEqual(await loadCachedModel({ ...f.args, url: roomB + '?region=1' }), f.bytes);
  assert.equal(f.downloads(), 1);
  assert.equal(f.entries.size, 5);
});

test('truncated or evicted legacy entries fall back to a verified download on the current release', async () => {
  const f = await fixture();
  const old = roomA + '?sha256=' + f.args.manifest.sha256;
  f.entries.set(old, new Response(f.bytes.slice(0, 2)));
  f.cache.keys = async () => [new Request(old.replace('web-A', 'evicted')), new Request(old)];
  const input = { ...f.args, url: roomB };
  await assert.rejects(loadCachedModel({ ...input, download: async () => new Uint8Array(4) }), /校验失败/);
  assert.equal(f.entries.size, 1);
  assert.deepEqual(await loadCachedModel({ ...input, download: async url => {
    assert.equal(url, roomB);
    return f.bytes;
  } }), f.bytes);
  assert.deepEqual(await loadCachedModel(input), f.bytes);
  assert.equal(f.downloads(), 0);
});

test('room reuse isolates origins, queries, filenames, unpinned assets and unrelated models', async () => {
  const f = await fixture();
  const urls = [
    roomA, roomB.replace('review.test', 'other.test'), roomB + '?region=1', roomA + '?region=2',
    roomA + '?sha256=one', roomB + '?sha256=two', roomB.replace('fmn10', 'other'),
    roomB.replace('/_web/b/web-B.2+hotfix', ''), roomB.replace('/_web/b/', '/_web/x/'),
    roomA.replace('efficientsed', 'aim-detector'), roomB.replace('efficientsed', 'aim-detector'),
  ];
  for (const url of urls) await loadCachedModel({ ...f.args, url });
  assert.equal(f.downloads(), urls.length);
  assert.equal(f.entries.size, urls.length);
});

test('different or invalid manifests leave the old release usable', async () => {
  const f = await fixture();
  await loadCachedModel({ ...f.args, url: roomA });
  const updated = new Uint8Array([5, 6, 7, 8]);
  const sha256 = Buffer.from(await webcrypto.subtle.digest('SHA-256', updated)).toString('hex');
  await assert.rejects(loadCachedModel({ ...f.args, url: roomB, manifest: { ...f.args.manifest, bytes: 3 },
    download: async () => f.bytes }), /校验失败/);
  assert.deepEqual(await loadCachedModel({ ...f.args, url: roomB, manifest: { sha256, bytes: updated.length },
    download: async () => updated }), updated);
  assert.deepEqual(await loadCachedModel({ ...f.args, url: roomA }), f.bytes);
  assert.equal(f.downloads(), 1);
  assert.equal(f.entries.size, 2);
});

test('corrupt cached bytes trigger a fresh verified download', async () => {
  const f = await fixture();
  await loadCachedModel(f.args);
  f.entries.set([...f.entries.keys()][0], new Response(new Uint8Array([9, 9, 9, 9])));
  assert.deepEqual(await loadCachedModel(f.args), f.bytes);
  assert.equal(f.downloads(), 2);
});

test('a changed model hash never reuses the previous model', async () => {
  const f = await fixture();
  await loadCachedModel(f.args);
  const updated = new Uint8Array([5, 6]);
  const sha256 = Buffer.from(await webcrypto.subtle.digest('SHA-256', updated)).toString('hex');
  assert.deepEqual(await loadCachedModel({ ...f.args, manifest: { sha256, bytes: 2 }, download: async () => updated }), updated);
  assert.equal(f.entries.size, 2);
});

test('failed downloads and invalid content are not saved', async () => {
  const f = await fixture();
  await assert.rejects(loadCachedModel({ ...f.args, download: async () => { throw new Error('offline'); } }), /offline/);
  await assert.rejects(loadCachedModel({ ...f.args, download: async () => new Uint8Array([9, 9, 9, 9]) }), /校验失败/);
  assert.equal(f.entries.size, 0);
});

test('unavailable storage and exhausted quota do not prevent inference', async () => {
  const f = await fixture();
  assert.deepEqual(await loadCachedModel({ ...f.args, storage: { open: async () => { throw new Error('denied'); } } }), f.bytes);
  f.cache.put = async () => { throw new Error('quota'); };
  assert.deepEqual(await loadCachedModel(f.args), f.bytes);
});
