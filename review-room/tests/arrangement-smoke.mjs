// Three independent Chrome sessions. Only fixture names change to exercise
// filename hints; matching times here are not evidence of a shared game.
import assert from "node:assert/strict";
import {readFile, mkdir} from "node:fs/promises";
import {setTimeout as delay} from "node:timers/promises";
import {chromium} from "playwright-core";
import {observeMedia} from "./observe-media.mjs";

const base = new URL(process.argv[2]);
assert.equal(base.hostname, "127.0.0.1");
const output = process.env.REVIEW_SMOKE_SCREENSHOTS;
if (output) await mkdir(output, {recursive: true});
const direct = process.env.REVIEW_ARRANGE_DIRECT === "1";
const browser = await chromium.launch({channel: "chrome"});
const clients = [], errors = [], transfers = [];
let holdRename = false, sendDelayedRename;
const row = (page, id) => page.locator('.arr-row[data-clip-id="' + id + '"]');
const group = (page, id) => page.locator('.arr-group[data-group-id="' + id + '"]');
const button = (item, key) => item.locator('[data-action="' + key + '"]');
const current = () => clients[0].state;
const record = async (page, name) => {
  if (!output) return;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await page.screenshot({path: output + "/" + name + ".jpg", quality: 90, animations: "disabled"});
};
async function until(label, condition, timeout = 30000) {
  const end = Date.now() + timeout;
  while (!await condition()) {
    if (errors.length) throw errors[0];
    if (Date.now() > end) throw new Error("Timed out: " + label);
    await delay(50);
  }
}
async function synchronized(label, predicate) {
  await until(label, () => clients.every(({state}) => state && predicate(state)));
}
async function join(name, url = base.href, pass = "") {
  const page = await browser.newPage({viewport: {width: 1440, height: 900}, timezoneId: "Asia/Shanghai"});
  const client = {page};
  clients.push(client);
  page.setDefaultTimeout(20000);
  page.on("pageerror", error => errors.push(error));
  page.on("request", req => {
    if (/\/chunks\/\d+$/.test(req.url())) transfers.push(req.method());
  });
  function observe(payload) {
    const frame = JSON.parse(payload.toString());
    if (frame.type === "error") errors.push(new Error(frame.error));
    client.state = observeMedia(client.state, frame);
  }
  if (clients.length === 3) {
    // Delay exactly one outgoing edit while a teammate's real edit commits.
    // Forward authentication, incoming snapshots and media signaling intact.
    await page.routeWebSocket("**/socket", route => {
      const server = route.connectToServer();
      route.onMessage(message => {
        const cmd = JSON.parse(message.toString());
        if (holdRename && cmd.type === "edit_arrangement" && cmd.op === "rename") {
          holdRename = false;
          sendDelayedRename = () => server.send(message);
        } else server.send(message);
      });
      server.onMessage(message => { observe(message); route.send(message); });
    });
  } else page.on("websocket", ws => ws.on("framereceived", ({payload}) => observe(payload)));
  await page.goto(url);
  await page.locator("#directEnabled").setChecked(direct);
  await page.fill("#name", name);
  if (pass) await page.fill("#pass", pass);
  await page.click("#submit");
  await page.locator("#room").waitFor();
  return page;
}

const file = path => readFile(new URL("../../" + path, import.meta.url));
const named = (buffer, name) => ({buffer, name: name + ".mp4", mimeType: "video/mp4"});
async function add(page, files) {
  const picker = page.waitForEvent("filechooser");
  await page.click("#arrangeAdd");
  await (await picker).setFiles(files);
}
async function edit(page, value) {
  if (value != null) await page.fill("#arrangeName", value);
  await page.click("#arrangeConfirm");
}
function ready(count) {
  return state => state.clips.length === count && state.clips.every(c => state.members.every(m => c.progress[m.id] === 1));
}
async function playing(page) {
  return page.locator("#player").evaluate(v => !v.paused && v.readyState >= 2 && v.currentTime > 0);
}
async function painted(page) {
  return page.locator("#brushCanvas").evaluate(canvas => {
    const {width, height} = canvas;
    if (!width || !height) return false;
    return canvas.getContext("2d").getImageData(0, 0, width, height).data.some((v, i) => i % 4 === 3 && v);
  });
}

