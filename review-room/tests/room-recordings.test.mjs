import test from "node:test";
import assert from "node:assert/strict";
import {createIngestClaims, roomDeliveryJobs, restoreDelivery} from "../web/room-deliveries.mjs";
import {readSession, reconnectState, sessionKey} from "../web/room-session.mjs";
import {parseInvitation} from "../web/invitation.mjs";

const seat = {room: "abcdefghijklmnop", member: "new", token: "viewer", p2p: true};

test("seat persistence excludes room, ingest and binding secrets even after upgrading", () => {
  const old = {...seat, cacheOrigin: "http://127.0.0.1:18708", sourceOrigin: "http://127.0.0.1:18708",
    pass: "forbidden", invite: "/?room=a&pass=forbidden", claimToken: "forbidden", ingest: "forbidden",
    binding: {token: "forbidden"}};
  const saved = JSON.parse(JSON.stringify(reconnectState(old)));
  assert.deepEqual(saved, {...seat, cacheOrigin: old.cacheOrigin, sourceOrigin: old.sourceOrigin});
  assert.doesNotMatch(JSON.stringify(saved), /forbidden/);
});

test("readSession drops an old persisted password before reconnect", () => {
  const old = {...seat, pass: "secret"};
  const items = new Map([[sessionKey(seat.room), JSON.stringify(old)]]);
  const store = {getItem: key => items.get(key), setItem: (key, value) => items.set(key, value)};
  assert.equal(readSession(seat.room, store).token, seat.token);
  assert.doesNotMatch(items.get(sessionKey(seat.room)), /secret/);
});

test("same-origin /review/ invitations keep their prefix and discard other query data", () => {
  const origin = "http://127.0.0.1:18818";
  const link = origin + "/review/?room=" + seat.room;
  assert.deepEqual(parseInvitation(link + "&other=x\n房间口令：abcd1234", origin),
    {room: seat.room, pass: "abcd1234", link});
  assert.equal(parseInvitation(link.replace("/review/", "/other/"), origin), null);
  assert.equal(parseInvitation(link.replace("18818", "18819"), origin), null);
});

test("new viewer claims only this room via its own token and ignores invalid or occupied receipts", async () => {
  const sent = [];
  const staging = {async claims(id, prefix) {
    assert.equal(id, seat.room);
    assert.equal(prefix, "/review");
    return {claimTokens: ["newest", "other-seat", "stale", "oldest"]};
  }};
  const claims = createIngestClaims({session: seat, staging, basePath: "/review", onError: assert.fail,
    async request(path, options) {
      assert.equal(path, "/api/rooms/" + seat.room + "/ingest/claim");
      assert.equal(options.method, "POST");
      assert.equal(options.headers.Authorization, "Bearer viewer");
      const {claimToken} = JSON.parse(options.body);
      sent.push(claimToken);
      if (claimToken === "stale") throw Object.assign(Error(), {status: 403});
      if (claimToken === "other-seat") throw Object.assign(Error(), {status: 409});
      return {room: seat.room, member: seat.member, name: "阿夏"};
    }});
  await claims.refresh();
  await claims.refresh();
  claims.dispose();
  assert.deepEqual(sent, ["oldest", "stale", "other-seat", "newest"]);
});

test("a new claim cannot escape an expired page while a helper response is delayed", async () => {
  let answer;
  const staging = {claims: () => new Promise(resolve => { answer = resolve; })};
  const sent = [];
  const claims = createIngestClaims({session: seat, staging, basePath: "",
    request: async (...args) => { sent.push(args); }, onError: assert.fail});
  const first = claims.refresh();
  await claims.refresh();
  claims.dispose();
  answer({claimTokens: ["late"]});
  await first;
  assert.deepEqual(sent, []);
});

test("removed clips lose their success badges while in-flight deliveries remain visible", () => {
  const receipts = [{state: "complete", clipId: "removed"}, {state: "complete", clipId: "still-here"},
    {state: "queued"}, {state: "uploading", clipId: "receiving"}];
  assert.deepEqual(roomDeliveryJobs(receipts, new Set(["still-here"])), receipts.slice(1));
});

