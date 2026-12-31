import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import * as MB from '../assets/vendor/mediabunny.mjs';
import { createBrowserConverter } from '../browser-export.mjs';

function memoryDirectory(capacity) {
  const buffer = Buffer.alloc(capacity);
  let length = 0;
  return {
    async getFileHandle(name, options) {
      if (!options?.create) throw new DOMException('missing', 'NotFoundError');
      return {
        createWritable: () => ({
          write({ position, data }) {
            buffer.set(data, position);
            length = Math.max(length, position + data.byteLength);
          },
          close() {},
          abort() {},
        }),
        getFile: () => new File([buffer.subarray(0, length)], name),
      };
    },
    removeEntry() { length = 0; },
  };
}

const fixture = new URL('../../tests/fixtures/recordings-v1/A.mp4', import.meta.url);
const demo = new URL('../demo-apex-clip.mp4', import.meta.url);
const probeAvailable = !spawnSync('ffprobe', ['-version']).error;
function probe(input) {
  return JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries',
    'stream=extradata_hash,codec_name,width,height:packet=stream_index,pts_time,data_hash,flags',
    '-show_data_hash', 'sha256', '-of', 'json', input], { maxBuffer: 4 * 1024 * 1024 }));
}

for (const [path, origin, start, end] of [
  [fixture, 0, 11.1, 15.02],
  [fixture, 0, 50, 60],
  [demo, 1 / 30, 0, 0.3],
  [demo, 1 / 30, 8.1, 9.9],
]) {
  test(`room MP4 covers ${start} to ${end} and preserves encoded samples`, async (t) => {
    const original = readFileSync(path);
    const file = new File([original], 'recording.mp4');
    const directoryHandle = memoryDirectory(original.length + 65536);
    const convert = createBrowserConverter({ MB, preferPacketCopy: true, outputName: ({ clip }) => `${clip.start}-${clip.end}.mp4` });
    const result = await convert({ batch: {}, source: { file, directoryHandle, origin }, clip: { start, end } });
    assert.equal(result.exportMode, 'copy');
    assert.equal(result.verificationError, null);
    assert.ok(result.actualStart <= start && result.actualEnd >= end);
    assert.equal(result.name, `${result.actualStart}-${result.actualEnd}.mp4`);
    assert.ok(Math.abs(result.measuredDuration - result.actualEnd + result.actualStart) < 0.001);
    if (!probeAvailable) return t.diagnostic('ffprobe unavailable, skipping independent sample comparison');
    const output = await result.artifact.fileHandle.getFile();
    const directory = mkdtempSync(join(tmpdir(), 'room-mp4-'));
    t.after(() => rmSync(directory, { recursive: true }));
    const savedPath = join(directory, output.name);
    writeFileSync(savedPath, Buffer.from(await output.arrayBuffer()));
    const source = probe(fileURLToPath(path)), saved = probe(savedPath);
    assert.deepEqual(saved.streams, source.streams);
    for (const index of [0, 1]) {
      const track = packet => packet.stream_index === index;
      const actual = saved.packets.filter(track);
      const packets = source.packets.filter(track);
      const key = packets.findLast(packet => packet.flags.includes('K') && Number(packet.pts_time) <= origin + start + 1e-6);
      const first = index === 0 ? Number(key.pts_time) - origin : result.actualStart;
      const expected = packets.filter(packet => {
        const time = Number(packet.pts_time) - origin;
        return time >= first - 1e-6 && time < result.actualEnd - 1e-6;
      });
      assert.match(actual[0].flags, /K/);
      assert.equal(actual.length, expected.length);
      for (const [i, packet] of actual.entries()) {
        assert.equal(packet.data_hash, expected[i].data_hash);
        assert.ok(Math.abs(Number(packet.pts_time) + origin + result.actualStart - Number(expected[i].pts_time)) < 0.00003);
      }
    }
  });
}

test('stopping a packet copy removes the unfinished file without switching to an encoder', async () => {
  const original = readFileSync(fixture);
  const file = new File([original], 'recording.mp4');
  const directoryHandle = memoryDirectory(original.length + 65536);
  const cancelled = new AbortController();
  let removed;
  directoryHandle.removeEntry = name => { removed = name; };
  const convert = createBrowserConverter({ MB, preferPacketCopy: true, outputName: () => 'clip.mp4' });
  await assert.rejects(convert({
    batch: {}, source: { file, directoryHandle }, clip: { start: 11, end: 25 },
    signal: cancelled.signal, onProgress: () => cancelled.abort(),
  }), { name: 'AbortError' });
  assert.equal(removed, 'clip.mp4');
});

test('a failed final close rejects the selection and removes only the unfinished output', async () => {
  const file = new File([readFileSync(fixture)], 'A.mp4');
  const calls = [];
  const directoryHandle = {
    async createClip({name, exportMode}) {
      assert.equal(exportMode, 'copy');
      return {
        name,
        handle: {
          createWritable: () => ({
            write({data}) { assert(data.length > 0); },
            async close() { calls.push('close'); throw new Error('final write failed'); },
            async abort() { calls.push('abort'); },
          }),
          getFile() { assert.fail('unclosed output must not be verified as a saved clip'); },
        },
      };
    },
    removeEntry(name) { calls.push('remove ' + name); },
  };
  const convert = createBrowserConverter({MB, preferPacketCopy:true,outputName:()=>'chosen.mp4'});
  await assert.rejects(convert({batch:{},source:{file,directoryHandle},clip:{start:11,end:25}}),/final write failed/);
  assert.equal(calls[0], 'close');
  assert.equal(calls.at(-1), 'remove chosen.mp4');
});
