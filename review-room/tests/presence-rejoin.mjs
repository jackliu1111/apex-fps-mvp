import assert from "node:assert/strict";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {setTimeout as delay} from "node:timers/promises";
import {chromium} from "playwright-core";
import {dropRecording} from "./drop-recording.mjs";
import {observeMedia} from "./observe-media.mjs";

const address = new URL(process.argv[2]);
assert(["localhost", "127.0.0.1", "[::1]"].includes(address.hostname));
const fixture = fileURLToPath(new URL("../../tests/fixtures/recordings-v1/B.mp4", import.meta.url));
const profile = await mkdtemp(join(tmpdir(), "presence-rejoin-"));
const channel = process.env.REVIEW_BROWSER_CHANNEL || "chrome";
const peers = [];
const options = {reducedMotion:"reduce", viewport:{width:1440, height:900}};
const errors = [];
let context;

function observe(page) {
  page.setDefaultTimeout(22000);
  page.setDefaultNavigationTimeout(120000);
  page.on("pageerror", error => errors.push(error.message));
  page.on("response", response => {
    if (response.request().resourceType() !== "script") return;
    const type = response.headers()["content-type"];
    if (!response.ok() || !/javascript|ecmascript/i.test(type)) {
      console.error("Room script", new URL(response.url()).pathname, response.status(), type);
    }
  });
  page.on("requestfailed", request => {
    if (request.resourceType() === "script") {
      console.error("Room script", new URL(request.url()).pathname, request.failure()?.errorText);
    }
  });
  const view = {page};
  page.on("websocket", ws => {
    ws.on("framereceived", ({payload}) => {
      const data = JSON.parse(payload.toString());
      view.state = observeMedia(view.state, data);
    });
  });
  return view;
}

async function openProfile() {
  context = await chromium.launchPersistentContext(profile, {channel, ...options, timeout:120000});
  return observe(context.pages()[0]);
}

async function openPeer() {
  const browser = await chromium.launch({channel, timeout:120000});
  peers.push(browser);
  return observe(await browser.newPage(options));
}

async function enter({page}, name, url = address.origin, pass) {
  await page.goto(url);
  try {
    await page.fill("#name", name);
  } catch (error) {
    console.error("Entry did not open", await page.locator("#status").textContent({timeout: 1000}).catch(() => null), errors);
    throw error;
  }
  if (pass) await page.fill("#pass", pass);
  else if (await page.isVisible("#key")) await page.fill("#key", process.env.REVIEW_SMOKE_CREATE_KEY || "");
  await page.uncheck("#directEnabled");
  await page.click("#submit");
  await page.waitForSelector("#room:visible, #entryError:visible");
  assert.equal(await page.isVisible("#entryError"), false, await page.textContent("#entryError"));
}

async function roster(view, online, occupied = online) {
  const {page} = view;
  await page.waitForFunction(n => document.querySelector("#count").textContent === n + " / 6", online);
  const title = await page.getAttribute("#roster", "title");
  assert.equal(title, online + " 人在线，共占用 " + occupied + " 个席位");
  assert.equal(await page.locator("#members li").count(), occupied);
  assert.equal(view.state.members.length, occupied);
  assert(view.state.members.every(m => m.online || m.pending));
}

async function identity({page}) {
  return page.evaluate(() => JSON.parse(sessionStorage.getItem("review-room.session." + new URLSearchParams(location.search).get("room"))));
}

