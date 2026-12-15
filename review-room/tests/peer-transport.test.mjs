import test from "node:test";
import assert from "node:assert/strict";
import {setImmediate as flush} from "node:timers/promises";
import {createPeerTransport} from "../web/peer-transport.mjs";

const CHUNK = 4 * 1024 * 1024;
const FRAME = 16 * 1024;
const snapshot = {
  stunUrls: ["stun:example.invalid", "turn:unused.invalid"],
  members: [
    {id: "A", online: true, p2p: true}, {id: "B", online: true, p2p: true},
    {id: "C", online: false, p2p: true}, {id: "D", online: true, p2p: false},
  ],
};

// Inject the browser boundary only. Negotiation, protocol parsing, flow
// control, cancellation and route transitions all use the production code.
function channel(label, options) {
  return {
    label, ...options, bufferedAmount: 0, readyState: "connecting", controls: [], frames: [],
    send(data) {
      if (typeof data === "string") this.controls.push(JSON.parse(data));
      else {
        this.frames.push(data.byteLength);
        data = data.slice().buffer;
      }
      if (this.other) queueMicrotask(() => this.other.onmessage({data}));
    },
    close() { this.readyState = "closed"; },
  };
}

function seat(t, memberId, options = {}) {
  const sent = [], connections = [], traffic = [];
  const remote = memberId === "A" ? "B" : "A";
  const peer = createPeerTransport({
    memberId, send: message => { sent.push(message); },
    getSource: () => null, onBytes: event => traffic.push(event),
    createConnection(config) {
      const pc = {
        config, candidates: [],
        sctp: {transport: {iceTransport: {
          getSelectedCandidatePair: () => ({local: {type: "host"}, remote: {type: "srflx"}}),
        }}},
        createDataChannel(label, options) { return this.channel = channel(label, options); },
        async setLocalDescription() {
          this.localDescription = {type: this.remoteDescription ? "answer" : "offer", sdp: "test"};
        },
        async setRemoteDescription(description) { this.remoteDescription = description; },
        async addIceCandidate(candidate) { this.candidates.push(candidate); },
        close() { this.closed = true; },
      };
      connections.push(pc);
      return pc;
    },
    ...options,
  });
  t.after(() => peer.close());
  peer.update(snapshot);
  return {
    peer, sent, connections, traffic, get pc() { return connections.at(-1); },
    status: () => peer.status(remote),
    signal: signal => peer.signal({from: remote, signal}),
    request: (index, signal, clip = "video") => peer.request(remote, clip, index, signal),
  };
}

async function pair(t, file = new Blob(["content"]), options = {}) {
  const getSource = id => id === "video" && {file, chunkSize: CHUNK};
  const a = seat(t, "A", {getSource,...options}), b = seat(t, "B", {getSource});
  await flush();
  b.signal(a.sent[0].signal);
  await flush();
  a.signal(b.sent[0].signal);
  await flush();
  const left = a.pc.channel, right = channel(left.label, {ordered: true});
  b.pc.ondatachannel({channel: right});
  left.other = right;
  right.other = left;
  left.readyState = right.readyState = "open";
  left.onopen();
  right.onopen();
  await flush();
  assert.equal(a.status(), "direct");
  assert.equal(b.status(), "direct");
  return {a, b, left, right};
}