try {
  const host = await join("阿澈");
  await host.click("#inviteButton");
  const invite = await host.inputValue("#invite"), pass = await host.inputValue("#sharePass");
  await host.click("#inviteDialog [data-close]");
  const guest = await join("小北", invite, pass), third = await join("山岚", invite, pass);
  await synchronized("three people", s => s.members.length === 3 && s.members.every(m => m.online));
  await host.click("#arrangeButton");
  await host.locator(".arr-welcome").waitFor();
  await record(host, "empty");
  assert.equal(await guest.locator("#arrangeDialog").isVisible(), false);
  await guest.click("#arrangeButton");
  await third.click("#arrangeButton");
  await host.click("#arrangeCreate");
  await edit(host, "备选");
  await synchronized("empty group", s => s.groups?.length === 1);
  const draftGroup = current().groups[0].id;
  await button(group(third, draftGroup), "rename").click();
  holdRename = true;
  await edit(third, "保留输入");
  await until("in-flight submission", () => !!sendDelayedRename);
  await button(group(host, draftGroup), "rename").click();
  await edit(host, "先写入的名称");
  await synchronized("concurrent edit", s => s.groups[0].name === "先写入的名称");
  sendDelayedRename();
  await until("server conflict retains the submitted draft", async () =>
    await third.locator("#arrangeEdit").isVisible() && !!await third.locator("#arrangeEditNotice").textContent());
  assert.equal(await third.inputValue("#arrangeName"), "保留输入");
  assert.equal(current().groups[0].name, "先写入的名称");
  await third.click("#arrangeCancel");
  await button(group(host, draftGroup), "dissolve").click();
  await edit(host);
  await synchronized("clear empty group", s => !s.groups.length);
  console.log("PASS server rejected a delayed competing edit without losing the draft");
  const demo = await file("site/demo-apex-clip.mp4");
  const fixtures = await Promise.all(["A","B","C"].map(n => file("tests/fixtures/recordings-v1/" + n + ".mp4")));
  const start = Date.now();
  await Promise.all(clients.map(async ({page}, i) => {
    const timestamp = minute => "2026-11-13 20-" + minute + "-1" + i;
    await add(page, [
      named(demo, timestamp(18)), named(fixtures[i], timestamp(32)),
      named(demo, timestamp(47)), named(fixtures[i], "回顾 " + (i + 1)),
    ]);
  }));
  await synchronized("12 clips, 3 uploaders", s => s.clips.length === 12 && new Set(s.clips.map(c=>c.uploader)).size === 3);
  assert.equal(current().groups.length, 0);
  await host.click("#arrangeSuggestions summary");
  await until("three suggestions", async () => await host.locator(".arr-candidate").count() === 3);
  await record(host, "suggestions");
  await host.locator("[data-action=accept]").first().click();
  await synchronized("confirmed group", s => s.groups.length === 1 && s.clips.filter(c=>c.groupId).length === 3);
  const first = current().groups[0].id;
  await host.locator("[data-action=reject]").first().click();
  await synchronized("kept separate", s => s.rejectedPairs.length === 3);
  await host.locator("[data-action=accept]").click();
  await synchronized("last suggestion", s => s.groups.length === 2);
  const second = current().groups[1].id;
  await until("suggestions dismissed", async () => !(await guest.locator("#arrangeSuggestions").isVisible()));
  await synchronized("all 12 media ready", ready(12));
  console.log("PASS 12 uploads across 3 users, 2 accepted groups, 1 rejected, all media ready after", Date.now() - start, "ms");
  const puts = transfers.filter(method => method === "PUT").length;
  const gets = transfers.filter(method => method === "GET").length;
  console.log("Initial transfers:", puts, "relay PUTs,", gets, "relay GETs");
  if (direct) assert.deepEqual([puts, gets], [0, 0], "direct transfer used a relay");
  else assert(puts > 0 && gets > 0, "expected the relay to be exercised");
  const active = current().activeClip;
  // A different edit to the same field must not be overwritten.
  await button(group(host, first), "rename").click();
  await host.fill("#arrangeName", "我的草稿");
  await button(group(guest, first), "rename").click();
  await edit(guest, "第三局 · 转点");
  await synchronized("remote rename", s => s.groups[0].name === "第三局 · 转点");
  await host.click("#arrangeConfirm");
  await host.locator("#arrangeEditNotice:not(:empty)").waitFor();
  assert.equal(await host.inputValue("#arrangeName"), "我的草稿");
  await host.click("#arrangeCancel");
  await button(group(guest, second), "rename").click();
  await guest.fill("#arrangeName", "第七局 · 决赛圈");
  await add(third, [named(fixtures[0], "尾声")]);
  await synchronized("upload while editing", ready(13));
  await edit(guest);
  await synchronized("unrelated upload permits rename", s => s.groups[1].name === "第七局 · 决赛圈");
  console.log("PASS conflicting name preserves draft and unrelated upload permits rename");
  const ids = current().clips.filter(c=>!c.groupId).slice(0,3).map(c=>c.id);
  for (const id of ids) await row(host, id).locator("input").check();
  await host.click("#arrangeCreate");
  await edit(host, "第五局 · 配合");
  await synchronized("create with selection", s => s.groups.length === 3 && s.clips.filter(c=>c.groupId).length === 9);
  const last = current().groups[2].id;
  await button(group(host, last), "group-up").click();
  await synchronized("group order", s => s.groups[1].id === last);
  await button(row(guest, active), "rename-clip").click();
  await edit(guest, "队伍视角 · 开场");
  await synchronized("display name", s=>s.clips.find(c=>c.id===active).displayName === "队伍视角 · 开场");
  await until("thumbnails", async () => await host.locator(".arr-row canvas:visible").count() === 13);
  await host.locator("#arrangeNav [data-action=goto]").first().click();
  await record(host, "board");
  await host.click("#arrangeCompact");
  await record(host, "compact");
  await host.click("#arrangeCompact");
  for (const width of [1366, 760, 390]) {
    await third.setViewportSize({width, height: 768});
    await record(third, "board-" + width);
    assert(await third.locator("#arrangeReturn").evaluate(node => {
      const bounds = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2));
    }), "blocked footer at " + width);
    assert(await third.locator("#arrangeDialog").evaluate(node => [node,...node.querySelectorAll("#arrangeScroll,.arr-head,.arr-foot")].every(el => el.scrollWidth <= el.clientWidth + 1)), "horizontal overflow at " + width);
  }
  await third.setViewportSize({width: 1280, height: 800});
  assert.equal(current().activeClip, active);
  await host.click("#arrangeClose");
  await host.click("#stepForward");
  await synchronized("paused at second frame", s => s.playback.action === "step" && s.playback.mediaTime > 0);
  await host.click("#brushToggle");
  const box = await host.locator("#player").boundingBox();
  await host.mouse.move(box.x + box.width * .4, box.y + box.height * .4);
  await host.mouse.down();
  await host.mouse.move(box.x + box.width * .6, box.y + box.height * .6, {steps: 6});
  await host.mouse.up();
  await until("guest annotation", () => painted(guest));
  const paused = current().playback;
  const transferCount = transfers.length;
  await record(host, "paused-before");
  const nav = id => guest.locator('#arrangeNav [data-action=goto][data-group-id="' + id + '"]');
  await row(guest,ids[2]).dragTo(nav(second));
  await synchronized("drag to another group", s=>s.clips.find(c=>c.id===ids[2]).groupId===second);
  await row(guest,ids[2]).dragTo(nav(last));
  await synchronized("drag back", s=>s.clips.find(c=>c.id===ids[2]).groupId===last);
  await row(guest,ids[1]).locator("input").press("Alt+ArrowUp");
  await synchronized("keyboard reorder", s=>s.clips.filter(c=>c.groupId===last)[0].id === ids[1]);
  for (const id of ids.slice(0,2)) await row(third,id).locator("input").check();
  await third.selectOption("#arrangeTarget", first);
  await third.click("#arrangeMove");
  await synchronized("move two", s=>s.clips.filter(c=>c.groupId===first).length===5);
  const pinned = ids[2];
  await button(row(guest,pinned), "next").click();
  await synchronized("pin next", s=>s.nextClip===pinned && s.preloadOrder[1]===pinned);
  await button(group(guest, last), "merge").click();
  await guest.selectOption("#arrangeMergeTarget", second);
  await edit(guest);
  await synchronized("merge",s=>s.groups.length===2 && s.clips.find(c=>c.id===pinned).groupId===second);
  await button(group(guest, second), "dissolve").click();
  await edit(guest);
  await synchronized("dissolve",s=>s.groups.length===1 && s.clips.filter(c=>c.groupingLocked).length===4);
  assert.equal(await guest.locator("#arrangeSuggestions").isVisible(), false);
  for (const {state,page} of clients) {
    assert.equal(state.activeClip, active);
    assert.deepEqual(state.playback, paused);
    assert(await painted(page));
  }
  await record(host, "paused-after");
  assert.equal(transfers.length, transferCount, "editing retransmitted cached media");
  console.log("PASS drag, keyboard reorder, bulk move, merge and dissolve preserved annotated frame, zero new chunk requests");
  await host.click("#nextClip");
  await synchronized("consume next",s=>s.activeClip===pinned && !s.nextClip);
  await third.click("#arrangeStart");
  await synchronized("play from first",s=>s.activeClip===s.clips[0].id && s.playback.state==="playing");
  await until("actual playback", async ()=>(await Promise.all(clients.map(c=>playing(c.page)))).every(Boolean));
  await button(group(guest,first),"rename").click();
  await edit(guest,"第三局 · 最后一波");
  await synchronized("edit during playback",s=>s.playback.state==="playing" && s.groups[0].name==="第三局 · 最后一波");
  await host.click("#playToggle");
  await synchronized("explicit pause",s=>s.playback.state==="paused");
  console.log("PASS explicit next clip consumed, shared playback continued during another member's edits");
  // Rejoin the same seat, including all confirmed groups and dismissals.
  clients[1].state = null;
  await guest.reload();
  await synchronized("reload",s=>s.groups.length===1 && s.rejectedPairs.length===3 && s.members.every(m=>m.online));
  await guest.click("#arrangeButton");
  await guest.locator(".arr-row").first().waitFor();
  assert.equal(await guest.locator(".arr-row").count(),13);
  assert.equal(await guest.locator("#arrangeSuggestions").isVisible(),false);
  assert.deepEqual(errors,[]);
  console.log("PASS rejoined with 13 clips, decisions and groups intact; no uncaught page errors");
} catch (err) {
  for (const [i,{page}] of clients.entries()) await record(page,"failure-"+i).catch(()=>{});
  console.error("Latest room:", current()?.clips?.length, "clips;", current()?.groups?.length, "groups;", errors);
  throw err;
} finally {
  await Promise.allSettled(clients.map(async ({page}) => {
    await page.keyboard.press("Escape");
    await page.locator("#leave").click({timeout:2500});
    await page.locator("#entry").waitFor({timeout:3000});
  }));
  await browser.close();
}
