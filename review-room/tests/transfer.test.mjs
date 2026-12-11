import assert from "node:assert/strict";
import {test} from "node:test";
import {createDownloadPipeline} from "../web/transfer.mjs";

const chunks = new Map();
const store = {
  async open() {
    return {
      ready: [],
      async write(index, stream) {
        chunks.set(index, [...new Uint8Array(await new Response(stream).arrayBuffer())]);
      },
      async file() { return new Blob([...chunks.values()].map(bytes => Uint8Array.from(bytes))); },
      async close() {},
    };
  },
  async remove() {},
};

test("a peer streams available chunks into local storage while the original uploader skips download", async () => {
  const fetched = [];
  const updates = [];
  let knowFirst;
  const first = new Promise(resolve => { knowFirst = resolve; });
  let knowFile;
  const complete = new Promise(resolve => { knowFile = resolve; });
  const pipeline = createDownloadPipeline({
    store,
    fetchChunk: async (_clip, index) => {
      fetched.push(index);
      return new Response(index === 0 ? Uint8Array.of(10, 20) : Uint8Array.of(30)).body;
    },
    onProgress(id, progress) {
      updates.push([id, progress]);
      if (progress > 0 && progress < 1) knowFirst();
    },
    onFile: (id, file) => knowFile([id, file]),
    onError: (_id, error) => assert.fail(error),
  });
  const peer = {id: "peer", size: 3, chunkSize: 2, ready: [true, false]};
  const own = {id: "own", size: 2, chunkSize: 2, ready: [true]};
  pipeline.update([peer, own], new Set(["own"]));
  await first;
  assert.deepEqual(fetched, [0]);
  assert.deepEqual(chunks.get(0), [10, 20]);
  pipeline.update([{...peer, ready: [true, true]}, own], new Set(["own"]));
  const [id, file] = await complete;
  assert.equal(id, "peer");
  assert.deepEqual([...new Uint8Array(await file.arrayBuffer())], [10, 20, 30]);
  assert.deepEqual(updates.filter(([, percent]) => percent > 0), [["peer", 2 / 3], ["peer", 1]]);
  assert.deepEqual(fetched, [0, 1]);
  await pipeline.close();
});