test("restore must revalidate the exact artifact and use the original clip ID", async () => {
  const job = {recordingId: "B", requestedRange: {start: 1, end: 3}, watchRevision: 2,
    trackIndex: 0, exportMode: "copy", clipId: "clip", fingerprint: "bytes"};
  const target = {roomId: seat.room, origin: "http://127.0.0.1:18818", memberToken: seat.token};
  let existing;
  const delivered = [];
  const staging = {async lookup(key) {
    assert.deepEqual(key, {recordingId: "B", requestedRange: job.requestedRange, watchRevision: 2,
      trackIndex: 0, exportMode: "copy"});
    return existing;
  }, async deliver(value) {
    delivered.push(value);
    return {state: "queued"};
  }};
  assert.equal(await restoreDelivery({job, staging, target}), false);
  existing = {id: "stage", fingerprint: "different"};
  assert.equal(await restoreDelivery({job, staging, target}), false);
  existing.fingerprint = job.fingerprint;
  assert.equal(await restoreDelivery({job, staging, target}), true);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].restoreClipId, job.clipId);
  assert.equal(delivered[0].artifactId, existing.id);
  assert.equal(delivered[0].roomId, seat.room);
});

test("auto upload waits for initial sync, keeps a compact topbar label, and preserves full room details in title/aria-label", async t => {
  const {registerHooks} = await import("node:module");
  const hooks = registerHooks({resolve(specifier, context, resolve) {
    if (specifier.startsWith("/cut/")) return resolve("../../site/" + specifier.slice(5), context);
    return resolve(specifier, context);
  }});
  t.after(() => hooks.deregister());
  const makeEl = () => {
    const attrs = new Map();
    return {
      hidden: false, disabled: false, textContent: "", title: "", href: "",
      dataset: {},
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: k => attrs.get(k) ?? null,
      removeAttribute: k => attrs.delete(k),
      querySelector: () => null,
    };
  };
  const els = {
    roomAutoUpload: makeEl(),
    openMainWorkspace: makeEl(),
    chooseCut: makeEl(),
    recordingPhase: makeEl(),
    back: Object.assign(makeEl(), {href: "https://workspace.example/"}),
  };
  const prevDoc = globalThis.document, prevLoc = globalThis.location;
  globalThis.document = {getElementById: id => els[id] ?? null};
  globalThis.location = {origin: "https://review.example", pathname: "/review/"};
  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
  });
  let stops = 0, releaseDeliveries;
  const firstDeliveries = new Promise(resolve => { releaseDeliveries = resolve; });
  const listener = new Set();
  const state = {
    status: "connected", origin: "http://127.0.0.1:18795", addr: "127.0.0.1:18795",
    token: "tok", workspaceUrl: "http://127.0.0.1:8793/",
    capabilities: ["recording-watch", "staging", "auto-upload"],
  };
  const client = {
    getState: () => state,
    isConnected: () => true,
    subscribe: fn => { listener.add(fn); return () => listener.delete(fn); },
    recordings: {
      subscribe: () => () => {},
      staging: {
        deliveries: async () => ({jobs: [], saved: []}),
        claims: async () => ({claimTokens: []}),
        roomClosed: async () => {},
      },
      autoUpload: {
        status: () => firstDeliveries,
        stop: async generation => { stops++; return {active: false, generation: generation + 1}; },
      },
    },
  };
  const {mountRoomRecordings} = await import("../web/room-recordings.mjs");
  const rec = mountRoomRecordings({
    session: seat,
    helper: {client, showWatch() {}, pair: async () => {}},
    request: async () => ({room: seat.room, member: seat.member, name: "阿夏"}),
    showNotice: () => {},
    getClips: () => ({refreshDeliveries() {}, uploadBytesPerSec: 0}),
  });
  rec.update({members: [{id: seat.member, name: "阿夏", online: true}], clips: []});
  assert.equal(els.roomAutoUpload.disabled, true);
  assert.equal(els.openMainWorkspace.hidden, false);
  assert.equal(els.openMainWorkspace.href, "http://127.0.0.1:8793/?room=" + seat.room + "&helper=127.0.0.1%3A18795");
  assert.equal(els.chooseCut.hidden, false);
  assert.equal(els.chooseCut.href, els.openMainWorkspace.href);
  assert.match(els.chooseCut.title, new RegExp("#" + seat.room));
  releaseDeliveries({active: true, roomId: seat.room, generation: 1, origin: "https://review.example", basePath: "/review"});
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(els.roomAutoUpload.disabled, false);
  assert.equal(els.roomAutoUpload.textContent, "自动上传中");
  assert.match(els.roomAutoUpload.title, /点击停止/);
  assert.ok(els.roomAutoUpload.title.includes("#" + seat.room));
  assert.match(els.roomAutoUpload.getAttribute("aria-label"), /点击停止/);
  assert.ok(els.roomAutoUpload.getAttribute("aria-label").includes("#" + seat.room));
  await els.roomAutoUpload.onclick();
  assert.equal(stops, 1);
  assert.equal(els.roomAutoUpload.textContent, "自动上传");
  rec.dispose(false);
});

