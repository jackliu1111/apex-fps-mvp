import assert from "node:assert/strict";
import test from "node:test";
import {cacheRootName, inspectBrowserCache, memberLock, reserveMemberCache, roomLock} from "../web/browser-room-cache.mjs";

test("a new seat can reuse only an idle cache from this room", async () => {
  const dir = new Map(["active", "old"].map(key => [key, {kind: "directory"}]));
  const busy = new Set([memberLock("room", "active")]);
  const lock = async key => {
    if (busy.has(key)) return null;
    busy.add(key);
    return () => busy.delete(key);
  };
  const first = await reserveMemberCache(dir, "room", "new", lock);
  assert.equal(first.name, "old");
  const second = await reserveMemberCache(dir, "room", "another", lock);
  assert.equal(second.name, "another");
  first.release();
  second.release();
  const refreshed = await reserveMemberCache(dir, "room", "old", lock);
  assert.equal(refreshed.name, "old");
  refreshed.release();
  assert.deepEqual([...busy], [memberLock("room", "active")]);
});

function dir(entries) {
  const data = new Map(Object.entries(entries));
  return Object.assign(data, {
    kind: "directory",
    async removeEntry(name, options) {
      assert.equal(options.recursive, true);
      assert.ok(data.delete(name));
    },
  });
}

function clip() {
  return dir({
    bitmap: {kind: "file", name: "bitmap", getFile: async () => ({size: 2})},
    media: {kind: "file", name: "sample.mp4", getFile: async () => ({size: 99})},
  });
}

test("browser cleanup rechecks shared room locks, leaves active rooms and unrelated data alone", async () => {
  const a = dir({one: clip(), two: clip(), unrelated: dir({other: {name: "note", kind: "file"}})});
  const b = dir({three: clip()});
  const root = dir({first: dir({seat: a}), second: dir({seat: b})});
  const storage = {getDirectory: async () => ({
    async getDirectoryHandle(name, options) {
      assert.equal(name, "apex-review-room");
      assert.equal(options, undefined);
      return root;
    },
  })};
  const busy = new Set();
  const locks = {
    async request(name, options, run) {
      assert.deepEqual(options, {ifAvailable: true});
      return run(busy.has(name) ? null : {name});
    },
  };
  const inspect = (clear = false) => inspectBrowserCache({storage, locks, clear});
  assert.equal(memberLock("first", "seat"), cacheRootName + "/first/seat");
  assert.deepEqual(await inspect(), {clips: 3, bytes: 303, busyRooms: 0, removed: 0});
  busy.add(roomLock("second"));
  assert.equal((await inspect(true)).removed, 2);
  assert.deepEqual([...a.keys()], ["unrelated"]);
  assert.equal(b.size, 1);
  assert.deepEqual(await inspect(), {clips: 0, bytes: 0, busyRooms: 1, removed: 0});
  busy.clear();
  assert.equal((await inspect(true)).removed, 1);
  assert.equal((await inspect(true)).removed, 0);
});

test("browser cleanup never creates storage or deletes data without locks", async () => {
  const storage = {getDirectory: async () => ({
    getDirectoryHandle: async () => { throw new DOMException("", "NotFoundError"); },
  })};
  assert.equal((await inspectBrowserCache({storage, locks: {request() { assert.fail(); }}})).clips, 0);
  assert.equal(await inspectBrowserCache({storage: {}, locks: null, clear: true}), null);
  const blocked = {getDirectory: async () => { throw new DOMException("blocked", "SecurityError"); }};
  await assert.rejects(inspectBrowserCache({storage: blocked, locks: {request() {}}}), /blocked/);
});
