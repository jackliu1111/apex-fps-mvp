// Use an isolated Chrome profile and real File System Access handles in OPFS.
// Only the directory picker is substituted. The model, export and relay are real.
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {chromium} from "playwright-core";
import {observeMedia} from "./observe-media.mjs";

const url = new URL(process.argv[2]);
assert.equal(url.hostname, "127.0.0.1");
const source = await readFile(new URL("../../tests/fixtures/recordings-v1/B.mp4", import.meta.url));
const browser = await chromium.launch({channel: process.env.REVIEW_BROWSER_CHANNEL || "chrome"});
const clients = [];
async function join(name, address, pass) {
  const page = await browser.newPage();
  const client = {page};
  clients.push(client);
  page.on("pageerror", e => console.error(e));

  page.on("response", r => {if (r.status() >= 400) console.error(r.url(),r.status());});
  page.on("websocket", ws => ws.on("framereceived", ({payload}) => {
    client.state = observeMedia(client.state, JSON.parse(payload.toString()));
  }));
  await page.route("**/sample.mp4", route => route.fulfill({body:source,contentType:"video/mp4"}));
  await page.goto(address);
  await page.locator("#directEnabled").uncheck();
  await page.fill("#name", name);
  if (pass) await page.fill("#pass", pass);
  await page.click("#submit");
  await page.locator("#room").waitFor();
  return page;
}
async function run(page, name) {
  await page.evaluate(async () => {
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle("Recordings", {create:true});
    window.showDirectoryPicker = async () => root;
    window.record = async (dir,name) => {
      const dest = await root.getDirectoryHandle(dir,{create:true});
      const writer = await (await dest.getFileHandle(name,{create:true})).createWritable();
      await writer.write(await (await fetch("/sample.mp4")).blob());
      await writer.close();
    };
    await window.record("old","2026-11-19_10-10-10.mp4");
  });
  await page.click("#autoCut");
  await page.click("#cutPick");
  await page.waitForFunction(() => document.querySelector("#cutStatus").textContent.includes("正在监听"),null,{timeout:8000});
  assert.equal(await page.innerText("#autoCut"), "监听中");
  await page.evaluate(async name => {
    await window.record("highlights","2026-12-20_20-15-30.mp4");
    await window.record("_recording_obs", "temporary.mp4");
    await window.record("_2026-12", name + ".mp4");
  }, name);
  await page.waitForFunction(() => /重试上传|已交给/.test(document.querySelector("#cutTasks").textContent),null,{timeout:45000});
  const manifest = await page.evaluate(async name => {
    let dir = await window.showDirectoryPicker();
    dir = await dir.getDirectoryHandle("ApexLocalCut");
    for await (const entry of dir.values()) if (entry.kind === "directory") { dir = await entry.getDirectoryHandle(name); break; }
    return JSON.parse(await (await (await dir.getFileHandle("manifest.json")).getFile()).text());
  },name);
  assert.equal(manifest.clips.length, 1);
  assert.equal(manifest.strategy, "room-cut-v3");
  assert.equal(manifest.source, name+".mp4");
  assert(manifest.clips[0].endMs < manifest.durationMs);
  const clip = manifest.clips[0];
  assert.equal(clip.exportMode, "copy");
  assert.equal(clip.fallbackReason, null);
  assert.deepEqual([clip.requestedStartMs, clip.requestedEndMs], [11840, 33840]);
  assert(clip.startMs < clip.requestedStartMs && clip.endMs >= clip.requestedEndMs);
  assert.match(await page.innerText("#cutTasks"), /原画剪辑/);
  await page.locator("#cutTasks small").filter({hasText:/用时 \d+:\d{2}/}).waitFor();
  console.log(clip);

}
async function checkWatchEntry(page) {
  await page.click("#autoCut");
  const dialog = page.locator("#cutDialog");
  assert(await page.locator("#cutPick").isVisible(), "the folder picker should be available without choosing a tool");
  assert(await page.locator("#cutDrop").isVisible());
  assert.match(await dialog.innerText(), /自动剪辑并分享给本房间/);
  assert.match(await dialog.innerText(), /选片前的画面/);
  if (process.platform === "win32") {
    await page.click("#cutOpenHelper");
    await page.locator("#localHelperDialog[open]").waitFor();
    assert(await page.locator("#localHelperConnect").isVisible());
    assert(await page.locator("#localHelperDownload").isVisible());
    await page.keyboard.press("Escape");
    await page.locator("#localHelperDialog").waitFor({state: "hidden"});
    assert(await dialog.isVisible());
    assert(await page.locator("#cutOpenHelper:focus").count());
    console.log("PASS Windows opens the assistant optionally and returns to the directory picker");
  }
  await page.click("#cutDialog [data-close]");
}
try {
  const a = await join("Jack",url.href);
  await checkWatchEntry(a);
  await a.click("#inviteButton");
  const b = await join("队友",await a.inputValue("#invite"),await a.inputValue("#sharePass"));
  await a.click("#inviteDialog [data-close]");
  const pending = Promise.withResolvers();
  for (const page of [a,b]) await page.route("**/assets/efficientsed/model.json", async route => {
    await pending.promise;
    await route.continue();
  });
  await a.route("**/api/rooms/*/clips", route => route.fulfill({status:507,json:{error:"容量不足"}}), {times:1});
  const runs = Promise.all([run(a,"game"),run(b,"任意录像")]);
  runs.catch(() => {});
  await b.waitForFunction(() => document.querySelector("#cutActivity")?.innerText.includes("Jack") &&
    document.querySelector("#cutActivity")?.innerText.includes("分析"),null,{timeout:13000});
  assert.equal(clients[1].state.clips.length,0);
  assert.doesNotMatch(await b.innerText("#cutActivity"), /第 \d+ 局/, "analysis must not show provisional match numbers");
  assert(await a.evaluate(() => !window.dispatchEvent(new Event("beforeunload", {cancelable:true}))), "pending export must warn on navigation");
  await a.waitForFunction(() => /分析中 0:0[1-9]/.test(document.querySelector("#autoCut").textContent));
  await b.waitForFunction(() => document.querySelector("#cutActivity").innerText.includes("队友"));
  const discoveries = clients[1].state.cutTasks.filter(task => task.discoveredAt).map(task => task.discoveredAt);
  assert.equal(discoveries.length, 2, "each discovery should reach the room before analysis can finish");
  pending.resolve();
  await runs;
  await b.waitForFunction(() => /Jack.*待重试/.test(document.querySelector("#cutActivity").innerText),null,{timeout:3000});
  await a.click("#cutTasks button");
  await b.waitForFunction(() => /Jack.*剪辑完成/.test(document.querySelector("#cutActivity").innerText));
  assert.doesNotMatch(await b.innerText("#cutActivity"), /第 \d+ 局/);
  for (const page of [a,b]) await page.click("#cutDialog [data-close]");
  await b.waitForFunction(() => document.querySelector("#player").readyState >= 2);
  const from = await b.locator("#player").evaluate(player => player.currentTime);
  const {activeClip, clips} = clients[1].state;
  const {startMs, requestedStartMs} = clips.find(c => c.id === activeClip).autoCut;
  assert(Math.abs(from - (requestedStartMs - startMs) / 1000) < 1/30);
  await a.click("#playToggle");
  await b.waitForFunction(start => document.querySelector("#player").currentTime > start + .2, from);
  await a.click("#playToggle");
  await a.click("#autoCut");
  await a.click("#cutStop");
  assert(await a.evaluate(() => window.dispatchEvent(new Event("beforeunload", {cancelable:true}))));
  assert.equal(await a.innerText("#autoCut"),"自动剪辑");
  await a.waitForTimeout(4000);
  for (const {state,page} of clients) {
    assert.equal(state.clips.length,2);
    assert.equal(state.groups.length,0);
    assert.equal(state.groupByDiscovery, false);
    assert.deepEqual(state.cutTasks.map(task => task.discoveredAt), discoveries);
    assert(state.clips.every(c => !c.groupId && c.autoCut && c.name.includes("__F01__") && c.uploadedAt >= Math.min(...discoveries)));
    assert.equal(await page.locator(".arr-group-head").count(), 0);
    assert(!JSON.stringify(state).includes("matchHint"));
    assert(state.clips.every(c => state.members.every(member => c.progress[member.id] === 1)));
    console.log("flat queue", state.clips.map(c => [c.displayName,c.size]));
  }
  await a.click("#cutDialog [data-close]");
  await a.click("#groupByDiscovery");
  await b.locator("#groupByDiscovery[aria-checked=true]").waitFor();
  await b.locator("#clipPicker").setInputFiles({
    name:"manual.mp4", mimeType:"video/mp4", buffer:source,
  });
  await a.locator(".group-name", {hasText:"手动添加"}).waitFor();
  await a.click("#inviteButton");
  await join("后来的人", await a.inputValue("#invite"), await a.inputValue("#sharePass"));
  await a.click("#inviteDialog [data-close]");
  const order = clients[0].state.clips.map(c => c.id);
  assert.equal(order.length,3);
  for (const {state,page} of clients) {
    assert.equal(state.groupByDiscovery,true);
    assert.deepEqual(state.discoveryGroups, [
      {discoveredAt: Math.min(...discoveries), clipIds:order.slice(0,2)},
      {discoveredAt:0, clipIds:[order[2]]},
    ]);
    assert.deepEqual(await page.locator(".group-name").allTextContents(), ["第 1 局","手动添加"]);
    assert.equal(await page.locator(".arr-group .arr-group").count(),0);
    assert.equal(await page.locator(".arr-group").first().locator(".clip-row").count(),2);
  }
  await a.click("#groupByDiscovery");
  await b.locator("#groupByDiscovery[aria-checked=false]").waitFor();
  assert.equal(await b.locator(".arr-group-head").count(),0);
  assert.deepEqual(await b.locator(".clip-row").evaluateAll(rows => rows.map(row => row.dataset.clipId)),order);
  console.log("PASS watcher starts before blocked analysis; retry, manual upload, late join and toggling preserve one shared queue");
} catch (e) {
  for (const {page} of clients) console.log(await page.locator("#cutDialog").textContent());
  throw e;
} finally { await browser.close(); }