test("only the lower opted-in online ID offers, with STUN and ordered trickle ICE", async t => {
  let changes = 0;
  const a = seat(t, "A", {onChange() { changes++; a.peer.update(snapshot); }});
  const b = seat(t, "B");
  assert.equal(changes, 0);
  assert.equal(a.status(), "connecting");
  assert.equal(a.peer.status("D"), "relay");
  await flush();
  assert.equal(changes, 1);
  assert.equal(a.connections.length, 1);
  assert.equal(b.connections.length, 1);
  assert.deepEqual(a.pc.config.iceServers, [{urls: ["stun:example.invalid"]}]);
  assert.equal(a.pc.channel.ordered, true);
  assert.equal(b.pc.channel, undefined);
  assert.deepEqual(a.sent[0], {type: "rtc_signal", to: "B", signal: {description: {type: "offer", sdp: "test"}}});
  const candidate = {candidate: "candidate:test", sdpMid: "0"};
  a.pc.onicecandidate({candidate: null});
  a.pc.onicecandidate({candidate: {...candidate, toJSON: () => candidate}});
  await flush();
  b.signal(a.sent[1].signal);
  b.peer.signal({from: "D", signal: {fallback: true}});
  await flush();
  assert.deepEqual(b.pc.candidates, []);
  b.signal(a.sent[0].signal);
  await flush();
  assert.deepEqual(b.pc.candidates, [candidate]);
  assert.equal(b.sent[0].signal.description.type, "answer");
  b.signal({candidate: {...candidate, sdpMid: "1"}});
  await flush();
  assert.equal(b.pc.candidates.length, 2);
});

test("bidirectional 4 MiB and tail requests preserve bytes and count only 16 KiB payloads", async t => {
  const bytes = new Uint8Array(CHUNK + 13);
  bytes[FRAME + 4] = 42;
  bytes[CHUNK - 1] = 23;
  bytes[CHUNK] = 97;
  const {a, b, left, right} = await pair(t, new Blob([bytes]));
  const [body, tail, reverse] = await Promise.all([b.request(0), b.request(1), a.request(1)]);
  assert.deepEqual(new Uint8Array(body), bytes.subarray(0, CHUNK));
  assert.deepEqual(new Uint8Array(tail), bytes.subarray(CHUNK));
  assert.deepEqual(reverse, tail);
  assert.deepEqual(left.frames, [...Array(CHUNK / FRAME).fill(FRAME), 13]);
  assert.deepEqual(right.frames, [13]);
  assert.equal(left.binaryType, "arraybuffer");
  const total = (seat, direction) => seat.traffic.filter(row => row.direction === direction)
    .reduce((sum, {bytes}) => sum + bytes, 0);
  assert.equal(total(a, "upload"), CHUNK + 13);
  assert.equal(total(b, "download"), CHUNK + 13);
  assert.deepEqual(a.traffic.find(row => row.direction === "download"),
    {memberId: "B", clipId: "video", direction: "download", bytes: 13});
});

test("absent or out-of-bounds sources cannot expose bytes", async t => {
  const {a, b, left} = await pair(t);
  await assert.rejects(b.request(-1));
  await assert.rejects(b.request(0.1));
  await assert.rejects(b.request(1));
  await assert.rejects(b.request(Number.MAX_SAFE_INTEGER));
  await assert.rejects(b.request(0, undefined, "private"));
  assert.equal(left.frames.length, 0);
  assert.equal(a.traffic.length, 0);
  assert.equal(b.status(), "direct");
});

test("backpressure pauses uploads and abort drops queued work without killing the channel", async t => {
  const {a, b, left, right} = await pair(t);
  left.bufferedAmount = 256 * 1024;
  const controller = new AbortController();
  const first = b.request(0, controller.signal);
  const queued = Array.from({length: 3}, () => b.request(0));
  await assert.rejects(b.request(0));
  await flush();
  assert.equal(left.frames.length, 0);
  controller.abort();
  await assert.rejects(first, {name: "AbortError"});
  await assert.rejects(b.request(0, controller.signal), {name: "AbortError"});
  assert.deepEqual(right.controls.at(-1), {type: "cancel", id: 1});
  left.bufferedAmount = 0;
  left.onbufferedamountlow();
  await Promise.all(queued);
  assert.deepEqual(left.frames, [7, 7, 7]);
  assert.equal(a.status(), "direct");
});

