import {formatDuration} from "../../site/media-time.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {clipName} from "../../site/auto-cut-files.mjs";
import {
  clipTitle, displayClipName, formatBytes, measureRate, memberTransfer,
  rateLifetime, transferEstimate, uploadedBytes,
} from "../web/clip-status.mjs";

test("numbered clips keep short titles when moved and when clearing a custom title", () => {
  const clip = {name:"选片__F08__00-01-10_00-01-25.mp4", sourceNumber:2, sourceName:"20261226 亡灵", uploaderName:"阿夏"};
  assert.equal(clipTitle(clip), "片段 02");
  assert.equal(clipTitle({...clip, displayName:"绕后"}), "绕后");
  assert.equal(clipTitle({...clip, groupId:"new", displayName:""}), "片段 02");
  assert.equal(clipTitle({...clip, sourceNumber:103}), "片段 103");
  assert.equal(clipTitle({name:"排位.mp4"}), "排位.mp4");
});

test("manual cuts show their range and keep repeated selections distinct", () => {
  assert.equal(displayClipName("选片__F01__00-00-11_00-00-33.mp4"), "选片 1 · 00:11–00:33");
  assert.equal(displayClipName("选片__F01__00-00-11_00-00-33__v02.mp4"), "选片 1 (2) · 00:11–00:33");
  assert.equal(displayClipName("选片__F10__01-02-03_01-03-04.mp4"), "选片 10 · 01:02:03–01:03:04");
  const original = "排位__F10__01-02-03_01-03-04.mp4";
  assert.equal(displayClipName(original), original);
});

test("WebM selections keep their container extension and the same room labels", () => {
  const name = clipName("选片", 0, {start: 11.84, end: 33.84}, "webm");
  assert.equal(name, "选片__F01__00-00-11_00-00-33.webm");
  assert.equal(displayClipName(name), "选片 1 · 00:11–00:33");
  assert.equal(displayClipName("选片__F01__00-00-11_00-00-33__v02.webm"), "选片 1 (2) · 00:11–00:33");
});

test("compact labels preserve extensions and real names while removing exported batch IDs", () => {
  assert.equal(displayClipName("B-01-3e4fe7a9-5697-41ab-95f3-03683a935b7a.mp4"), "B-01.mp4");
  assert.equal(displayClipName("A.mkv"), "A.mkv");
  assert.equal(displayClipName("对局_2026-12-11_18-11-04.webm"), "对局_2026-12-11_18-11-04.webm");
  assert.equal(formatDuration(2.989), "00:02");
  assert.equal(formatDuration(3705), "1:01:45");
  assert.equal(formatBytes(4194304), "4.2 MB");
});

test("uploaded bytes use sparse chunks and exact tail size in any completion order", () => {
  const clip = {size: 6731633, chunkSize: 4194304, ready: [false, true]};
  assert.equal(uploadedBytes(clip), 2537329);
  clip.ready[0] = true;
  assert.equal(uploadedBytes(clip), 6731633);
});

test("rates use committed byte deltas, expire when idle and clear on completion or reset", () => {
  const base = measureRate(null, 1000000, 100);
  assert.equal(transferEstimate(base, 3000000, 100), "");
  const next = measureRate(base, 3000000, 1100);
  assert.equal(transferEstimate(next, 3000000, 1100), "2.0 MB/s · 约 2 秒");
  assert.equal(measureRate(next, 3000000, 6700), next);
  assert.equal(transferEstimate(next, 3000000, 1100 + rateLifetime), "等待新分片");
  assert.equal(transferEstimate(next, 0, 1100 + rateLifetime), "");
  assert.equal(measureRate(next, 0, 7100).rate, undefined);
});

test("rapid commits are accumulated before a speed is shown", () => {
  let sample = measureRate(null, 0, 0);
  sample = measureRate(sample, 1000000, 75);
  assert.equal(sample.rate, undefined);
  sample = measureRate(sample, 3000000, 500);
  assert.equal(sample.rate, 6000000);
});

test("an early commit followed by idle renders never generates a speed", () => {
  const initial = measureRate(null, 0, 0);
  const burst = measureRate(initial, 4194304, 75);
  const idle = measureRate(burst, 4194304, 8100);
  assert.equal(transferEstimate(idle, 2000000, 8100), "等待新分片");
});

test("member transfer status separates original files, cache recovery, waiting and interruptions", () => {
  const member = {id: "a"};
  const clip = {size: 1000, progress: {a: 0.25}, uploader: "a", hasSource: true};
  const view = options => memberTransfer(clip, member, {available: 500, connected: true, downloading: true, ...options});
  assert.deepEqual(view(), {status: "本地原文件", ready: true});
  clip.hasSource = false;
  assert.deepEqual(view(), {status: "下载", bytes: 250, measuring: true});
  assert.equal(view({downloading: false}).status, "等待下载");
  assert.equal(view({available: 250}).status, "等待上传");
  assert.equal(view({connected: false}).status, "等待重连");
  assert.equal(view({deferred: true}).status, "缓存空间不足");
  clip.interrupted = true;
  assert.deepEqual(view(), {status: "待重选原文件"});
  clip.uploader = "b";
  assert.deepEqual(view(), {status: "下载", bytes: 250, measuring: true});
  assert.deepEqual(view({available: 250}), {status: "上传中断", bytes: 250});
  clip.progress.a = 1;
  assert.deepEqual(view(), {status: "本地缓存", ready: true});
});

test("ownership after handoff does not imply a local file",()=>{
  const clip={uploader:"host",sender:"workspace",hasSource:true,progress:{host:0},size:32};
  assert.equal(!!memberTransfer(clip,{id:"host"},{connected:true,available:0}).ready,false);
});
