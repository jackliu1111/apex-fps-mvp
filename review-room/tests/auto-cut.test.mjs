import {test} from "node:test";
import assert from "node:assert/strict";
import {clipName, sourceClock, cutMetadata, recordings, openOutput} from "../web/auto-cut-files.mjs";

test("traceable names use original position, room clock uses exact relative milliseconds", () => {
  const clip = {start:495.123,end:587.9};
  assert.equal(clipName("排位_第一局.mkv",1,clip), "排位_第一局__F02__00-08-15_00-09-47.mp4");
  const time = sourceClock("2026-12-20_20-15-32Z.mp4",900);
  assert.equal(cutMetadata(time,clip).recordingTime.at,Date.parse("2026-12-20T20:23:47.123Z"));
  assert.equal(sourceClock("2026-12-20_201532_排位_恶灵.mp4",900).start, new Date(2026,11,20,20,15,32).getTime());
  const replay = sourceClock("Replay 2026-12-20_20-30-32Z.mp4",900);
  assert.equal(replay.start,time.start);
  assert.equal(cutMetadata(sourceClock("unknown.mp4",900),clip).recordingTime,undefined);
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