test("aborting mid-body ignores buffered frames without corrupting the next response", async t => {
  const {b, right} = await pair(t);
  right.other = null;
  const controller = new AbortController();
  const first = b.request(0, controller.signal);
  right.onmessage({data: JSON.stringify({type: "chunk", id: 1, length: FRAME + 1})});
  right.onmessage({data: new ArrayBuffer(FRAME)});
  controller.abort();
  await assert.rejects(first, {name: "AbortError"});
  right.onmessage({data: new ArrayBuffer(1)});
  const next = b.request(1);
  right.onmessage({data: JSON.stringify({type: "chunk", id: 2, length: 2})});
  right.onmessage({data: new Uint8Array([7, 9]).buffer});
  assert.deepEqual(new Uint8Array(await next), Uint8Array.from([7, 9]));
  assert.equal(b.status(), "direct");
});

test("malformed payloads fail closed, notify the peer once and stay relayed until rejoin", async t => {
  const {a, b, right} = await pair(t);
  const pending = b.request(0);
  right.onmessage({data: JSON.stringify({type: "chunk", id: 1, length: CHUNK + 1})});
  await assert.rejects(pending);
  b.peer.fallback("A");
  a.signal(b.sent.at(-1).signal);
  assert.equal(a.status(), "relay");
  assert.equal(b.status(), "relay");
  assert.equal(b.sent.filter(frame => frame.signal.fallback).length, 1);
  assert.equal(a.sent.filter(frame => frame.signal.fallback).length, 0);
  a.peer.update(snapshot);
  assert.equal(a.connections.length, 1);
  a.peer.update({members: []});
  a.peer.update(snapshot);
  assert.equal(a.connections.length, 2);
  assert.equal(a.status(), "connecting");
});

test("unsupported, failed signaling and non-direct ICE all choose relay", async t => {
  const unsupported = seat(t, "A", {createConnection() { throw new Error("unavailable"); }});
  assert.equal(unsupported.status(), "relay");
  const broken = seat(t, "A", {send() { throw new Error("offline"); }});
  const unexpected = seat(t, "B");
  unexpected.signal({description: {type: "answer", sdp: "invalid"}});
  const {a} = await pair(t);
  const ice = a.pc.sctp.transport.iceTransport;
  ice.getSelectedCandidatePair = () => ({local: {type: "host"}, remote: {type: "relay"}});
  ice.onselectedcandidatepairchange();
  await flush();
  for (const side of [broken, unexpected, a]) assert.equal(side.status(), "relay");
});

test("stale SDP completion cannot answer after a seat is removed or replaced", async t => {
  const b = seat(t, "B");
  const gate = Promise.withResolvers();
  b.pc.setRemoteDescription = () => gate.promise;
  b.signal({description: {type: "offer", sdp: "old"}});
  await flush();
  b.peer.update({members: []});
  b.peer.update(snapshot);
  gate.resolve();
  await flush();
  assert.equal(b.sent.length, 0);
  assert.equal(b.status(), "connecting");
  b.peer.close();
  b.peer.update(snapshot);
  assert.equal(b.status(), "relay");
});

test("unanswered negotiation and stalled reads both time out and reject outstanding work", async t => {
  t.mock.timers.enable({apis: ["Date", "setTimeout"]});
  const waiting = seat(t, "A");
  const {b, right} = await pair(t);
  right.other = null;
  const pending = assert.rejects(b.request(0));
  t.mock.timers.tick(8000);
  await pending;
  assert.equal(waiting.status(), "relay");
  assert.equal(b.status(), "relay");
});

test("the absolute deadline also bounds a slow trickle of frames", async t => {
  t.mock.timers.enable({apis: ["Date", "setTimeout"]});
  const {b, right} = await pair(t);
  right.other = null;
  const pending = assert.rejects(b.request(0));
  right.onmessage({data: JSON.stringify({type: "chunk", id: 1, length: CHUNK})});
  for (let i = 0; i < 6; i++) {
    t.mock.timers.tick(7000);
    right.onmessage({data: new ArrayBuffer(FRAME)});
  }
  assert.equal(b.status(), "direct");
  t.mock.timers.tick(3000);
  await pending;
  assert.equal(b.status(), "relay");
});

