import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {saveLocalRecording} from '../recording-cut.mjs';
import {savedClipProblem, clipProblem} from '../auto-cut-files.mjs';

const time = {id: 'recording-1', completedAt: 1_800_000_000_000};

function markedRoot() {
  const marker = {createWritable: async () => ({async write() {}, async abort() {}})};
  const output = {async getFileHandle(name) {
    assert.equal(name, '.apex-local-cut-v1');
    return marker;
  }};
  return {name: 'Recordings', getDirectoryHandle: async () => output};
}

test('a cancelled local job does not touch its destination or load media', async () => {
  const signal = AbortSignal.abort();
  await assert.rejects(saveLocalRecording({signal, time}), {name: 'AbortError'});
});

test('an unmarked output directory is not used by the local job', async () => {
  const root = {name: 'Recordings', async getDirectoryHandle(name, options) {
    assert.equal(name, 'ApexLocalCut');
    assert.equal(options, undefined);
    return {async getFileHandle() { throw new DOMException('Missing marker', 'NotFoundError'); }};
  }};
  await assert.rejects(saveLocalRecording({root, time}), /已有同名/);
});

test('local recording identity and time are required before reading the source', async () => {
  for (const invalid of [undefined, {...time, id: ''}, {...time, completedAt: NaN}, {...time, start: Infinity}]) {
    await assert.rejects(saveLocalRecording({root: markedRoot(), time: invalid}), /录像任务编号或时间/);
  }
});

test('the watcher snapshot is rechecked for size and modification before analysis', async () => {
  const file = {name: 'match.mp4', size: 12, lastModified: 123};
  for (const change of [{size: 13}, {lastModified: 124}]) {
    const handle = {getFile: async () => ({...file, ...change})};
    await assert.rejects(saveLocalRecording({root: markedRoot(), time, file, handle}), /原片变化/);
  }
});

test('local cuts can keep a verified file larger than the room upload limit', () => {
  const result = {saved: true, artifact: {}, start: 32, end: 102, actualStart: 30, actualEnd: 102,
    measuredDuration: 72, bytes: 2_000_000_001};
  assert.equal(savedClipProblem(result), null);
  assert.match(clipProblem(result), /2 GB/);
  assert.match(savedClipProblem({...result, measuredDuration: 2}), /时长/);
  assert.match(savedClipProblem({...result, actualStart: 33, measuredDuration: 69}), /覆盖/);
  assert.ok(savedClipProblem({...result, saved: false}));
});

test('the embedded cutter includes its relative module dependencies', async () => {
  const assets = await readFile(new URL('../cut_assets.go', import.meta.url), 'utf8');
  const paths = new Set([...assets.matchAll(/^\/\/go:embed (.+)$/gm)].flatMap(match => match[1].split(' ')));
  const pending = new Set(['recording-cut.mjs', 'inference-worker.js']);
  for (const path of pending) {
    assert.ok(paths.has(path), 'missing embedded file ' + path);
    const code = await readFile(new URL('../' + path, import.meta.url), 'utf8');
    for (const [, dependency] of code.matchAll(/from ['"]\.\/([^'"]+)['"]/g)) pending.add(dependency);
  }
});
