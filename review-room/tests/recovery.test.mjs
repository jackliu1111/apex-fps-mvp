import assert from "node:assert/strict";
import {test} from "node:test";
import {createDownloadPipeline} from "../web/transfer.mjs";
import {fingerprintVideo} from "../web/file-fingerprint.mjs";

test("upload source verification covers every byte across chunk boundaries", async () => {
  const first = new TextEncoder().encode("APEX".repeat(1024 ** 2));
  const original = new File([first, "last123"], "fight.mp4");
  const sameBytes = new File([first, "last123"], "copied.mp4", {lastModified: 123});
  const expected = "6455fdbbfa26ebe6055c3d8d388d3118da0533ed8847db78ec310a2c88b8fdef";
  const checked = [];
  assert.equal(await fingerprintVideo(original, bytes => checked.push(bytes)), expected);
  assert.deepEqual(checked, [first.byteLength, original.size]);
  assert.equal(await fingerprintVideo(sameBytes), expected);

  first[2 * 1024 ** 2] = 7;
  const differentBytes = new File([first, "last123"], original.name, {lastModified: original.lastModified});
  assert.equal(differentBytes.size, original.size);
  assert.notEqual(await fingerprintVideo(differentBytes), expected);
});

test("a fresh cache worker opens complete media and requests only missing committed chunks", async () => {
  const files = new Map([
    ["complete", [Uint8Array.of(1, 2), Uint8Array.of(3)]],
    ["partial", [Uint8Array.of(4, 5)]],
  ]);
  const requested = [];
  const completed = new Map();
  let finish;
  const finished = new Promise(resolve => { finish = resolve; });
  const pipeline = createDownloadPipeline({
    store: {
      async open(clip) {
        const cached = files.get(clip.id);
        return {
          ready: cached.map(Boolean),
          async write(index, stream) {
            cached[index] = new Uint8Array(await new Response(stream).arrayBuffer());
          },
          async file() { return new Blob(cached); },
          async close() {},
        };
      },
    },
    async fetchChunk(clip, index) {
      requested.push([clip.id, index]);
      return new Response(Uint8Array.of(6)).body;
    },
    onProgress() {},
    onFile(id, file) {
      completed.set(id, file);
      if (completed.size === 2) finish();
    },
    onError(_id, error) { assert.fail(error); },
  });
  const metadata = {size: 3, chunkSize: 2, ready: [true, true]};
  pipeline.update([{...metadata, id: "complete"}, {...metadata, id: "partial"}],
    new Set(), {focus: "partial", active: "partial"});
  await finished;
  assert.deepEqual(requested, [["partial", 1]]);
  assert.deepEqual([...new Uint8Array(await completed.get("complete").arrayBuffer())], [1, 2, 3]);
  assert.deepEqual([...new Uint8Array(await completed.get("partial").arrayBuffer())], [4, 5, 6]);
  await pipeline.close();
});
