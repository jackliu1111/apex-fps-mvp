import assert from "node:assert/strict";
import test from "node:test";
import {createLocalHelperClient} from "../../site/local-helper-client.mjs";
import {availableUploads, cancelTransfer, startUpload, transfersOnLeave, uploadSummary} from "../web/assistant-uploads.mjs";

const room = "room-id", member = "owner";
const session = {room, member, token: "viewer-only"};
const origin = "http://127.0.0.1:18794";
const helper = {origin, status: "connected", capabilities: ["room-upload"]};
const clip = {id: "abc", uploader: member, sender: member, size: 350, ready: [true, false],
  chunkSize: 250, autoCut: {start: 4, end: 9}, hasSource: true};
const handle = {origin, kind: "local-helper", scope: "room-auto-cut", token: "file-token",
  roomUploadReady: true, size: 350, name: "合并.mp4", relPath: "private"};
const file = {handle, fingerprint: "fingerprint"};
const state = {clips: [clip], assistantUpload: true};
const args = {state, session, helper, sources: new Map([[clip.id, file]])};
const [offer] = availableUploads(args);

test("直连已送达所有在线队友时，缺少中转分片不会重复交接或阻挡关页", () => {
  const members = [{id: member, online: true}, {id: "peer", online: true}, {id: "away", online: false}];
  const direct = {...clip, preferDirect: true, progress: {owner: 1, peer: 1}};
  const trio = {...state, members, clips: [direct]};
  assert.deepEqual(availableUploads({...args, state: trio}), []);
  const other = {...clip, id: "two", assistantUploading: true};
  const jobs = [{clip: other.id, room, state: "uploading"}];
  const summary = () => uploadSummary({state: {...trio, clips: [direct, other]}, jobs, session});
  assert.match(summary(), /可以关闭/);
  direct.progress.peer = 0.75;
  assert.doesNotMatch(summary(), /可以关闭/);
  assert.equal(availableUploads({...args, state: trio}).length, 1);
  trio.members = [members[0]];
  assert.equal(availableUploads({...args, state: trio}).length, 1);
});

test("交接只包含助手已保存的本人已分享成片，统计未发送部分", () => {
  assert.equal(offer.remaining, 100);
  assert.equal(offer.name, handle.name);
  for (const changed of [{assistantUploading: true}, {sender: "other"}, {autoCut: null}, {size: 5},
    {ready: [true, true]}, {recoverable: true}, {uploader: "other"}, {cloudPurged: true}, {interrupted: true}]) {
    assert.deepEqual(availableUploads({...args, state: {...state, clips: [{...clip, ...changed}]}}), []);
  }
  for (const changed of [{origin: "elsewhere"}, {scope: "watch"}, {kind: "file"}, {roomUploadReady: undefined}]) {
    const sources = new Map([[clip.id, {...file, handle: {...handle, ...changed}}]]);
    assert.deepEqual(availableUploads({...args, sources}), []);
  }
  assert.deepEqual(availableUploads({...args, helper: {...helper, capabilities: []}}), []);
  assert.deepEqual(availableUploads({...args, state: {...state, assistantUpload: false}}), []);
});

test("主动离开总是给出本人的已交接任务，断开或退出助手也能在房间撤销", async () => {
  const current = {...state, clips: [{...clip, assistantUploading: true},
    {...clip, uploader: "other", id: "other", assistantUploading: true}]};
  const job = {room, id: "current", state: "paused", clip: clip.id};
  for (const jobs of [[], [job], [job, {...job, room: "another"}]]) {
    const tasks = transfersOnLeave({state: current, session, jobs});
    assert.equal(tasks.length, 1);
    let revoked = 0, stopped = 0;
    await cancelTransfer({session, client: {async controlRoomUpload(id, action) {
      assert.equal(id, "current");
      assert.equal(action, "cancel");
      stopped++;
      if (jobs.length === 2) throw Error("offline");
    }}, async request(path, options) {
      assert.equal(path, "/api/rooms/room-id/clips/abc/handoff");
      assert.equal(options.method, "DELETE");
      assert.equal(options.headers.Authorization, "Bearer viewer-only");
      revoked++;
    }}, tasks[0]);
    assert.equal(stopped, Number(jobs.length > 0));
    assert.equal(revoked, 1);
  }
});

