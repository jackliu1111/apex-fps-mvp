import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {createLocalHelperClient} from "../../site/local-helper-client.mjs";

const media = await readFile(new URL("../../tests/fixtures/recordings-v1/A.mp4", import.meta.url));
const job = {id: "recording-id", name: "A.mp4", size: media.length, modTimeMs: 1};

async function connectFolder() {
  const calls = [];
  let revision = 7, denied = false;
  const scope = () => ({watch: {configured: true, name: "Recordings", revision}});
  const client = createLocalHelperClient({
    storage: null, locationObj: {protocol: "https:"},
    async fetchImpl(url, init) {
      const u = new URL(url), path = u.pathname.slice("/local-api/".length);
      if (path === "health") return Response.json({
        ok: true, authenticated: true, version: "0.7.0",
        capabilities: ["recording-watch", "staging"], scopes: scope(),
      });
      assert.equal(init.headers["X-Helper-Token"], "folder-test");
      const rev = Number(u.searchParams.get("watchRevision"));
      calls.push({path, rev, method: init.method, range: init.headers.Range});
      if (path === "pick-dir") {
        assert.equal(JSON.parse(init.body).scope, "watch");
        revision++;
        return Response.json({ok: true, name: "Recordings", scopes: scope()});
      }
      if (denied) return Response.json({error: "授权已过期"}, {status: 403});
      if (path === "recordings") return Response.json({watchRevision: revision, jobs: [job]});
      if (rev !== revision) return Response.json({error: "录像目录已更改"}, {status: 409});
      if (path.endsWith("/analysis")) return Response.json({duration: 60});
      if (path.endsWith("/source")) return new Response(media.subarray(0, 64), {status: 206, headers: {
        "Content-Range": "bytes 0-63/" + media.length, "Content-Length": "64",
      }});
      throw Error("unexpected operation " + path);
    },
  });
  await client.connect({token: "folder-test"});
  return {client, calls, revoke: () => { denied = true; }};
}

test("room reads only summary and requested source ranges at the authorized revision", async () => {
  const {client, calls} = await connectFolder();
  const {recordings} = client;
  const {watchRevision} = await recordings.list();
  const file = recordings.file(job, watchRevision);
  assert.equal(file.createWritable, undefined);
  assert(media.subarray(0, 64).equals(Buffer.from(await file.slice(0, 64).arrayBuffer())));
  assert.equal((await recordings.analysis(job.id, watchRevision)).duration, 60);
  assert.deepEqual(calls.map(c => c.path), ["recordings", "recordings/recording-id/source", "recordings/recording-id/analysis"]);
  assert(calls.every(c => c.method === "GET"));
  assert.equal(calls[1].range, "bytes=0-63");
  assert(calls.slice(1).every(c => c.rev === watchRevision));
});

test("identical folder names never grant access through an earlier revision", async () => {
  const {client} = await connectFolder();
  const {recordings} = client;
  const previous = await recordings.list();
  const file = recordings.file(job, previous.watchRevision);
  const folder = client.getState().scopes.watch.name;
  await client.pickDirectory("watch");
  assert.equal(client.getState().scopes.watch.name, folder);
  await assert.rejects(file.slice(0, 64).arrayBuffer(), {status: 409});
  await assert.rejects(recordings.analysis(job.id, previous.watchRevision), {status: 409});
  const fresh = await recordings.list();
  assert.notEqual(fresh.watchRevision, previous.watchRevision);
  assert.equal((await recordings.analysis(job.id, fresh.watchRevision)).duration, 60);
});

test("a revoked authority rejects both summary and source before any bytes are consumed", async () => {
  const {client, revoke} = await connectFolder();
  const {recordings} = client;
  const {watchRevision} = await recordings.list();
  const file = recordings.file(job, watchRevision);
  revoke();
  await assert.rejects(file.slice(0, 64).arrayBuffer(), {status: 403});
  await assert.rejects(recordings.analysis(job.id, watchRevision), {status: 403});
});

test("disconnect and malformed paths cannot fall back to unscoped file access", async () => {
  const {client, calls} = await connectFolder();
  const {recordings} = client;
  const {watchRevision} = await recordings.list();
  const file = recordings.file(job, watchRevision);
  assert.throws(() => recordings.file(job, 0));
  assert.throws(() => recordings.analysis("../old", watchRevision));
  client.disconnect();
  await assert.rejects(file.slice(0, 64).arrayBuffer(), {name: "AbortError"});
  await assert.rejects(recordings.analysis(job.id, watchRevision));
  assert.equal(calls.length, 1);
});