test("closing a link rejects pending reads and prevents late file data from reaching the wire", async t => {
  const reading = Promise.withResolvers(), started = Promise.withResolvers();
  const source = {
    size: 1,
    slice: () => ({arrayBuffer() {
      started.resolve();
      return reading.promise;
    }}),
  };
  const {a, b, left} = await pair(t, source);
  const pending = assert.rejects(b.request(0));
  await started.promise;
  a.peer.close();
  b.peer.close();
  reading.resolve(new ArrayBuffer(1));
  await pending;
  await flush();
  assert.equal(left.frames.length, 0);
  assert.equal(a.traffic.length, 0);
});

test("an oversized remote send queue cannot hold unbounded pending uploads", async t => {
  const {a, left} = await pair(t);
  left.bufferedAmount = 256 * 1024;
  for (let id = 1; id <= 5; id++) {
    left.onmessage({data: JSON.stringify({type: "get", id, index: 0, clipId: "video"})});
  }
  assert.equal(a.status(), "relay");
  await flush();
  assert.equal(left.frames.length, 0);
});

test("four queued 4 MiB chunks keep progressing at 2 Mbps beyond 45 seconds", async t => {
  t.mock.timers.enable({apis: ["Date", "setTimeout"]});
  const {b, right} = await pair(t);
  right.other = null;
  const requests = Promise.allSettled(Array.from({length: 4}, (_, index) => b.request(index)));
  // A 16 KiB frame every 64 ms takes 16.384 s per chunk, 65.536 s total.
  const frame = new ArrayBuffer(FRAME);
  for (let id = 1; id <= 4; id++) {
    right.onmessage({data: JSON.stringify({type: "chunk", id, length: CHUNK})});
    for (let offset = 0; offset < CHUNK; offset += FRAME) {
      t.mock.timers.tick(64);
      right.onmessage({data: frame});
    }
    assert.equal(b.status(), "direct", "still direct after chunk " + id);
  }
  assert.deepEqual((await requests).map(r => r.value?.byteLength), [CHUNK, CHUNK, CHUNK, CHUNK]);
});

test("a peer cannot starve the first request by serving later chunks out of order", async t => {
  const {b, right} = await pair(t);
  right.other = null;
  const pending = Promise.allSettled([b.request(0), b.request(1)]);
  right.onmessage({data: JSON.stringify({type: "chunk", id: 2, length: CHUNK})});
  assert.equal(b.status(), "relay");
  assert.deepEqual((await pending).map(r => r.status), ["rejected", "rejected"]);
});

test("continuous 512 kbps extends the active chunk budget, a subsequent stall still falls back", async t => {
  t.mock.timers.enable({apis:["Date","setTimeout"]});
  const {b,right} = await pair(t);
  right.other = null;
  const pending = assert.rejects(b.request(0));
  right.onmessage({data: JSON.stringify({type:"chunk", id:1, length:CHUNK})});
  for (let i = 0; i < 200; i++) {
    t.mock.timers.tick(256);
    right.onmessage({data:new ArrayBuffer(FRAME)});
  }
  assert.equal(b.status(), "direct");
  t.mock.timers.tick(8000);
  await pending;
  assert.equal(b.status(), "relay");
});

test("recovery replaces only the chosen pair and ignores stale fallback", async t => {
  const a = seat(t,"A");
  a.peer.update({members:snapshot.members.map(m => ({...m,online:true,retryP2P:true}))});
  a.peer.fallback("B");
  assert.equal(a.peer.retry("B"),true);
  assert.equal(a.peer.retry("B"),false);
  await flush();
  assert.equal(a.connections.length,3);
  assert.equal(a.connections[1].closed,undefined);
  a.signal({fallback:true});
  assert.equal(a.connections[2].closed,undefined);
  assert.equal(a.status(),"relay");
  assert.equal(a.peer.details("B").retrying,true);
});