test("助手落盘失败且没找到已交接任务时保留磁盘提示", async () => {
  const failure = Object.assign(Error("检查磁盘空间"), {status: 507});
  await assert.rejects(startUpload({
    client: {getState: () => ({origin}), async startRoomUpload() { throw failure; }, async getRoomUploads() { return []; }},
    request: async () => ({ticket: "test", expiresAt: 1}), session, offer,
  }), /磁盘空间/);
});

test("网页对房间和助手分开鉴权，未确认助手不传票，丢回执用原操作查询", async () => {
  const log = [];
  let sent;
  const client = createLocalHelperClient({
    storage: null, locationObj: {protocol: "https:"},
    async fetchImpl(url, opts) {
      const {pathname, search} = new URL(url);
      assert.equal(search, "");
      if (pathname === "/local-api/pair/auto") return Response.json({
        ok: true, authenticated: true, token: "paired", version: "0.6.0", capabilities: helper.capabilities,
      });
      assert.equal(opts.headers["X-Helper-Token"], "paired");
      assert.equal(opts.redirect, "error");
      assert.doesNotMatch(JSON.stringify(opts), /viewer-only|private/);
      log.push(opts.method + " " + pathname);
      if (opts.method === "GET") {
        return Response.json({jobs: [{id: "unrelated", clip: clip.id, room}, {id: "job", room, clip: clip.id,
          operationId: sent.operationId, state: "preparing"}]});
      }
      if (pathname.endsWith("/job")) {
        assert.deepEqual(JSON.parse(opts.body), {action: "pause"});
        return Response.json({id: "job", state: "paused"});
      }
      sent = JSON.parse(opts.body);
      throw new TypeError("connection lost");
    },
  });
  await assert.rejects(client.getRoomUploads());
  await client.autoConnect();
  const request = async (path, opts) => {
    assert.equal(path, "/api/rooms/room-id/clips/abc/handoff");
    assert.equal(opts.headers.Authorization, "Bearer viewer-only");
    assert.deepEqual(JSON.parse(opts.body), {operationId: "op", fingerprint: file.fingerprint});
    return {ticket: "up_" + "x".repeat(43), expiresAt: 300};
  };
  const job = await startUpload({client, request, session, offer, operationId: "op", paused: true, bytesPerSec: 200});
  assert.equal(job.id, "job");
  assert.equal(sent.paused, true);
  assert.equal(sent.bytesPerSec, 200);
  assert.equal(sent.basePath, "");
  assert.equal(sent.room, room);
  assert.equal(sent.fileToken, handle.token);
  assert.equal((await client.controlRoomUpload(job.id, "pause")).state, "paused");
  await assert.rejects(client.controlRoomUpload("../files", "pause"));
  assert.deepEqual(log, ["POST /local-api/room-uploads", "GET /local-api/room-uploads", "POST /local-api/room-uploads/job"]);
});

test("必须见到服务端接管及助手持久任务才显示可关闭，其他网页任务单独提示", () => {
  const job = {id: "job", room, clip: clip.id, state: "uploading"};
  const summary = (patch, change = {}, rest = {}) => uploadSummary({
    jobs: [{...job, ...change}], state: {clips: [{...clip, ...patch}]}, session, ...rest,
  });
  assert.doesNotMatch(summary({}), /可以关闭/);
  assert.doesNotMatch(summary({assistantUploading: true}, {state: "preparing"}), /可以关闭/);
  assert.match(summary({assistantUploading: true}), /可以关闭/);
  assert.match(summary({assistantUploading: true}, {state: "paused"}), /暂停/);
  assert.doesNotMatch(summary({assistantUploading: true}, {room: "other"}), /可以关闭/);
  assert.doesNotMatch(summary({assistantUploading: true}, {}, {busy: true}), /可以关闭/);
  assert.doesNotMatch(summary({assistantUploading: true}, {}, {connected: false}), /可以关闭/);
  const other = {...clip, id: "raw", autoCut: null};
  assert.doesNotMatch(summary({}, {}, {state: {clips: [{...clip, assistantUploading: true}, other]}}), /可以关闭/);
  assert.match(uploadSummary({session, state: {clips: [other]}, jobs: []}), /网页上传.*保持/);
  assert.match(uploadSummary({session, state: {clips: [other]}, jobs: [], paused: true}), /网页上传已暂停.*传片设置.*恢复.*保持/);
  assert.equal(uploadSummary({session, state: {clips: [{...other, ready: [true]}]}, jobs: []}), "");
});
