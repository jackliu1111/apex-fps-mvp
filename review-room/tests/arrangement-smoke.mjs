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
const resumeUploads = Promise.withResolvers(), resumeBackground = Promise.withResolvers();
const pendingChunks = new Set(), uploadPaths = new Set();
let holdRename = false, sendDelayedRename, createLegacyGroup;
const row = (page, id) => page.locator('.clip-row[data-clip-id="' + id + '"]');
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
  // Exercise the HTML file input through both visible openers. Playwright's
  // filechooser event does not intercept the native File System Access picker.
  await page.addInitScript(() => { delete window.showOpenFilePicker; });
  const client = {page};
  clients.push(client);
  page.setDefaultTimeout(20000);
  page.on("pageerror", error => errors.push(error));
  page.on("request", req => {
    if (!/\/chunks\/\d+$/.test(req.url())) return;
    transfers.push(req.method());
    if (req.method() === "PUT") uploadPaths.add(new URL(req.url()).pathname);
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
      createLegacyGroup = (name, clipIds = []) => server.send(JSON.stringify({
        type: "edit_arrangement", op: "create", name, clipIds, arrangementVersion: current().arrangementVersion,
      }));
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
async function manage(page, id, action) {
  const section = group(page, id);
  await button(section.locator(".arr-group-head"), "more").click();
  await button(section, action).click();
}
async function manageClip(page, id, action) {
  const clip = row(page, id);
  await button(clip, "more").click();
  await button(clip, action).click();
}
async function add(page, files, opener = "#addClips") {
  const picker = page.waitForEvent("filechooser");
  await page.click(opener);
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
  await record(host, "empty-room");
  assert(await host.locator("#queue").isVisible(), "The grouped queue should open next to the player on entry");
  assert.equal(await host.locator("#arrangeDialog, #arrangeButton").count(), 0, "No separate arrangement mode");
  await host.locator(".arr-welcome").waitFor();
  const emptyStage = await host.locator("#videoStage").boundingBox();
  const side = await host.locator("#queue").boundingBox();
  assert(side.x >= emptyStage.x + emptyStage.width, "queue should be on the right");
  assert.equal(await host.locator("#arrangeCreate").count(), 0);
  assert(await host.locator("#groupByDiscovery").isEnabled());
  for (const page of [guest, third]) assert(await page.locator("#groupByDiscovery").isDisabled());
  assert(clients.every(({state}) => !state.groupByDiscovery));
  createLegacyGroup("备选");
  await synchronized("empty group", s => s.groups?.length === 1);
  const draftGroup = current().groups[0].id;
  await manage(third, draftGroup, "rename");
  assert.deepEqual(await third.locator("#videoStage").boundingBox(), emptyStage);
  assert(await third.locator("#queue #arrangeEdit").isVisible());
  assert.equal(await third.locator("dialog[open]").count(), 0);
  holdRename = true;
  await edit(third, "保留输入");
  await until("in-flight submission", () => !!sendDelayedRename);
  await manage(host, draftGroup, "rename");
  await edit(host, "先写入的名称");
  await synchronized("concurrent edit", s => s.groups[0].name === "先写入的名称");
  sendDelayedRename();
  await until("server conflict retains the submitted draft", async () =>
    await third.locator("#arrangeEdit").isVisible() && !!await third.locator("#arrangeEditNotice").textContent());
  assert.equal(await third.inputValue("#arrangeName"), "保留输入");
  assert.equal(current().groups[0].name, "先写入的名称");
  await third.click("#arrangeCancel");
  await manage(host, draftGroup, "dissolve");
  await edit(host);
  await synchronized("clear empty group", s => !s.groups.length);
  console.log("PASS server rejected a delayed competing edit without losing the draft");
  const fixtures = await Promise.all(["A","B","C"].map(n => file("tests/fixtures/recordings-v1/" + n + ".mp4")));
  const start = Date.now();
  const registered = Promise.withResolvers(), resumeRegistration = Promise.withResolvers();
  await host.route("**/clips", async route => {
    registered.resolve();
    await resumeRegistration.promise;
    await route.continue().catch(() => {});
  }, {times: 1});
  if (!direct) for (const {page} of clients) {
    await page.route("**/chunks/*", async route => {
      if (route.request().method() === "PUT") {
        await resumeUploads.promise;
        const path = new URL(route.request().url()).pathname;
        if (!path.includes("/" + current().activeClip + "/chunks/")) {
          pendingChunks.add(path);
          await resumeBackground.promise;
        }
      }
      await route.continue().catch(() => {});
    });
  }
  const files = i => {
    const timestamp = minute => "2026-11-13 20-" + minute + "-1" + i;
    return [
      named(fixtures[1], timestamp(18)), named(fixtures[i], timestamp(32)),
      named(fixtures[1], timestamp(47)), named(fixtures[i], "回顾 " + (i + 1)),
    ];
  };
  const initialBounds = await host.locator("#videoStage").boundingBox();
  await add(host, files(0).slice(0, 2), "#chooseVideo");
  try {
    await Promise.race([registered.promise, delay(10000, false, {ref: false}).then(() => {throw Error("registration not started")})]);
    assert(await host.locator("#addStatus").isVisible());
    await add(host, files(0).slice(2), "#addClips");
    assert.equal(await host.innerText("#addStatus"), "1/4");
    assert.equal(await host.innerText("#emptyTitle"), "正在准备录像 1/4");
    assert.equal(await host.innerText("#activeTitle"), "同步播放器");
    assert.equal(await host.innerText("#syncSummary"), "");
    assert.deepEqual(await host.locator("#videoStage").boundingBox(), initialBounds, "registration resized the player");
    await record(host, "adding");
    await host.setViewportSize({width:320, height:768});
    assert.match(await host.innerText("#addClips"), /上传.*1\/4/s, "keep upload label during narrow-screen preflight");
    assert(await host.locator(".topbar").evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await record(host, "adding-320");
    await host.setViewportSize({width:1440, height:900});
  } finally {
    resumeRegistration.resolve();
  }
  await Promise.all([add(guest, files(1)), add(third, files(2))]);
  await synchronized("12 clips, 3 uploaders", s => s.clips.length === 12 && new Set(s.clips.map(c=>c.uploader)).size === 3);
  assert.equal(current().groups.length, 0);
  assert.equal(current().clips.filter(c=>c.uploader===current().host).length, 4);
  console.log("PASS consecutive selections via stage and header used the same queue without resizing the player");
  if (!direct) {
    await host.locator(".clip-row .transfer-bar:visible").first().waitFor();
    await record(host, "arranging-while-uploading");
    await third.click('[data-filter=pending]');
    assert.equal(await third.locator(".clip-row:visible").count(), 12);
    await record(third, "queue-pending");
  }
  for (const {page, state} of clients) {
    assert.equal(state.groups.length, 0);
    assert(state.clips.every(c => !c.groupId && !c.uploadWindow && c.uploadedAt > 0));
    assert.equal(await page.locator("#arrangeSuggestions, .arr-group-head").count(), 0);
    assert.deepEqual(await page.locator(".clip-row").evaluateAll(rows => rows.map(row => row.dataset.clipId)),
      state.clips.map(c => c.id));
  }
  await record(host, "flat-queue");
  const manualOrder = current().clips.map(c => c.id);
  const picked = manualOrder[4];
  await row(host, picked).locator(".arr-check").press("Alt+ArrowUp");
  await synchronized("flat keyboard reorder", s => s.clips[3].id === picked);
  await manageClip(host, picked, "next");
  await synchronized("set next before grouping", s => s.nextClip === picked);
  const reordered = current().clips.map(c => c.id);
  await row(host, picked).locator(".arr-check").check();
  const beforeToggle = current().playback;
  await host.click("#groupByDiscovery");
  await synchronized("one room-wide setting", s => s.groupByDiscovery);
  for (const {page, state} of clients) {
    assert.deepEqual(await page.locator(".group-name").allTextContents(), ["手动添加"]);
    assert.equal(await page.locator(".arr-group .arr-group").count(), 0);
    assert.deepEqual(state.discoveryGroups, [{discoveredAt: 0, clipIds: reordered}]);
    assert.deepEqual(state.playback, beforeToggle);
    assert.equal(state.nextClip, picked);
  }
  assert(await row(host, picked).locator(".arr-check").isChecked());
  const windowToggle = host.locator(".arr-group-head [data-action=collapse]");
  await windowToggle.click();
  assert.equal(await host.locator(".clip-row:visible").count(), 0);
  assert.equal(await guest.locator(".clip-row:visible").count(), 12, "folding is local");
  await windowToggle.click();
  await row(guest, picked).locator(".arr-check").press("Alt+ArrowDown");
  await synchronized("grouped keyboard reorder", s => s.clips[4].id === picked);
  await host.click("#groupByDiscovery");
  await synchronized("turn grouping off", s => !s.groupByDiscovery);
  assert(await row(host, picked).locator(".arr-check").isChecked());
  assert.deepEqual(current().clips.map(c => c.id), manualOrder);
  assert.equal(current().nextClip, picked);
  await host.click("#arrangeClear");
  await manageClip(host, picked, "next");
  await synchronized("clear next", s => !s.nextClip);
  console.log("PASS flat by default, only the host can switch all three views, selection and next kept");
  const [a, b, c, d] = manualOrder;
  const dropWithPreview = async (from, to, effect, position) => {
    const target = row(host, to);
    await row(host, from).hover();
    await host.mouse.down();
    await target.hover({position});
    await target.hover({position});
    assert.equal(await target.getAttribute("data-drop"), effect);
    await record(host, "drop-" + effect);
    await host.mouse.up();
  };
  await dropWithPreview(b, a, "create");
  await synchronized("overlap creates a group", s => s.groups.length === 1 &&
    s.clips[0].groupId === s.groups[0].id && s.clips[1].groupId === s.groups[0].id);
  const overlap = current().groups[0].id;
  await row(host, d).dragTo(row(host, c));
  await synchronized("another overlap", s => s.groups.length === 2);
  const pair = current().groups[1].id;
  await dropWithPreview(c, a, "join");
  await synchronized("join target after hovered clip", s => s.groups.length === 2 &&
    s.clips[1].id === c && s.clips[1].groupId === overlap && s.clips[3].id === d && s.clips[3].groupId === pair);
  await dropWithPreview(b, c, "before", {x:40,y:2});
  await synchronized("edge inserts without creating a group", s => s.groups.length === 2 && s.clips[1].id === b);
  await group(host, pair).locator(".group-name").dblclick();
  await edit(host, "待合并");
  await synchronized("rename on double click", s => s.groups[1].name === "待合并");
  createLegacyGroup("其他", manualOrder.slice(4));
  await synchronized("all clips in groups", s => s.groups.length === 3 && s.clips.every(c => c.groupId));
  const rest = current().groups[2].id;
  const folded = button(group(host, rest), "collapse");
  await folded.click();
  assert.equal(await folded.getAttribute("aria-expanded"), "false");
  await row(host, c).dragTo(group(host, "").locator(".arr-empty"));
  await synchronized("drop into empty ungrouped section", s => s.clips.at(-1).id === c && !s.clips.at(-1).groupId);
  const revision = current().arrangementVersion;
  await row(host, d).hover();
  await host.mouse.down();
  await folded.hover();
  await folded.hover();
  await until("expand on hover", async () => await folded.getAttribute("aria-expanded") === "true", 4000);
  await host.keyboard.press("Escape");
  await host.mouse.up();
  await host.locator("[data-drop]").waitFor({state:"detached"});
  assert(clients.every(client => client.state.arrangementVersion === revision));
  for (const id of [overlap, pair, rest]) {
    await manage(host, id, "dissolve");
    await edit(host);
    await synchronized("dissolve overlap group", s => !s.groups.some(g => g.id === id));
  }
  console.log("PASS overlapping loose clips creates groups, overlap joins only the target group, edges insert and headers ungroup");
  const createGroup = async (name, minute) => {
    const chosen = current().clips.filter(c => c.name.includes("20-" + minute + "-"));
    assert.equal(chosen.length, 3);
    createLegacyGroup(name, chosen.map(c => c.id));
    await synchronized(name, s => s.groups.some(g => g.name === name &&
      chosen.every(item => s.clips.find(c => c.id === item.id).groupId === g.id)));
    return current().groups.find(g => g.name === name).id;
  };
  const first = await createGroup("开场", 18);
  const second = await createGroup("收尾", 47);
  resumeUploads.resolve();
  if (!direct) {
    // Hold the second clip's real requests at the browser, leaving the
    // current clip fully playable and eleven other clips outstanding.
    await synchronized("current ready and next upload has started", s => {
      const active = s.clips.find(c => c.id === s.activeClip);
      const background = s.clips.find(c => c.id === s.uploadFocus);
      return background && active !== background && s.downloadFocus === background.id &&
        s.members.every(m => active.progress[m.id] === 1) &&
        background.ready.every((_, i) => [...pendingChunks].some(path => path.endsWith("/" + background.id + "/chunks/" + i)));
    });
    const {activeClip, uploadFocus, downloadFocus, playback} = current();
    const before = transfers.length;
    const slider = await host.locator("#playbackSeek").boundingBox();
    const positions = [0.7, 0.1, 0.8, 0.3, 0.9, 0.6, 0.2, 0.5, 0.75, 0.15, 0.45, 0];
    for (const fraction of positions) {
      await host.mouse.click(slider.x + Math.max(1, slider.width * fraction), slider.y + slider.height / 2);
    }
    await synchronized("rapid seeks", s => s.playback.version === playback.version + positions.length);
    for (const {state} of clients) {
      assert.equal(state.playback.mediaTime, 0);
      assert.equal(state.activeClip, activeClip);
      assert.equal(state.uploadFocus, uploadFocus);
      assert.equal(state.downloadFocus, downloadFocus);
    }
    assert.equal(transfers.length, before, "timeline seeks triggered chunk requests");
    console.log("PASS 12 shared seeks with 11 clips pending, same transfer focus and zero new chunk requests");
    resumeBackground.resolve();
  }
  await synchronized("all 12 media ready", ready(12));
  if (!direct) {
    await third.locator("#filterEmpty").waitFor();
    assert.equal(await third.locator(".clip-row:visible").count(), 0);
    await third.click('[data-filter=all]');
    await third.click("#queueClose");
    await third.click("#queueToggle");
    console.log("PASS local pending filter cleared as media arrived, grouping while transfers were queued");
  }
  console.log("PASS 12 uploads across 3 users, 2 legacy manual groups, all media ready after", Date.now() - start, "ms");
  const puts = transfers.filter(method => method === "PUT").length;
  const gets = transfers.filter(method => method === "GET").length;
  console.log("Initial transfers:", puts, "relay PUTs for", uploadPaths.size, "distinct chunks,", gets, "relay GETs");
  if (direct) assert.deepEqual([puts, gets], [0, 0], "direct transfer used a relay");
  else assert(puts > 0 && gets > 0, "expected the relay to be exercised");
  const active = current().activeClip;
  // A different edit to the same field must not be overwritten.
  await manage(host, first, "rename");
  await host.fill("#arrangeName", "我的草稿");
  await manage(guest, first, "rename");
  await edit(guest, "第三局 · 转点");
  await synchronized("remote rename", s => s.groups[0].name === "第三局 · 转点");
  await host.click("#arrangeConfirm");
  await host.locator("#arrangeEditNotice:not(:empty)").waitFor();
  assert.equal(await host.inputValue("#arrangeName"), "我的草稿");
  await host.click("#arrangeCancel");
  await manage(guest, second, "rename");
  await guest.fill("#arrangeName", "第七局 · 决赛圈");
  await add(third, [named(fixtures[0], "尾声")]);
  await synchronized("upload while editing", ready(13));
  await edit(guest);
  await synchronized("unrelated upload permits rename", s => s.groups[1].name === "第七局 · 决赛圈");
  console.log("PASS conflicting name preserves draft and unrelated upload permits rename");
  const ids = current().clips.filter(c=>!c.groupId).slice(0,3).map(c=>c.id);
  for (const id of ids) await row(host, id).locator(".arr-check").check();
  assert(await host.locator("#arrangeStart").isHidden(), "batch selection should hide playback");
  createLegacyGroup("第五局 · 配合", ids);
  await host.click("#arrangeClear");
  await synchronized("create with selection", s => s.groups.length === 3 && s.clips.filter(c=>c.groupId).length === 9);
  const last = current().groups[2].id;
  await group(host, first).evaluate(el => el.scrollIntoView({block: "start"}));
  await group(host, first).locator(".grip").dragTo(button(group(host, second), "collapse"));
  await synchronized("drag whole group", s => s.groups[1].id === first);
  await button(group(host, first), "collapse").press("Alt+ArrowUp");
  await synchronized("restore whole group", s => s.groups[0].id === first);
  await manage(host, last, "group-up");
  await synchronized("group order", s => s.groups[1].id === last);
  await manageClip(guest, active, "rename-clip");
  await edit(guest, "队伍视角 · 开场");
  await synchronized("display name", s=>s.clips.find(c=>c.id===active).displayName === "队伍视角 · 开场");
  await until("thumbnails", async () => await host.locator(".clip-row canvas:visible").count() === 13);
  const fold = button(group(host, first), "collapse");
  await fold.click();
  assert(await row(host, active).isHidden());
  assert(await row(guest, active).isVisible(), "folding should stay local");
  assert(await host.locator("#player").isVisible());
  await fold.click();
  await host.locator("#queueBody").evaluate(el => { el.scrollTop = 0; });
  await record(host, "grouped");
  await host.click("#arrangeCompact");
  await record(host, "compact");
  await host.click("#arrangeCompact");
  for (const width of [1366, 805, 760, 390]) {
    await third.setViewportSize({width, height: 768});
    await record(third, "grouped-" + width);
    assert(await third.locator("#groupByDiscovery").evaluate(node => {
      const bounds = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2));
    }), "blocked grouping switch at " + width);
    assert(await third.locator("#queue").evaluate(node => [node,...node.querySelectorAll("#queueBody,.panel-head,.queue-foot")].every(el => el.scrollWidth <= el.clientWidth + 1)), "horizontal overflow at " + width);
    const player = await third.locator("#videoStage").boundingBox();
    const panel = await third.locator("#queue").boundingBox();
    assert(width > 800 ? panel.x >= player.x + player.width : panel.y >= player.y + player.height, "queue must not cover playback");
  }
  const more = button(group(third, first).locator(".arr-group-head"), "more");
  await more.press("Enter");
  const menu = third.locator(".queue-menu:popover-open");
  await menu.waitFor();
  const menuBox = await menu.boundingBox();
  assert(menuBox.x >= 0 && menuBox.x + menuBox.width <= 390 && menuBox.y >= 0 && menuBox.y + menuBox.height <= 768);
  await third.keyboard.press("End");
  assert.equal(await third.evaluate(() => document.activeElement.dataset.action), "dissolve");
  await record(third, "menu-390");
  await third.keyboard.press("Escape");
  await menu.waitFor({state:"hidden"});
  assert(await third.locator("#queue").isVisible());
  await more.click();
  await third.locator("#queueTitle").click();
  await menu.waitFor({state:"hidden"});
  await third.setViewportSize({width: 1280, height: 800});
  assert.equal(current().activeClip, active);
  await host.click("#queueClose");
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
  assert.equal(await host.innerText("#activeGroup"), "第三局 · 转点");
  assert.equal(await host.innerText("#activeOwner"), current().members.find(m=>m.id===current().clips.find(c=>c.id===active).uploader).name);
  await host.click("#queueToggle");
  await host.click('[data-filter=mine]');
  assert.equal(await host.locator(".clip-row:visible").count(),4);
  assert.equal(await host.locator(".arr-group:visible").count(),
    new Set(current().clips.filter(c => c.uploader === current().host).map(c => c.groupId)).size);
  assert.equal(await host.locator('.clip-row:visible[draggable=true]').count(),0);
  await record(host, "my-uploads");
  await host.click('[data-filter=all]');
  assert.equal(await host.locator(".clip-row:visible").count(),13);
  await record(host, "playlist");
  await host.click("#analysisToggle");
  await host.locator("#filmstrip canvas").nth(13).waitFor();
  await record(host, "analysis");
  // Keep the complete toolbar in the player even if a short phone needs
  // to scroll down to see the end of the queue.
  for (const [width, height] of [[1440,900], [1024,768], [805,768], [760,768], [390,768], [320,600]]) {
    await host.setViewportSize({width, height});
    const blocked = await host.evaluate(() => {
      const stage = document.getElementById("videoStage").getBoundingClientRect();
      const controls = document.querySelectorAll("#playbackControls :is(button,select,input)");
      const issues = [];
      for (const control of controls) {
        const bounds = control.getBoundingClientRect();
        if (!bounds.width) continue;
        const x = bounds.x + bounds.width / 2, y = bounds.y + bounds.height / 2;
        if (!control.contains(document.elementFromPoint(x, y))) issues.push(control.id || control.value);
        if (control.id === "playToggle" && Math.abs(x - stage.x - stage.width / 2) > 2) issues.push("off-center play");
      }
      return issues;
    });
    assert.deepEqual(blocked, [], "player controls at " + width + " x " + height);
    assert(await host.locator("#frameNumber").isVisible());
    assert(await host.locator("#playbackRate").isHidden(), "the shortcut buttons replace the rate selector");
  }
  await host.click("#analysisToggle");
  assert(await host.locator("#playbackRate").isVisible());
  await host.click("#queueClose");
  for (const width of [1366,1024,905,805,760,540,390,320]) {
    await host.setViewportSize({width,height:768});
    assert(await host.evaluate(() => [document.documentElement,document.querySelector(".topbar"),
      document.querySelector(".player-head"),document.querySelector(".playback-toolbar")].every(el => el.scrollWidth <= el.clientWidth+1)),
      "overflow in player or upload bar at " + width);
    if (width <= 390) assert(await host.evaluate(() =>
      ["activeGroup","activeOwner","activeTitle"].every(id => {
        const node = document.getElementById(id);
        return node.scrollWidth <= node.clientWidth + 1;
      })), "short group, clip and owner names should be readable at " + width);
    if ([1366,805,390,320].includes(width)) await record(host, "player-" + width);
    if ([805,390,320].includes(width)) {
      await host.click("#queueToggle");
      await host.click("#analysisToggle");
      assert(await host.evaluate(() => ["#queue","#clipFilters",".player-head",".playback-toolbar",".playback-controls"]
        .map(selector => document.querySelector(selector)).every(el => el.scrollWidth <= el.clientWidth + 1)),
        "open playlist or analysis overflow at " + width);
      if (width === 390) await record(host, "playlist-390");
      await host.click("#analysisToggle");
      await host.click("#queueClose");
    }
    if (width === 390) {
      for (const mode of ["theater", "fullscreen"]) {
        await host.click("#" + mode);
        await host.locator("#" + mode + '[aria-pressed=true]').waitFor();
        assert.equal(await host.locator(".player-head").isVisible(), false, "heading in " + mode);
        await host.click("#" + mode);
        await host.locator(".player-head").waitFor();
      }
    }
  }
  await host.setViewportSize({width:1440,height:900});
  assert(await painted(host), "leaving queue lost the annotation");
  console.log("PASS header, group and sharing member labels, playlist filters, controls and annotations across eight widths");
  const nav = id => button(group(guest, id), "collapse");
  await row(guest,ids[2]).dragTo(nav(second));
  await synchronized("drag to another group", s=>s.clips.find(c=>c.id===ids[2]).groupId===second);
  // Make both endpoints visible *before* mouse-down. Otherwise Playwright
  // scrolls to the target before Chrome has started the native drag.
  await row(guest,ids[2]).evaluate(el => el.scrollIntoView({block: "end"}));
  await row(guest,ids[2]).dragTo(nav(last));
  await synchronized("drag back", s=>s.clips.find(c=>c.id===ids[2]).groupId===last);
  await row(guest,ids[1]).locator(".arr-check").press("Alt+ArrowUp");
  await synchronized("keyboard reorder", s=>s.clips.filter(c=>c.groupId===last)[0].id === ids[1]);
  for (const id of ids.slice(0,2)) await row(third,id).locator(".arr-check").check();
  await third.selectOption("#arrangeTarget", first);
  await third.click("#arrangeMove");
  await synchronized("move two", s=>s.clips.filter(c=>c.groupId===first).length===5);
  const pinned = ids[2];
  await manageClip(guest, pinned, "next");
  await synchronized("pin next", s=>s.nextClip===pinned && s.preloadOrder[1]===pinned);
  await manage(guest, last, "merge");
  await guest.selectOption("#arrangeMergeTarget", second);
  await edit(guest);
  await synchronized("merge",s=>s.groups.length===2 && s.clips.find(c=>c.id===pinned).groupId===second);
  await manage(guest, second, "dissolve");
  await edit(guest);
  await synchronized("dissolve",s=>s.groups.length===1 && s.clips.filter(c=>!c.groupId).length===8);
  assert.equal(await guest.locator('.arr-group[data-group-id=""] .clip-row').count(), 8);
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
  await host.selectOption("#playbackRate", "0.5");
  await host.locator("#playbackSeek").click();
  await synchronized("second timeline", s => s.playback.playbackRate === 0.5 && s.playback.mediaTime > 0);
  const secondTime = current().playback.mediaTime;
  assert.notEqual(secondTime, paused.mediaTime);
  for (const [id, time, rate] of [[active, paused.mediaTime, paused.playbackRate], [pinned, secondTime, 0.5]]) {
    await row(guest, id).locator(".clip-select").click();
    await synchronized("restore clip position", s => s.activeClip === id && s.playback.mediaTime === time &&
      s.playback.playbackRate === rate && s.playback.state === "paused");
    await Promise.all(clients.map(({page}) => page.waitForFunction(({time, rate}) => {
      const video = document.querySelector("#player");
      return video.readyState >= 2 && video.paused && !video.seeking && video.playbackRate === rate &&
        Math.abs(video.currentTime - time) < 0.001 && Math.abs(document.querySelector("#playbackSeek").valueAsNumber - time) < 0.001;
    }, {time, rate})));
  }
  console.log("PASS all three players and timelines restored each clip's own frame and rate");
  await third.click("#arrangeStart");
  await synchronized("play from first",s=>s.activeClip===s.clips[0].id && s.playback.state==="playing");
  await until("actual playback", async ()=>(await Promise.all(clients.map(c=>playing(c.page)))).every(Boolean));
  await manage(guest, first, "rename");
  await edit(guest,"第三局 · 最后一波");
  await synchronized("edit during playback",s=>s.playback.state==="playing" && s.groups[0].name==="第三局 · 最后一波");
  await host.click("#queueToggle");
  const inFlight = current().playback;
  await host.click("#groupByDiscovery");
  await synchronized("grouping during playback",s=>s.groupByDiscovery);
  assert.deepEqual(current().playback, inFlight);
  assert((await Promise.all(clients.map(c=>playing(c.page)))).every(Boolean));
  await host.click("#playToggle");
  await synchronized("explicit pause",s=>s.playback.state==="paused");
  console.log("PASS explicit next clip consumed, shared playback continued during edits and grouping");
  clients[1].state = null;
  await guest.reload();
  await synchronized("reload",s=>s.groups.length===1 && s.clips.length===13 && s.members.every(m=>m.online));
  assert(await guest.locator("#queue").isVisible());
  await guest.locator(".clip-row").first().waitFor();
  assert.equal(await guest.locator(".clip-row").count(),13);
  assert.deepEqual(await guest.locator(".group-name").allTextContents(), ["手动添加"]);
  assert.equal(await guest.locator("#groupByDiscovery").getAttribute("aria-checked"), "true");
  await host.click("#groupByDiscovery");
  await synchronized("restore manual arrangement",s=>!s.groupByDiscovery);
  assert.equal(await guest.locator('.arr-group[data-group-id=""] .group-name').innerText(), "未分组");
  assert.deepEqual(errors,[]);
  console.log("PASS rejoined with 13 clips, manual order and groups intact; no uncaught page errors");

  // A teammate can insert a whole section above the ungrouped clips while
  // someone is reading them. Keep the same partially visible row in place.
  await host.setViewportSize({width: 1440, height: 680});
  if (!await host.locator("#queue").isVisible()) await host.click("#queueToggle");
  const reading = current().clips.filter(c => !c.groupId)[1].id;
  const offset = () => row(host, reading).evaluate(el =>
    el.getBoundingClientRect().top - el.closest("#queueBody").getBoundingClientRect().top);
  await row(host, reading).evaluate(el => {
    const body = el.closest("#queueBody");
    body.scrollTop += el.getBoundingClientRect().top - body.getBoundingClientRect().top + 12;
  });
  const top = await offset();
  assert(Math.abs(top + 12) <= 1);
  await host.click("#groupByDiscovery");
  await synchronized("preserve scroll on grouping",s=>s.groupByDiscovery);
  assert(Math.abs(await offset() - top) <= 1, "grouping moved the reading position");
  await host.click("#groupByDiscovery");
  await synchronized("preserve scroll on ungrouping",s=>!s.groupByDiscovery);
  assert(Math.abs(await offset() - top) <= 1, "ungrouping moved the reading position");
  createLegacyGroup("稍后看");
  await host.locator(".group-name", {hasText: "稍后看"}).waitFor();
  assert(Math.abs(await offset() - top) <= 1, "remote edit moved the playlist");
  const lastClip = current().clips.at(-1).id;
  await row(guest, lastClip).locator(".clip-select").click();
  await synchronized("select offscreen clip", s => s.activeClip === lastClip);
  await row(host, lastClip).locator(".clip-select[aria-pressed=true]").waitFor();
  assert(Math.abs(await offset() - top) <= 1, "followed another member's selection");

  const chosen = [...new Map(current().clips.filter(c => c.id !== lastClip).map(c => [c.uploader, c.id])).values()].slice(0, 2);
  assert.equal(chosen.length, 2);
  for (const page of [guest, host]) {
    for (const id of chosen) await row(page, id).locator(".arr-check").check();
    assert.equal(await page.locator("#arrangeDelete").isDisabled(), page === guest);
    if (page === guest) await page.click("#arrangeClear");
  }
  await host.click("#arrangeDelete");
  await host.click("#arrangeCancel");
  assert.equal(await host.locator(".arr-check:checked").count(), 2);
  await host.click("#arrangeDelete");
  await add(third, [named(fixtures[2], "确认期间加入")]);
  await synchronized("unrelated upload", s => s.clips.length === 14);
  await edit(host);
  await synchronized("remove only the original selection", s => s.clips.length === 12 &&
    !s.clips.some(c => chosen.includes(c.id)) && s.activeClip === lastClip);
  await host.locator("#arrangeEdit").waitFor({state: "hidden"});
  assert.equal(await host.locator(".arr-check:checked").count(), 0);
  await guest.click('#clipFilters [data-filter="mine"]');
  const mine = guest.locator(".clip-row:visible .arr-check");
  await mine.first().check();
  await guest.click("#arrangeAll");
  assert.equal(await guest.locator(".arr-check:checked").count(), await mine.count());
  assert(await guest.locator("#arrangeDelete").isEnabled());
  await guest.click("#arrangeClear");
  assert.deepEqual(errors, []);
  console.log("PASS steady reading position, bulk delete permissions, cancellation and concurrent upload");
} catch (err) {
  for (const [i,{page}] of clients.entries()) await record(page,"failure-"+i).catch(()=>{});
  console.error("Latest room:", current()?.clips?.length, "clips;", current()?.groups?.length, "groups;", errors);
  throw err;
} finally {
  resumeUploads.resolve();
  resumeBackground.resolve();
  await Promise.allSettled(clients.map(async ({page}) => {
    await page.keyboard.press("Escape");
    await page.locator("#leave").click({timeout:2500});
    await page.locator("#entry").waitFor({timeout:3000});
  }));
  await browser.close();
}