test("network recovery is bounded and opt-out cancels the pending retry", async t => {
  t.mock.timers.enable({apis:["Date","setTimeout"]});
  const a = seat(t,"A");
  a.peer.update({members:snapshot.members.map(m => ({...m,retryP2P:true}))});
  a.peer.fallback("B");
  a.peer.recover();
  a.peer.recover();
  for (const delay of [2000,8000,30000]) {
    const count = a.connections.length;
    t.mock.timers.tick(delay-1);
    assert.equal(a.connections.length,count);
    t.mock.timers.tick(1);
    assert.equal(a.connections.length,count+1);
    t.mock.timers.tick(8000);
    await flush();
  }
  a.peer.recover();
  t.mock.timers.tick(60000);
  assert.equal(a.connections.length,4);
  const b = seat(t,"A");
  b.peer.update({members:snapshot.members.map(m => ({...m,retryP2P:true}))});
  b.peer.fallback("B");
  b.peer.recover();
  b.peer.update({members:[]});
  t.mock.timers.tick(60000);
  assert.equal(b.connections.length,1);
});

test("crossed retries share one generation and stale ICE/SDP cannot disturb it", async t => {
  const a=seat(t,"A"), b=seat(t,"B");
  await flush();
  for (const [seat,id] of [[a,"B"],[b,"A"]]) {
    seat.peer.update({members:snapshot.members.map(m=>({...m,retryP2P:true}))});
    seat.peer.fallback(id);
    assert(seat.peer.retry(id));
  }
  b.signal(a.sent.at(-1).signal);
  a.signal(b.sent.at(-1).signal);
  await flush();
  b.signal({description:{type:"offer",sdp:"stale"}});
  b.signal({candidate:{candidate:"old"}});
  b.signal(a.sent.at(-1).signal);
  await flush();
  assert.equal(b.pc.remoteDescription.sdp,"test");
  assert.equal(b.pc.candidates.length,0);
  assert.equal(b.connections.length,2);
  assert.equal(a.connections.length,2);
  assert.equal(b.sent.at(-1).signal.generation,1);
});

test("brief ICE disconnection recovers without tearing down the channel", async t => {
  t.mock.timers.enable({apis:["Date","setTimeout"]});
  const {a} = await pair(t);
  a.pc.iceConnectionState = "disconnected";
  a.pc.oniceconnectionstatechange();
  t.mock.timers.tick(3000);
  a.pc.iceConnectionState = "connected";
  a.pc.oniceconnectionstatechange();
  t.mock.timers.tick(10000);
  assert.equal(a.status(),"direct");
});

test("first ICE timeout gets a bounded second chance while relay remains available", async t => {
  t.mock.timers.enable({apis:["Date","setTimeout"]});
  const a = seat(t,"A");
  a.peer.update({members:snapshot.members.map(m => ({...m,retryP2P:true}))});
  await flush();
  t.mock.timers.tick(8000);
  await flush();
  assert.equal(a.peer.status("B"), "relay");
  t.mock.timers.tick(2000);
  await flush();
  assert.equal(a.connections.length, 2);
  assert.equal(a.peer.status("B"), "relay");
  assert.equal(a.sent.filter(x => x.signal.retry).length, 1);
  t.mock.timers.tick(8000);
  await flush();
  t.mock.timers.tick(60000);
  assert.equal(a.connections.length, 2, "no repeated probes after an initial failure");
});

test("intentional upload pause survives the direct idle deadline without reporting a missing file", async t => {
  t.mock.timers.enable({apis:["Date","setTimeout"]});
  let paused=true;
  const {a,b,left}=await pair(t,undefined,{isUploadPaused:()=>paused});
  const pending=b.request(0);
  for(let i=0;i<22;i++){
    await flush();
    t.mock.timers.tick(500);
  }
  assert.equal(left.frames.length,0);
  assert.equal(b.status(),"direct");
  paused=false;
  await flush();
  t.mock.timers.tick(500);
  assert.equal(new TextDecoder().decode(await pending),"content");
  assert.equal(a.status(),"direct");
});
