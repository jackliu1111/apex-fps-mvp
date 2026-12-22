import {test} from "node:test";
import assert from "node:assert/strict";
import {clipName, clipProblem, cutMetadata, recordings, openOutput} from "../web/auto-cut-files.mjs";

test("traceable names use original position, room clock uses exact relative milliseconds", () => {
  const clip = {start:495.123,end:587.9};
  assert.equal(clipName("排位_第一局.mkv",1,clip), "排位_第一局__F02__00-08-15_00-09-47.mp4");
  const time = {id: "one", start: Date.parse("2026-12-20T20:15:32Z")};
  const {autoCut} = cutMetadata(time,clip);
  assert.equal(autoCut.taskId, "one");
  assert.equal(autoCut.startMs,495123);
  assert.equal(autoCut.endMs,587900);
});

test("nested source discovery excludes output, highlights, and known edits", async () => {
  const file = {kind:"file"};
  const dir = files => ({kind:"directory",entries: () => Object.entries(files)});
  const sub = dir({"match.mp4":file, "match_成盒1.mp4":file, "match_被扶起2.mp4":file,"match__F02__00-00-00_00-00-40.mp4":file});
  const root = dir({ApexLocalCut:sub,highlights:sub,month:sub,".hidden":sub});
  const found = [];
  for await (const [path] of recordings(root,new AbortController().signal)) found.push(path);
  assert.deepEqual(found,["month/match.mp4"]);
});

test("foreign output folder is not adopted or overwritten",async () => {
  const foreign = {async getFileHandle(name,opts) {
    assert.equal(opts,undefined);
    throw new DOMException("missing","NotFoundError");
  }};
  await assert.rejects(openOutput({name:"Apex",getDirectoryHandle:async () => foreign}),/未写入/);
});

test("same path is processed once per stable file, including a later replacement", async () => {
  const {createDirectoryWatcher} = await import("../../site/directory-watcher.mjs");
  let file = {size:10,lastModified:10};
  const handle = {kind:"file",getFile:async () => file};
  const ready = [];
  const watcher = createDirectoryWatcher({trackReplacements:true,onReady:item => ready.push(item.file.size)});
  await watcher.start({entries: () => [["game.mp4",handle]]});
  try {
    for (const size of [10,11,12,12,12,12,12,30,30,30,30]) {
      file = {size,lastModified:size};
      await watcher.pollNow();
    }
    assert.deepEqual(ready,[12,30]);
  } finally { watcher.stop(); }
});

test("only saved clips covering the request within room limits can be shared", () => {
  const clip = {saved:true, artifact:{}, start:5, end:10, actualStart:4, actualEnd:10,
    measuredDuration:6, bytes:2_000_000_000};
  assert.equal(clipProblem(clip), null);
  assert.match(clipProblem({...clip, bytes:clip.bytes + 1}), /2 GB/);
  assert.match(clipProblem({...clip, actualStart:5.01, measuredDuration:4.99}), /覆盖/);
  assert.match(clipProblem({...clip, measuredDuration:80}), /时长/);
  assert.equal(clipProblem({...clip, verificationError:"解码失败"}), "解码失败");
  assert.ok(clipProblem({...clip, saved:false}));
});