try {
  let returning = await openProfile();
  await enter(returning, "阿明");
  const host = await identity(returning);
  assert.equal(host.invite, undefined);
  assert.equal(host.pass, undefined);
  await returning.page.reload();
  await roster(returning, 1);
  assert.equal(returning.state.host, host.member);
  await returning.page.click("#inviteButton");
  await returning.page.waitForSelector("#inviteDialog");
  const invite = await returning.page.inputValue("#invite");
  const pass = await returning.page.inputValue("#sharePass");
  await returning.page.click("#inviteDialog [data-close]");
  assert.equal(new URL(invite).searchParams.get("room"), host.room);
  assert(pass.length > 0);
  const first = await openPeer();
  const second = await openPeer();
  const promotedRow = first.page.locator("#members .identity").filter({hasText:"小北（我） · 房主"});
  await enter(first, "小北", invite, pass);
  await enter(second, "小陈", invite, pass);
  await roster(first, 3);
  const notices = await first.page.evaluateHandle(() => {
    const event = document.querySelector("#presenceEvent");
    const messages = [];
    const observer = new MutationObserver(() => {
      if (event.textContent.includes("阿明")) messages.push(event.textContent);
    });
    observer.observe(event, {childList: true});
    return {observer, messages};
  });
  // Delay the ordinary browser refresh past the normal host election.
  let refreshing;
  await returning.page.route("**/room.js", async route => {
    await Promise.all([roster(first, 2), roster(second, 2)]);
    await delay(11000);
    refreshing = [first, second].map(view => [view.state.members.length, view.state.host === host.member]);
    console.log("Slow browser refresh, occupied seats and same host", refreshing);
    await route.continue();
  }, {times:1});
  const refreshStart = Date.now();
  await returning.page.reload();
  await roster(returning, 3);
  console.log("Trio host refresh took", Date.now() - refreshStart, "ms");
  assert.equal((await identity(returning)).member, host.member);
  assert.equal(returning.state.host, host.member);
  assert.deepEqual(refreshing, [[2, true], [2, true]]);
  const background = await context.newPage();
  await background.bringToFront();
  await second.page.setInputFiles("#clipPicker", fixture);
  await first.page.waitForFunction(() => document.querySelector("#readyButton").textContent.includes("3/3"));
  await roster(first, 3);
  assert.deepEqual(await notices.evaluate(({observer, messages}) => {
    observer.disconnect();
    return messages;
  }), [], "a teammate refreshing the room should not trigger departure or arrival notices");
  await notices.dispose();
  await returning.page.bringToFront();
  const more = first.page.locator('.clip-row [data-action="more"]');
  const remove = first.page.locator('.clip-row [data-action="delete"]');
  await more.click();
  assert.equal(await remove.isVisible(), false);
  await first.page.keyboard.press("Escape");
  console.log("PASS lone host and trio reload preserve host identity; switching tabs keeps three seats");

  const views = [first, second];
  await returning.page.click("#playToggle");
  const playing = await Promise.all(views.map(async ({page}) => {
    await page.waitForFunction(() => {
      const player = document.querySelector("#player");
      return !player.paused && player.currentTime > 0.25;
    });
    return page.evaluateHandle(() => {
      const player = document.querySelector("#player");
      const state = {player, time: player.currentTime, row: document.querySelector(".clip-row"), reloads: []};
      for (const type of ["loadstart", "emptied"]) player.addEventListener(type, () => state.reloads.push(type));
      return state;
    });
  }));
  const downloads = [];
  for (let attempt = 1; attempt <= 5; attempt++) {
    if (attempt === 1) await context.close();
    else await returning.page.close();
    await roster(first, 2);
    await roster(second, 2);
    assert(!first.state.updating?.includes(host.member), "a real close must use the ordinary handoff window");
    if (attempt === 1) {
      // Permit a real handoff before reopening. Recovery must not reclaim the role.
      await promotedRow.waitFor({state:"attached"});
      returning = await openProfile();
      await context.newPage();
    } else returning = observe(await context.newPage());
    const watch = request => {
      if (request.method() === "GET" && request.url().includes("/chunks/")) downloads.push(request.url());
    };
    context.on("request", watch);
    await returning.page.goto(invite);
    await roster(returning, 3);
    await roster(first, 3);
    await roster(second, 3);
    const me = (await identity(returning)).member;
    assert.equal(me, host.member);
    assert.notEqual(returning.state.host, me);
    assert.equal(first.state.members.filter(m => m.name === "阿明").length, 1);
    await returning.page.waitForFunction(() => document.querySelector("#readyButton").textContent.includes("3/3") &&
      document.querySelector("#player").videoWidth > 0);
    context.off("request", watch);
    assert.deepEqual(downloads, [], "Closing the browser must not force a second download");
    if (attempt === 1) {
      for (const state of playing) {
        const result = await state.evaluate(({player, time, row, reloads}) => ({
          sameRow: row === document.querySelector(".clip-row"),
          advancing: player === document.querySelector("#player") && !player.paused && player.currentTime > time,
          reloads,
        }));
        assert.deepEqual(result, {sameRow: true, advancing: true, reloads: []});
      }
      await first.page.click("#playToggle");
      console.log("PASS", channel, "three browser processes, both teammates kept playing the same row without reloading");
    }
    console.log("PASS same-profile close and rejoin", attempt, "occupied 2 then 3, cached video ready without download");
  }

  const promoted = await identity(first);
  await promotedRow.waitFor({state:"attached"});
  assert.equal(first.state.host, promoted.member);
  await more.click();
  await remove.click();
  await first.page.click("#arrangeCancel");
  const current = await identity(returning);
  const gate = Promise.withResolvers();
  await returning.page.route("**/room.js", async route => { await gate.promise; await route.continue(); }, {times:1});
  const reload = returning.page.reload();
  const reservations = [];
  const path = address.origin + "/api/rooms/" + host.room;
  try {
    await roster(first, 2);
    for (let i = 0; i < 4; i++) {
      const response = await fetch(path + "/join", {method:"POST", body:JSON.stringify({name:"待进房" + i, pass})});
      assert.equal(response.status, 201);
      reservations.push(await response.json());
    }
    await first.page.waitForFunction(() => document.querySelectorAll("#members li").length === 6);
    await roster(first, 2, 6);
  } finally {
    gate.resolve();
  }
  await reload;
  await returning.page.waitForFunction(() => document.querySelector("#status").textContent.includes("房间已满"));
  await roster(first, 2, 6);
  for (const seat of reservations) {
    const response = await fetch(path + "/leave", {method:"POST", headers:{Authorization:"Bearer " + seat.token}});
    assert.equal(response.status, 204);
  }
  await roster(returning, 3);
  assert.equal((await identity(returning)).member, current.member);
  assert.equal(returning.state.host, promoted.member);
  console.log("PASS host succession, full-room refresh waits for a real seat and restores the same identity");

  // Opening from an existing tab copies its sessionStorage.
  const stale = returning;
  const popup = stale.page.waitForEvent("popup");
  await stale.page.evaluate(url => { window.open(url, "_blank"); }, invite);
  returning = observe(await popup);
  await returning.page.waitForSelector("#room");
  await stale.page.waitForSelector("#entryError");
  assert.match(await stale.page.textContent("#entryError"), /其他标签页/);
  assert.equal(await identity(stale), null);
  await stale.page.close();
  assert.equal((await identity(returning)).member, current.member);
  await roster(first, 3);
  console.log("PASS closing a displaced tab does not evict the active session");

  let client, upstream, offline = false;
  await returning.page.routeWebSocket("**/socket", route => {
    if (offline) return route.close({code:4101});
    client = route;
    upstream = route.connectToServer();
  });
  await returning.page.reload();
  await returning.page.waitForSelector("#room");
  const oldColor = first.state.members.find(m => m.id === current.member).color;
  offline = true;
  await context.setOffline(true);
  await Promise.all([client.close({code:4101}), upstream.close({code:4101})]);
  await roster(first, 2);
  const response = await fetch(path + "/join", {method:"POST", body:JSON.stringify({name:"候补", pass})});
  assert.equal(response.status, 201);
  const pending = await response.json();
  await context.setOffline(false);
  offline = false;
  await roster(first, 3, 4);
  await returning.page.waitForSelector("#room:not(.disconnected)");
  const color = first.state.members.find(m => m.id === current.member).color;
  assert.notEqual(color, oldColor);
  for (const selector of ["#members li:has-text('阿明') .avatar", "#readinessMembers .ready-member:has-text('阿明')"]) {
    assert.equal(await returning.page.locator(selector).evaluate(el => el.style.getPropertyValue("--member-color")), color, selector);
  }
  const released = await fetch(path + "/leave", {method:"POST", headers:{Authorization:"Bearer " + pending.token}});
  assert.equal(released.status, 204);
  console.log("PASS dropped connection resumes in a free color after an intervening admission");

  const original = fileURLToPath(new URL("../../tests/fixtures/recordings-v1/C.mp4", import.meta.url));
  await dropRecording(returning.page, "#videoStage", original);
  await returning.page.locator(".clip-row").filter({hasText: "C.mp4"}).locator(".clip-select").click();
  const deadline = Date.now() + 45000;
  while (!first.state.clips?.find(clip => clip.name === "C.mp4" && clip.cloudPurged)) {
    if (Date.now() > deadline) {
      console.error("Clips", first.state.clips.map(c => [c.name, c.preferDirect, c.cloudPurged, c.ready, Object.values(c.progress)]));
      throw Error("Expected automatic relay eviction after all three viewers were ready");
    }
    await delay(100);
  }
  await context.close();
  await roster(first, 2);
  returning = await openProfile();
  const requests = [];
  context.on("request", req => {
    if (req.url().includes("/chunks/") || req.url().endsWith("/restore")) requests.push(req.method());
  });
  await returning.page.goto(invite);
  await roster(returning, 3);
  assert.equal((await identity(returning)).member, host.member);
  const page = returning.page;
  await page.waitForFunction(() => document.querySelector("#player").videoWidth ||
    document.querySelector("#recoverCurrent").getClientRects().length, null, {timeout: 8000});
  if (!await page.isVisible("#player")) {
    assert.match(await page.innerText("#recoverCurrent"), /授权读取原文件|重选原文件/);
    assert(!await page.isVisible("#receiveETA"));
    if (process.env.REVIEW_SMOKE_SCREENSHOTS) {
      await page.screenshot({path: join(process.env.REVIEW_SMOKE_SCREENSHOTS, "native.jpg")});
    }
    if (await page.innerText("#recoverCurrent") === "重选原文件") {
      const [picker] = await Promise.all([page.waitForEvent("filechooser"), page.click("#recoverCurrent")]);
      await picker.setFiles(original);
    } else {
      await page.setInputFiles("#clipPicker", original);
      await page.click("#recoverConfirm");
    }
  }
  await page.waitForFunction(() => document.querySelector("#player").videoWidth > 0 &&
    document.querySelectorAll(".clip-info.is-ready").length === 2);
  assert.equal(await page.locator(".clip-row").count(), 2);
  assert.deepEqual(requests, []);
  console.log("PASS browser restart with a native file handle recovers both clips locally, no stuck permission check");

  await returning.page.click("#leave");
  await returning.page.waitForSelector("#entry");
  await roster(first, 2);
  await returning.page.goto(invite);
  await returning.page.waitForSelector("#entry");
  assert.equal(await identity(returning), null);
  await first.page.click("#leave");
  await roster(second, 1);
  assert.equal(second.state.host, (await identity(second)).member);
  await second.page.locator("#presenceEvent").filter({hasText: "小北 离开了房间"}).waitFor();
  await second.page.click("#leave");
  await second.page.waitForSelector("#entry");
  assert.deepEqual(errors, []);
  console.log("PASS leave clears tab credentials and hands over immediately");
} finally {
  await context?.close();
  await Promise.all(peers.map(browser => browser.close()));
  await rm(profile, {recursive:true, force:true, maxRetries:5});
}
