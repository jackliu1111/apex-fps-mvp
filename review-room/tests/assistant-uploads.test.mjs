import assert from "node:assert/strict";
import test from "node:test";
import {createLocalHelperClient} from "../../site/local-helper-client.mjs";
const room = "room-id", member = "owner";
const origin = "http://127.0.0.1:18794";
const helper = {origin, status: "connected", capabilities: ["room-upload"]};
const clip = {id: "abc", uploader: member, sender: member, size: 350, ready: [true, false],
  chunkSize: 250, autoCut: {start: 4, end: 9}, hasSource: true};
const handle = {origin, kind: "local-helper", scope: "room-auto-cut", token: "file-token",
  roomUploadReady: true, size: 350, name: "合并.mp4", relPath: "private"};
const file = {handle, fingerprint: "fingerprint"};
test("旧助手上传任务仍可读取和暂停，未配对时拒绝访问", async () => {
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
  await assert.rejects(client.startRoomUpload({operationId: "op", paused: true, bytesPerSec: 200,
    fileToken: handle.token, room, clip: clip.id, name: handle.name, fingerprint: file.fingerprint, basePath: ""}));
  const job = (await client.getRoomUploads()).find(item => item.operationId === "op");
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
