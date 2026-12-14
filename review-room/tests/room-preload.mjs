// Real HTTP backpressure: leave the first accepted PUT half-open and measure
// whether other rooms can finish, without mocking clocks or transport state.
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {request} from "node:http";
import {setTimeout as delay} from "node:timers/promises";

const base = new URL(process.argv[2]);
assert.equal(base.hostname, "127.0.0.1");
assert.equal(base.protocol, "http:");
const payload = await readFile(new URL("../../tests/fixtures/recordings-v1/B.mp4", import.meta.url));
const rooms = [];
const auth = owner => ({Authorization: "Bearer " + owner.token});

async function waitFor(label, condition, timeout = 5000) {
  const end = performance.now() + timeout;
  while (!condition()) {
    if (performance.now() >= end) throw new Error("Timed out: " + label);
    await delay(25);
  }
}

async function post(path, data, owner) {
  const res = await fetch(new URL(path, base), {
    method: "POST", headers: {"Content-Type": "application/json", ...owner && auth(owner)}, body: JSON.stringify(data),
  });
  assert.equal(res.status, 201);
  return res.json();
}

async function addRoom(name) {
  const room = await post("/api/rooms", {name});
  rooms.push(room);
  room.path = "/api/rooms/" + room.room;
  const socket = room.socket = new WebSocket(new URL(room.path + "/socket", base).href.replace("http:", "ws:"));
  socket.onopen = () => socket.send(JSON.stringify({token: room.token, p2p: false}));
  socket.onmessage = ({data}) => {
    const frame = JSON.parse(data);
    if (frame.members) room.state = frame;
  };
  await waitFor("admission", () => room.state);
  const clip = await post(room.path + "/clips", {name: "B.mp4", size: payload.length, width: 320, height: 180, duration: 60}, room);
  room.chunk = new URL(room.path + "/clips/" + clip.id + "/chunks/0", base);
  await waitFor("registration", () => room.state.clips.length === 1);
  return room;
}

let upload;
try {
  const first = await addRoom("Slow");
  const accepted = Promise.withResolvers();
  const finished = Promise.withResolvers();
  upload = request(first.chunk, {method: "PUT", headers: {
    ...auth(first), "Content-Length": payload.length, Expect: "100-continue",
  }}, res => {
    res.resume();
    finished.resolve(res.statusCode);
  });
  upload.on("error", err => { accepted.reject(err); finished.resolve(0); });
  upload.on("continue", () => {
    upload.write(payload.subarray(0, 1024));
    accepted.resolve();
  });
  upload.flushHeaders();
  await accepted.promise;
  const start = performance.now();
  const others = await Promise.all([addRoom("Second"), addRoom("Third")]);
  assert(others.every(r => !r.state.uploadFocus), "no extra lanes in the ordinary first turn");
  try {
    await Promise.all(others.map(async room => {
      await waitFor("a waiting room to get an upload turn", () => room.state.uploadFocus, 16000);
      const res = await fetch(room.chunk, {method: "PUT", headers: auth(room), body: payload});
      assert.equal(res.status, 204);
      await waitFor("commit", () => room.state.clips[0].ready[0]);
      console.log("Committed", payload.length, "bytes at", Math.round(performance.now() - start), "ms");
    }));
    assert.equal(first.state.clips[0].ready[0], false);
  } finally {
    upload.end(payload.subarray(1024));
    const status = await finished.promise;
    console.log("First upload finished with HTTP", status, "after", Math.round(performance.now() - start), "ms");
    assert.equal(status, 204, "first PUT was interrupted");
  }
  console.log("PASS two rooms made progress while preserving a slow room's in-flight chunk");
} finally {
  upload?.destroy();
  await Promise.all(rooms.map(async r => {
    r.socket?.close();
    if (r.path) await fetch(new URL(r.path + "/leave", base), {method: "POST", headers: auth(r)});
  }));
}
