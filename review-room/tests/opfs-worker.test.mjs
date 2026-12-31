import assert from "node:assert/strict";
import test from "node:test";

const ILLEGAL_WINDOWS_CHARS = /[<>:"/\\|?*\x00-\x1f]/;

function assertValidOpfsName(name) {
  if (typeof name !== "string" || !name || ILLEGAL_WINDOWS_CHARS.test(name) || Buffer.byteLength(name, "utf8") > 255) {
    throw new TypeError(`Illegal OPFS filename: ${name}`);
  }
}

function makeFakeFileHandle(name, initialBytes = new Uint8Array(0)) {
  let bytes = new Uint8Array(initialBytes);
  return {
    kind: "file",
    name,
    async getFile() {
      return Object.assign(new Blob([bytes]), {name, lastModified: 1700000000000});
    },
    async createSyncAccessHandle() {
      return {
        getSize() { return bytes.byteLength; },
        truncate(size) {
          const next = new Uint8Array(size);
          next.set(bytes.subarray(0, Math.min(bytes.byteLength, size)));
          bytes = next;
        },
        read(target, {at = 0} = {}) {
          const slice = bytes.subarray(at, at + target.byteLength);
          target.set(slice);
          return slice.byteLength;
        },
        write(source, {at = 0} = {}) {
          const chunk = source instanceof Uint8Array ? source : new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
          if (at + chunk.byteLength > bytes.byteLength) {
            const next = new Uint8Array(at + chunk.byteLength);
            next.set(bytes);
            bytes = next;
          }
          bytes.set(chunk, at);
          return chunk.byteLength;
        },
        flush() {},
        close() {},
      };
    },
  };
}

function makeFakeDir(requestedNames, initialEntries = {}) {
  const map = new Map(Object.entries(initialEntries));
  return {
    kind: "directory",
    [Symbol.asyncIterator]() { return map.entries(); },
    async *entries() { for (const entry of map.entries()) yield entry; },
    async *values() { for (const value of map.values()) yield value; },
    async getDirectoryHandle(name, {create} = {}) {
      if (!map.has(name)) {
        if (!create) throw new DOMException("Not found", "NotFoundError");
        map.set(name, makeFakeDir(requestedNames));
      }
      return map.get(name);
    },
    async getFileHandle(name, {create} = {}) {
      requestedNames.push(name);
      assertValidOpfsName(name);
      if (!map.has(name)) {
        if (!create) throw new DOMException("Not found", "NotFoundError");
        map.set(name, makeFakeFileHandle(name));
      }
      return map.get(name);
    },
    async removeEntry(name) {
      map.delete(name);
    },
    has(name) { return map.has(name); },
    keys() { return [...map.keys()]; },
  };
}

test("opfs-worker stores media under safe fixed names for Windows-illegal and >255-byte clip names", async t => {
  const requestedNames = [];
  const messages = [];
  const root = makeFakeDir(requestedNames);

  const origSelf = globalThis.self;
  const origNavigator = globalThis.navigator;
  const origFetch = globalThis.fetch;
  const origBroadcastChannel = globalThis.BroadcastChannel;

  const fakeSelf = {
    onmessage: null,
    postMessage(msg) { messages.push(msg); },
  };
  Object.defineProperty(globalThis, "self", {value: fakeSelf, configurable: true, writable: true});
  Object.defineProperty(globalThis, "navigator", {
    value: {
      storage: {getDirectory: async () => root},
      locks: {request: async (_name, _opts, fn) => fn({name: _name})},
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "fetch", {
    value: async () => new Response(new Uint8Array([1, 2, 3, 4]), {status: 200}),
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "BroadcastChannel", {
    value: class { postMessage() {} close() {} },
    configurable: true,
    writable: true,
  });
  t.after(() => {
    Object.defineProperty(globalThis, "self", {value: origSelf, configurable: true, writable: true});
    Object.defineProperty(globalThis, "navigator", {value: origNavigator, configurable: true, writable: true});
    Object.defineProperty(globalThis, "fetch", {value: origFetch, configurable: true, writable: true});
    Object.defineProperty(globalThis, "BroadcastChannel", {value: origBroadcastChannel, configurable: true, writable: true});
  });

  await import("../web/opfs-worker.mjs?test=" + Date.now());
  assert.equal(typeof fakeSelf.onmessage, "function");

  await fakeSelf.onmessage({
    data: {type: "init", session: {room: "room-safe", member: "seat-1", token: "tok"}},
  });

  const longCjk = "录".repeat(120) + ".mp4";
  assert.ok(Buffer.byteLength(longCjk, "utf8") > 300);

  const clips = [
    {id: "c-colon", name: "2026-04-01 12:34:56.mp4", size: 4, chunkSize: 4, ready: [true], preferDirect: false, route: "relay"},
    {id: "c-win", name: "a*b?c<d>e|f.mkv", size: 4, chunkSize: 4, ready: [true], preferDirect: false, route: "relay"},
    {id: "c-cjk", name: longCjk, size: 4, chunkSize: 4, ready: [true], preferDirect: false, route: "relay"},
  ];

  await fakeSelf.onmessage({
    data: {type: "state", clips, localIds: [], focus: "c-colon", active: "c-colon", parallel: ["c-win", "c-cjk"]},
  });

  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const errors = messages.filter(m => m.type === "error");
    if (errors.length > 0) break;
    const files = messages.filter(m => m.type === "file");
    if (files.length === clips.length) break;
    await new Promise(r => setTimeout(r, 10));
  }

  await fakeSelf.onmessage({data: {type: "close", remove: false}});

  const errors = messages.filter(m => m.type === "error");
  assert.deepEqual(errors, [], `unexpected OPFS worker errors: ${JSON.stringify(errors)}`);
  for (const name of requestedNames) {
    assert.doesNotMatch(name, ILLEGAL_WINDOWS_CHARS, `requested illegal filename: ${name}`);
    assert.ok(Buffer.byteLength(name, "utf8") <= 255, `requested oversized filename: ${name}`);
  }
  const files = new Map(messages.filter(m => m.type === "file").map(m => [m.id, m.file]));
  assert.equal(files.get("c-colon")?.name, "media.mp4");
  assert.equal(files.get("c-win")?.name, "media.mkv");
  assert.equal(files.get("c-cjk")?.name, "media.mp4");
});

test("opfsMediaFileName sanitizes extensions and openClip reuses legacy cached media files without creating a third file", async () => {
  const {opfsMediaFileName, openClip} = await import("../web/opfs-worker.mjs");
  assert.equal(opfsMediaFileName("2026-04-01 12:34:56.mp4"), "media.mp4");
  assert.equal(opfsMediaFileName("a*b?c<d>e|f.MKV"), "media.mkv");
  assert.equal(opfsMediaFileName("录".repeat(120) + ".webm"), "media.webm");
  assert.equal(opfsMediaFileName("clip.mp4:evil"), "media");
  assert.equal(opfsMediaFileName("clip.toolongext"), "media");
  assert.equal(opfsMediaFileName("noextension"), "media");

  const requestedNames = [];
  const legacyDir = makeFakeDir(requestedNames, {
    "legacy-clip.mp4": makeFakeFileHandle("legacy-clip.mp4", new Uint8Array([9, 8, 7, 6])),
    bitmap: makeFakeFileHandle("bitmap", new Uint8Array([1])),
  });
  const parent = makeFakeDir(requestedNames, {clip1: legacyDir});

  const handle = await openClip(parent, {
    id: "clip1",
    name: "2026-04-01 12:34:56.mp4",
    size: 4,
    chunkSize: 4,
    ready: [true],
  });
  assert.deepEqual(handle.ready, [true]);
  assert.equal(handle.allocated, true);
  assert.deepEqual(legacyDir.keys().sort(), ["bitmap", "legacy-clip.mp4"]);
  const file = await handle.file();
  assert.equal(file.name, "legacy-clip.mp4");
  assert.equal(file.size, 4);
});
