import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {chromium} from "playwright-core";
import {observeMedia} from "./observe-media.mjs";

const base = new URL(process.argv[2]);
assert.equal(base.hostname, "127.0.0.1");
const direct = process.argv.includes("--direct");
const loseBoth = process.argv.includes("--lose-both");
const delaySource = process.argv.includes("--delay-source");
const browsers = [];
const errors = [], transfers = [], reloads = [];
const online = state => state.members.filter(m => m.online);
const ready = state => state.clips.filter(c => online(state).every(m => c.progress[m.id] === 1));
const ids = clips => clips.map(c => c.id);

async function until(label, predicate) {
  const deadline = Date.now() + 30000;
  while (!await predicate()) {
    if (errors.length) throw errors[0];
    if (Date.now() > deadline) throw Error("Timed out waiting for " + label);
    await delay(50);
  }
}

async function enter(name, invitation, context, {separate = false} = {}) {
  if (!context) {
    const browser = await chromium.launch({channel: process.env.REVIEW_BROWSER_CHANNEL || "chrome", timeout:120000});
    browsers.push(browser);
    context = await browser.newContext({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"});
  }
  const page = await context.newPage();
  const client = {page, context};
  page.setDefaultTimeout(15000);
  page.setDefaultNavigationTimeout(120000);
  page.on("pageerror", error => errors.push(error));
  function observe(payload) {
    const frame = JSON.parse(payload.toString());
    if (frame.type === "error") errors.push(Error(frame.error));
    client.state = observeMedia(client.state, frame);
  }
  if ((direct && !invitation) || (delaySource && name === "Bravo")) {
    await page.routeWebSocket("**/socket", route => {
      const server = route.connectToServer();
      let forward = Promise.resolve();
      route.onMessage(message => {
        forward = forward.then(async () => {
          const cmd = JSON.parse(message.toString());
          if (cmd.type === "upload_sources" && client.holdSource) {
            client.delayed = true;
            await client.holdSource;
            client.holdSource = null;
          } else if (direct && cmd.type === "upload_sources" && cmd.clipIds.length === 1) {
            client.delayed = true;
            await delay(350);
          }
          server.send(message);
        });
      });
      server.onMessage(message => { observe(message); route.send(message); });
    });
  } else page.on("websocket", ws => ws.on("framereceived", ({payload}) => observe(payload)));
  function recordTransfer(request) {
    const match = new URL(request.url()).pathname.match(/\/clips\/([^/]+)\/(chunks|restore)(?:\/\d+)?$/);
    if (match) transfers.push({id: match[1], op: match[2], method: request.method(), name});
  }
  page.on("request", request => {
    if (request.method() === "POST") recordTransfer(request);
  });
  await page.route("**/chunks/*", route => {
    recordTransfer(route.request());
    return route.continue();
  });
  const url = new URL(invitation?.invite || base.href, base);
  if (separate) url.searchParams.set("join", "1");
  await page.goto(url.href);
  await page.fill("#name", name);
  if (invitation) await page.fill("#pass", invitation.pass);
  else if (await page.isVisible("#key")) await page.fill("#key", process.env.REVIEW_SMOKE_CREATE_KEY || "");
  await page.setChecked("#directEnabled", direct);
  const response = page.waitForResponse(r => r.request().method() === "POST" &&
    /\/api\/rooms(?:\/[^/]+\/join)?$/.test(new URL(r.url()).pathname));
  await page.click("#submit");
  const admitted = await response;
  assert.equal(admitted.status(), 201);
  client.admission = await admitted.json();
  await page.waitForSelector("#room:visible");
  return client;
}

async function readCache({page, admission}, expected) {
  return page.evaluate(async ({room, expected}) => {
    const store = await navigator.storage.getDirectory();
    const root = await store.getDirectoryHandle("apex-review-room");
    const dir = await root.getDirectoryHandle(room);
    const copies = {};
    for await (const member of dir.values()) {
      for await (const clip of member.values()) {
        if (!expected.includes(clip.name)) continue;
        for await (const handle of clip.values()) {
          if (handle.name === "bitmap") continue;
          const file = await handle.getFile();
          copies[clip.name] = [file.size, file.lastModified];
        }
      }
    }
    return copies;
  }, {room: admission.room, expected});
}

async function position(page, id) {
  return page.locator(`.clip-row[data-clip-id="${id}"]`).evaluate(row => {
    const body = document.querySelector("#queueBody");
    return [body.scrollTop, Math.round(row.getBoundingClientRect().top - body.getBoundingClientRect().top)];
  });
}

try {
  const host = await enter("Alpha");
  const b = await enter("Bravo", host.admission);
  const c = await enter("Charlie", host.admission);
  const peers = [b, c];
  await until("three members", () => online(b.state).length === 3);
  let original;
  for (const [client, key] of [[host, "A"], [b, "B"], [c, "C"]]) {
    const buffer = await readFile(new URL(`../../tests/fixtures/recordings-v1/${key}.mp4`, import.meta.url));
    const files = Array.from({length: 4}, (_, n) => ({name: `${key}-${n + 1}.mp4`, buffer, mimeType: "video/mp4"}));
    original ??= files[0];
    await client.page.setInputFiles("#clipPicker", files);
    await until("four clips from " + key, async () => {
      assert(!await client.page.isVisible("#recoverDialog"), "New uploads in this batch must not be offered for recovery");
      return b.state.clips.filter(clip => clip.uploader === client.admission.member).length === 4;
    })
      .catch(async error => {
        console.error("Registered", b.state.clips.map(c => c.name), await client.page.locator("#clipMessages").textContent());
        console.error("Visible dialog", await client.page.locator("dialog[open]").allTextContents());
        throw error;
      });
  }
  await until("all 12 clips available to all three members", () =>
    [host, b, c].every(({state}) => online(state).length === 3 && ready(state).length === 12));
  if (direct) {
    assert(host.delayed, "Expected the first direct source announcement to be delayed");
    assert.equal(transfers.length, 0, "Direct run used the relay");
  } else await until("all relay copies purged", () => b.state.clips.every(clip => clip.cloudPurged));
  const order = ids(b.state.clips);
  const own = ids(b.state.clips.filter(clip => clip.uploader === host.admission.member));
  const others = order.filter(id => !own.includes(id));
  const cached = await readCache(host, others);
  assert.equal(Object.keys(cached).length, 8);
  for (const clip of b.state.clips.filter(c => others.includes(c.id))) assert.equal(cached[clip.id][0], clip.size);
  const anchor = order[7];
  for (const peer of peers) {
    const {page} = peer;
    await page.waitForFunction(() => document.querySelector("#player").readyState >= 2);
    await page.exposeFunction("recordReload", type => reloads.push(type));
    await page.locator("#player").evaluate(video => {
      for (const type of ["emptied", "loadstart"]) video.addEventListener(type, () => window.recordReload(type));
    });
    await page.locator("#queueBody").hover();
    await page.mouse.wheel(0, 160);
    await page.waitForFunction(() => document.querySelector("#queueBody").scrollTop > 0);
    peer.position = await position(page, anchor);
    assert(peer.position[1] > 0);
  }

  transfers.length = 0;
  await host.page.close();
  await until("host disconnected", () => online(b.state).length === 2);
  // Explicitly start a different membership in the profile holding the cached files.
  const returning = await enter("Alpha", host.admission, host.context, {separate:true});
  assert.notEqual(returning.admission.member, host.admission.member);
  const group = [returning, b, c];
  const expected = group.map(client => client.admission.member).sort();
  await until("new member online", () => group.every(({state}) =>
    online(state).length === 3 && online(state).some(m => m.id === returning.admission.member)));
  await until("eight cache hits and four missing originals", () =>
    group.every(({state}) => ready(state).length === 8)).catch(async error => {
      console.error("Ready clips", ready(returning.state).length, "of 12, OPFS sizes",
        Object.values(await readCache(returning, others)).map(([size]) => size));
      throw error;
    });
  assert.deepEqual(ids(ready(returning.state)), others);
  assert.deepEqual(await readCache(returning, others), cached, "A cached file was lost or rewritten");
  assert.deepEqual(transfers, [], "Rejoin issued a transfer before consent");
  await returning.page.locator("#recoverCurrent").waitFor();
  assert.equal(await returning.page.textContent("#pendingLabel"), "待找回");
  assert.equal(await returning.page.textContent("#pendingCount"), "4");
  assert.match(await returning.page.textContent("#recoverHelp"), /Bravo.*Charlie|Charlie.*Bravo/);
  assert(!await returning.page.isVisible("#receiveETA"), "Missing file is not an active transfer");
  if (process.env.REVIEW_SMOKE_SCREENSHOTS) {
    await returning.page.screenshot({path: join(process.env.REVIEW_SMOKE_SCREENSHOTS, "missing.jpg")});
    await b.page.screenshot({path: join(process.env.REVIEW_SMOKE_SCREENSHOTS, "holder.jpg")});
  }
  for (const {page, position: prior} of peers) {
    assert.deepEqual(await position(page, anchor), prior, "Rejoin moved the queue");
    assert(await page.isEnabled("#playToggle"), "Missing source blocked a ready member");
    assert.equal(await page.getAttribute("#playToggle", "aria-label"), "已就绪的成员先播");
  }
  console.log("PASS 8 cached clips reused, no transfers, queue anchor", b.position, "retained");
  await b.page.check("#waitForAll input");
  assert(await b.page.isDisabled("#playToggle"));
  assert.equal(await b.page.getAttribute("#playToggle", "aria-label"), "播放");
  await b.page.uncheck("#waitForAll input");
  await b.page.click("#playToggle");
  await Promise.all(peers.map(({page}) => page.waitForFunction(() => {
    const video = document.querySelector("#player");
    return !video.paused && video.currentTime > 0.25;
  })));
  const {page} = returning;
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.click("#recoverCurrent")]);
  assert.equal(await chooser.element().evaluate(el => el.closest(".clip-row").dataset.clipId), own[0]);
  await chooser.setFiles([]);
  await page.setInputFiles("#clipPicker", original);
  await page.click("#recoverDialog #recoverConfirm");
  await until("local original restored without a new row", () => group.every(({state}) =>
    state.clips.length === 12 && ready(state).length === 9 && state.clips[0].progress[returning.admission.member] === 1));
  await b.page.click("#recoverCopies");
  assert.equal(await b.page.locator("#recoverNames li").count(), 3);
  await b.page.click('#recoverDialog button[value="cancel"]');
  await b.page.click("#recoverCopies");
  assert.deepEqual(transfers, [], "Reselection or cancellation shared data");
  if (delaySource) {
    // Preserve WebSocket order but let the second HTTP restore finish first.
    const secondClaim = Promise.withResolvers();
    b.holdSource = secondClaim.promise;
    let claims = 0;
    b.page.on("response", response => {
      if (response.url().endsWith("/restore") && response.ok() && ++claims === 2) secondClaim.resolve();
    });
  }
  let lost;
  if (direct || loseBoth) {
    await b.page.route("**/" + own.at(-1) + "/restore", async route => {
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      lost = (await response.json()).id;
      await route.abort("failed");
    }, {times: loseBoth ? 2 : 1});
  }
  await b.page.click("#recoverConfirm");
  if (loseBoth) {
    await until("two transfers and a released claim", () => lost && ready(b.state).length === 11 &&
      b.state.clips.find(clip => clip.id === lost)?.interrupted);
    await c.page.locator("#recoverCopies:enabled").filter({hasText: "补传 1"}).click();
    await c.page.click("#recoverConfirm");
  }
  await until("three members ready for all original clips", () => group.every(({state}) => ready(state).length === 12))
    .catch(async error => {
      console.error("Lost reply", lost, "ready", ready(b.state).length, "retry visible", await b.page.isVisible("#recoverCopies"),
        "waiting", b.state.clips.filter(c => !ready(b.state).includes(c))
          .map(c => [c.name, c.hasSource, c.interrupted, c.ready, c.progress]));
      throw error;
    });
  if (direct || loseBoth) assert(lost, "expected a lost success response for recovery");
  if (delaySource) assert(b.delayed, "expected a delayed source update during batch recovery");
  for (const {state} of group) {
    assert.deepEqual(ids(online(state)).sort(), expected);
    assert.deepEqual(ids(state.clips), order);
    assert.equal(state.activeClip, own[0]);
  }
  const missing = own.slice(1).sort();
  const retried = lost ? [...missing, lost].sort() : missing;
  const backup = loseBoth ? [lost] : [];
  for (const [op, name, method, expectedRequests] of [
    ["restore", "Bravo", "POST", retried],
    ["chunks", "Bravo", "PUT", missing.filter(id => !backup.includes(id))],
    ["restore", "Charlie", "POST", backup],
    ["chunks", "Charlie", "PUT", backup],
    ["chunks", "Alpha", "GET", missing],
  ]) {
    assert.deepEqual(transfers.filter(t => t.op === op && t.name === name && t.method === method)
      .map(t => t.id).sort(), expectedRequests, "Unexpected " + method + " " + op);
  }
  assert(transfers.every(t => missing.includes(t.id)), "Transferred an already available clip");
  for (const {page, position: prior} of peers) assert.deepEqual(await position(page, anchor), prior);
  await page.waitForFunction(() => {
    const video = document.querySelector("#player");
    return !video.hidden && !video.paused && video.currentTime > 0.25;
  });
  assert.deepEqual(reloads, []);
  for (const client of group) assert.equal(await client.page.textContent("#pendingCount"), "0");
  assert.deepEqual(errors, []);
  console.log("PASS", direct ? "direct" : "relay", "room, reselect one, cancel and confirm three, 12 originals ready, no peer reload",
    loseBoth ? "after a second sender took over" : lost ? "after one lost reply" : "");
} finally {
  await Promise.all(browsers.map(browser => browser.close()));
}