test("foreign auto upload uses compact labels for another room or another seat with full guidance in title/aria-label", async t => {
  const {registerHooks} = await import("node:module");
  const hooks = registerHooks({resolve(specifier, context, resolve) {
    if (specifier.startsWith("/cut/")) return resolve("../../site/" + specifier.slice(5), context);
    return resolve(specifier, context);
  }});
  t.after(() => hooks.deregister());
  const makeEl = () => {
    const attrs = new Map();
    return {
      hidden: false, disabled: false, textContent: "", title: "", href: "",
      dataset: {},
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: k => attrs.get(k) ?? null,
      removeAttribute: k => attrs.delete(k),
      querySelector: () => null,
    };
  };
  const els = {
    roomAutoUpload: makeEl(),
    openMainWorkspace: makeEl(),
    chooseCut: makeEl(),
    recordingPhase: makeEl(),
    back: Object.assign(makeEl(), {href: "https://workspace.example/"}),
  };
  const prevDoc = globalThis.document, prevLoc = globalThis.location;
  globalThis.document = {getElementById: id => els[id] ?? null};
  globalThis.location = {origin: "https://review.example", pathname: "/review/"};
  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
  });
  let currentBinding = {
    active: true, roomId: "otherroom1234567", member: "someone", name: "队长乙",
    generation: 2, origin: "https://review.example", basePath: "/review",
  };
  let emitWatch;
  const state = {
    status: "connected", origin: "http://127.0.0.1:18795", addr: "127.0.0.1:18795",
    token: "tok", workspaceUrl: "http://127.0.0.1:8793/",
    capabilities: ["recording-watch", "staging", "auto-upload"],
  };
  const client = {
    getState: () => state,
    isConnected: () => true,
    subscribe: () => () => {},
    recordings: {
      subscribe: fn => { emitWatch = fn; return () => {}; },
      staging: {
        deliveries: async () => ({jobs: [], saved: []}),
        claims: async () => ({claimTokens: []}),
        roomClosed: async () => {},
      },
      autoUpload: {
        status: async () => currentBinding,
      },
    },
  };
  const {mountRoomRecordings} = await import("../web/room-recordings.mjs");
  const rec = mountRoomRecordings({
    session: seat,
    helper: {client, showWatch() {}, pair: async () => {}},
    request: async () => ({room: seat.room, member: seat.member, name: "阿夏"}),
    showNotice: () => {},
    getClips: () => ({refreshDeliveries() {}, uploadBytesPerSec: 0}),
  });
  rec.update({members: [{id: seat.member, name: "阿夏", online: true}], clips: []});
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(els.roomAutoUpload.textContent, "自动上传中 · 其他房间");
  assert.equal(els.roomAutoUpload.disabled, true);
  assert.equal(els.roomAutoUpload.dataset.foreign, "true");
  assert.ok(els.roomAutoUpload.title.includes("#otherroom1234567"));
  assert.ok(els.roomAutoUpload.title.includes("队长乙"));
  assert.equal(els.roomAutoUpload.getAttribute("aria-label"), els.roomAutoUpload.title);

  currentBinding = {
    active: true, roomId: seat.room, member: "other-seat", name: "队友甲",
    generation: 3, origin: "https://review.example", basePath: "/review",
  };
  // Trigger another deliveries poll via a fresh mount for same-room different-seat check
  rec.dispose(false);
  const rec2 = mountRoomRecordings({
    session: seat,
    helper: {client, showWatch() {}, pair: async () => {}},
    request: async () => ({room: seat.room, member: seat.member, name: "阿夏"}),
    showNotice: () => {},
    getClips: () => ({refreshDeliveries() {}, uploadBytesPerSec: 0}),
  });
  rec2.update({members: [{id: seat.member, name: "阿夏", online: true}], clips: []});
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(els.roomAutoUpload.textContent, "自动上传中 · 其他成员");
  assert.equal(els.roomAutoUpload.disabled, true);
  assert.equal(els.roomAutoUpload.dataset.foreign, "true");
  assert.ok(els.roomAutoUpload.title.includes("#" + seat.room));
  assert.ok(els.roomAutoUpload.title.includes("队友甲"));
  assert.equal(els.roomAutoUpload.getAttribute("aria-label"), els.roomAutoUpload.title);
  void emitWatch;
  rec2.dispose(false);
});

test("workspace links remain visible with ?room= even without a connected helper", async t => {
  const {registerHooks} = await import("node:module");
  const hooks = registerHooks({resolve(specifier, context, resolve) {
    if (specifier.startsWith("/cut/")) return resolve("../../site/" + specifier.slice(5), context);
    return resolve(specifier, context);
  }});
  t.after(() => hooks.deregister());
  const makeEl = () => {
    const attrs = new Map();
    return {
      hidden: false, disabled: false, textContent: "", title: "", href: "",
      dataset: {},
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: k => attrs.get(k) ?? null,
      removeAttribute: k => attrs.delete(k),
      querySelector: () => null,
    };
  };
  const els = {
    roomAutoUpload: makeEl(),
    openMainWorkspace: makeEl(),
    chooseCut: makeEl(),
    recordingPhase: makeEl(),
    back: Object.assign(makeEl(), {href: "https://workspace.example/"}),
  };
  const prevDoc = globalThis.document, prevLoc = globalThis.location;
  globalThis.document = {getElementById: id => els[id] ?? null};
  globalThis.location = {origin: "https://review.example", pathname: "/"};
  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
  });
  const client = {
    getState: () => ({status: "disconnected", capabilities: []}),
    isConnected: () => false,
    subscribe: () => () => {},
  };
  const {mountRoomRecordings} = await import("../web/room-recordings.mjs");
  const rec = mountRoomRecordings({
    session: seat,
    helper: {client, showWatch() {}, pair: async () => {}},
    request: async () => ({}),
    showNotice: () => {},
    getClips: () => ({refreshDeliveries() {}, uploadBytesPerSec: 0}),
  });
  assert.equal(els.openMainWorkspace.hidden, false);
  assert.equal(els.chooseCut.hidden, false);
  assert.equal(els.openMainWorkspace.href, "https://workspace.example/?room=" + seat.room);
  assert.equal(els.chooseCut.href, "https://workspace.example/?room=" + seat.room);
  rec.dispose(false);
});

test("single activity indicator reports the current automatic cut or the whole upload batch, never idle results", async t => {
  const {registerHooks} = await import("node:module");
  const hooks = registerHooks({resolve(specifier, context, resolve) {
    if (specifier.startsWith("/cut/")) return resolve("../../site/" + specifier.slice(5), context);
    return resolve(specifier, context);
  }});
  t.after(() => hooks.deregister());
  const {roomPhase, senderProgress} = await import("../web/room-recordings.mjs");
  const clip = {id: "a", size: 500, uploader: "sender"};
  const job = {clipId: clip.id, size: 500, sent: 203, bytesPerSec: 120, state: "uploading"};
  assert.deepEqual(senderProgress([job], clip, "sender"), {label: "上传 40%", sent: 203, bytesPerSec: 120});
  assert.equal(senderProgress([job], clip, "viewer"), undefined);
  const restored = {...clip, sender: "assistant-session"};
  const restore = {...job, restoring: true};
  assert.deepEqual(senderProgress([restore], restored, "sender"), {label: "补传 40%", sent: 203, bytesPerSec: 120});
  assert.equal(senderProgress([restore], restored, "viewer"), undefined);
  assert.equal(senderProgress([job], {...clip, id: "b"}, "sender"), undefined);
  assert.equal(senderProgress([job], {...clip, interrupted: true}, "sender"), undefined);
  assert.equal(senderProgress([{...job, state: "complete"}], clip, "sender"), undefined);
  const base = {recordingId: "B", watchRevision: 4, requestedRange: {start: 1, end: 4}};
  const complete = {...base, state: "complete"};
  const jobs = [complete, {...base, state: "uploading", requestedRange: {start: 9, end: 14},
    bytesPerSec: 2_500_000, size: 200, sent: 100}];
  const scan = {status: "analyzing", percent: 61};
  assert.equal(roomPhase({jobs: [complete]}), null);
  assert.equal(roomPhase({jobs: [], preparing: {index: 2, count: 3, percent: 71}}).label, "准备上传 2/3 · 71%");
  assert.equal(roomPhase({jobs: [complete], scan}).label, "分析中 61%");
  assert.equal(roomPhase({jobs, scan}).label, "上传 2/2 · 50% · 2.5 MB/s");
  const binding = {active: true, index: 2, count: 4, percent: 13, stage: "cutting"};
  assert.equal(roomPhase({jobs: [], binding}).label, "裁剪 2/4 · 13%");
  assert.equal(roomPhase({jobs: [], binding: {...binding, stage: "retrying", bytesPerSec: 500_000}}).label,
    "补传 2/4 · 13% · 0.5 MB/s");
});
