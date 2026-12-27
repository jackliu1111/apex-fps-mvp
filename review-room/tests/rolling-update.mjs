import assert from "node:assert/strict";
import {execFileSync, spawn} from "node:child_process";
import {mkdir, mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {fileURLToPath} from "node:url";
import {chromium} from "playwright-core";
import {loopbackPort} from "./loopback-port.mjs";
import {observeMedia} from "./observe-media.mjs";
import {assertDeferredCut} from "./deferred-cut.mjs";

const work = await mkdtemp(join(tmpdir(), "rolling-review-"));
const bins = process.env.REVIEW_RELEASE_BINARIES || work;
const screenshots = process.env.REVIEW_SMOKE_SCREENSHOTS;
const programs = [], clients = [], errors = [];
const cwd = fileURLToPath(new URL("..", import.meta.url));
const recording = id => fileURLToPath(new URL(`../../tests/fixtures/recordings-v1/${id}.mp4`, import.meta.url));
const state = join(work, "active");
const [a, b, gateway] = (await Promise.all([loopbackPort(), loopbackPort(), loopbackPort()])).map(port => "127.0.0.1:" + port);
const root = "http://" + gateway;
const flags = ["-addr", gateway, "-a", a, "-b", b, "-state", state];
const control = (...args) => execFileSync(join(bins, "gateway"), [...flags, ...args], {stdio: "pipe"});
const release = Promise.withResolvers();
let browser;

async function until(label, check) {
  const deadline = Date.now() + 20000;
  do {
    if (await check()) return;
    await delay(75);
  } while (Date.now() < deadline);
  throw Error(label);
}

async function start(program, addr) {
  const folder = join(work, program + "-spool");
  await mkdir(folder);
  const child = spawn(join(bins, program), program === "gateway" ? [...flags, "serve"] : [], {
    env: {...process.env, REVIEW_ROOM_SLOT: program, REVIEW_ROOM_STATE: state, REVIEW_ROOM_ADDR: addr,
      REVIEW_ROOM_CREATE_KEY: "", REVIEW_ROOM_STUN_URLS: "", TMPDIR: folder},
    stdio: ["ignore", "ignore", "inherit"],
  });
  programs.push(child);
  await until("startup failed for " + program, async () => {
    assert.equal(child.exitCode, null);
    return fetch("http://" + addr + "/api/version").then(r => r.ok, () => false);
  });
}

async function open(name, invite = root, pass) {
  const page = await browser.newPage({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"});
  page.setDefaultTimeout(20000);
  const client = {page, admissions: 0, chunks: 0};
  clients.push(client);
  page.on("pageerror", error => errors.push(error.message));
  page.on("websocket", ws => ws.on("framereceived", ({payload}) => {
    client.state = observeMedia(client.state, JSON.parse(payload.toString()));
  }));
  page.on("request", req => {
    const path = new URL(req.url()).pathname;
    if (req.method() === "POST" && (path.endsWith("/join") || path.endsWith("/rooms"))) client.admissions++;
    if (path.includes("/chunks/")) client.chunks++;
  });
  await page.goto(invite);
  await page.uncheck("#directEnabled");
  await page.fill("#name", name);
  if (pass) await page.fill("#pass", pass);
  await page.click("#submit");
  await page.waitForSelector("#addClips:enabled");
  return client;
}

async function showVersions(page, expected) {
  await page.click("#roomVersion");
  await page.waitForFunction(web => document.querySelector("#latestWebVersion").textContent === web &&
    !document.querySelector("#checkVersion").disabled, expected);
}

async function checkExample() {
  const sharer = await open("示例分享者");
  const {page} = sharer;
  await page.click("#inviteButton");
  const invite = await page.inputValue("#invite"), pass = await page.inputValue("#sharePass");
  await page.click("#inviteDialog [data-close]");
  const reader = await open("队友甲", invite, pass);
  const other = await open("队友乙", invite, pass);
  control("activate", "b");
  const assets = await page.evaluate(() => [
    document.querySelector("#preview").src, document.querySelector("#preview").poster,
    document.querySelector("#player").src, getComputedStyle(document.querySelector(".tour-track")).backgroundImage,
    document.querySelector(".brand img").src,
  ]);
  const [example] = await Promise.all([
    page.waitForRequest(r => r.url().endsWith("/replay.mp4") && r.resourceType() === "fetch"),
    page.click("#addExample"),
  ]);
  console.log("Example assets", ...assets, example.url());
  const ready = () => reader.state.members.length === 3 &&
    reader.state.members.every(m => reader.state.clips[0]?.progress[m.id] === 1);
  await until("example relayed and purged", () => ready() && reader.state.clips[0].purgeReason === "all_downloaded");
  await page.click("#stepForward");
  await until("sample position", () => reader.state.playback.mediaTime > 0);
  const {activeClip, playback} = reader.state;
  const transfers = [];
  page.context().on("request", request => {
    const path = new URL(request.url()).pathname;
    if (path.includes("/chunks/") || path.endsWith("/restore")) transfers.push(request.method());
  });
  const restored = async () => {
    await page.waitForSelector("#player:visible, #recoverPrompt:visible");
    assert(await page.isVisible("#player"), await page.innerText("#receiveStage"));
    await page.waitForFunction(time => {
      const v = document.querySelector("#player");
      return v.readyState >= 2 && !v.seeking && Math.abs(v.currentTime - time) < .002;
    }, playback.mediaTime);
    assert.equal(sharer.state.activeClip, activeClip);
    assert.equal(sharer.admissions, 1);
    assert.deepEqual(transfers, []);
  };
  control("activate", "a");
  await page.reload();
  await restored();
  await until("three ready after refresh", ready);
  console.log("PASS example sharer resumed after three ready and relay purge");
  for (const url of [...assets, example.url()]) assert(url.includes("/_web/a/web-A/"), url);
  control("activate", "b");
  const changed = "**/_web/b/web-B/replay.mp4";
  const differentExample = route => route.fulfill({path: recording("B"), contentType: "video/mp4"});
  await page.route(changed, differentExample);
  await showVersions(page, "web-B");
  await page.click("#applyUpdate");
  await page.locator("#updateOutcome").filter({hasText: "示例"}).waitFor();
  assert(await page.isDisabled("#applyUpdate"));
  assert.equal(await page.innerText("#loadedVersion"), "web-A");
  await page.unroute(changed);
  await page.click("#checkVersion");
  await Promise.all([page.waitForEvent("load"), page.click("#applyUpdate")]);
  await restored();
  await until("three ready after update", ready);
  await showVersions(page, "web-B");
  assert.equal(await page.innerText("#loadedVersion"), "web-B");
  assert.match(await page.innerText("#updateOutcome"), /进度已保留/);
  await page.click("#versionDialog [data-close]");
  console.log("PASS web-A keeps its assets, rejects a changed example on B and resumes the original on update");
  await page.route(changed, differentExample);
  await page.reload();
  await page.waitForSelector("#recoverPrompt");
  assert(await page.isHidden("#player"));
  await page.unroute(changed);
  console.log("PASS forced refresh with different example bytes asks to recover the original");
  await other.page.click("#leave");
  await other.page.waitForSelector("#entry");
  await other.page.close();
  const late = await open("新队友", invite, pass);
  await late.page.waitForSelector("#recoverPrompt");
  await page.reload();
  await restored();
  assert(await page.isHidden("#recoverDialog"));
  await page.click("#recoverCopies");
  await page.waitForSelector("#recoverConfirm");
  assert.deepEqual(transfers, []);
  await page.click("#recoverConfirm");
  await until("new teammate received the sample", ready);
  assert.equal(transfers[0], "POST");
  assert(transfers.includes("PUT"));
  console.log("PASS local example resumed with a missing teammate and relayed only after confirmation");
  for (const client of [late, reader, sharer]) {
    await client.page.click("#leave");
    await client.page.waitForSelector("#entry");
    await client.page.close();
  }
  control("activate", "a");
}

async function shot(page, name) {
  if (screenshots) await page.screenshot({path: join(screenshots, name + ".jpg"), quality: 86});
}

async function checkNarrowScreens(page) {
  const viewport = page.viewportSize();
  for (const width of [350, 390, 800]) {
    await page.setViewportSize({width, height: 780});
    await shot(page, "room-" + width);
    await showVersions(page, "web-B");
    await shot(page, "versions-" + width);
    const clipped = await page.evaluate(() => {
      const ids = ["roomVersion", "versionDialog", "checkVersion", "applyUpdate"];
      return ids.filter(id => {
        const el = document.getElementById(id);
        const r = el.getBoundingClientRect();
        return r.left < 0 || r.right > innerWidth || r.width === 0 || el.scrollWidth > el.clientWidth + 1;
      });
    });
    assert.deepEqual(clipped, [], "version controls clipped at " + width);
    await page.click("#versionDialog [data-close]");
  }
  await page.setViewportSize(viewport);
}

try {
  if (!process.env.REVIEW_RELEASE_BINARIES) {
    for (const key of ["a", "b"]) {
      const id = key.toUpperCase();
      execFileSync("go", ["build", "-trimpath", "-ldflags", `-X main.releaseVersion=srv-${id} -X main.webVersion=web-${id}`, "-o", join(work, key), "."], {cwd});
    }
    execFileSync("go", ["build", "-trimpath", "-o", join(work, "gateway"), "./cmd/room-gateway"], {cwd});
  }
  await start("a", a);
  await start("b", b);
  control("activate", "a");
  await start("gateway", gateway);
  browser = await chromium.launch({channel: "chrome"});
  await checkExample();
  const host = await open("房主");
  const {page} = host;
  await page.click("#inviteButton");
  const invite = await page.inputValue("#invite"), pass = await page.inputValue("#sharePass");
  await page.click("#inviteDialog [data-close]");
  const first = await open("分享者", invite, pass);
  const second = await open("队友", invite, pass);
  const ready = n => host.state.clips.length === n && host.state.members.length === 3 &&
    host.state.clips.every(c => host.state.members.every(m => c.progress[m.id] === 1));
  await first.page.setInputFiles("#clipPicker", recording("B"));
  await until("first clip ready", () => ready(1));
  await showVersions(page, "web-A");
  assert.equal(await page.innerText("#loadedVersion"), "web-A");
  assert.equal(await page.innerText("#roomServiceVersion"), "srv-A");
  assert(await page.isHidden("#applyUpdate"));
  await page.click("#versionDialog [data-close]");
  await page.click("#playToggle");
  const blocked = Promise.withResolvers();
  await first.page.route("**/chunks/**", async route => {
    if (route.request().method() === "PUT") {
      blocked.resolve();
      await release.promise;
    }
    await route.continue().catch(() => {});
  });
  await first.page.setInputFiles("#clipPicker", [recording("A"), recording("C")]);
  await Promise.race([blocked.promise, delay(15000, null, {ref: false}).then(() => {throw Error("no second upload");})]);
  await second.page.waitForFunction(() => document.getElementById("player").currentTime > 0.3);
  control("activate", "b");
  assert.throws(() => control("drained", "a"));
  await showVersions(page, "web-B");
  assert.equal(await page.innerText("#roomServiceVersion"), "srv-A");
  assert.equal(await page.innerText("#latestServiceVersion"), "srv-B");
  assert.match(await page.innerText("#updateStatus"), /播放/);
  assert(await page.isDisabled("#applyUpdate"));
  await shot(page, "deferred");
  await page.click("#versionDialog [data-close]");
  await page.click("#playToggle");
  await until("pause", () => host.state.playback.state === "paused");
  await showVersions(page, "web-B");
  assert(await page.isDisabled("#applyUpdate"));
  assert.match(await page.innerText("#updateStatus"), /传片|校验/);
  release.resolve();
  await until("stalled transfer completes on A", () => ready(3));
  await page.click("#versionDialog [data-close]");
  console.log("PASS old room continues playback and relay transfers across cutover, update blocked during both");
  await checkNarrowScreens(second.page);
  await assertDeferredCut(page, recording("B"), "a/web-A", true);

  await showVersions(first.page, "web-B");
  await first.page.click("#applyUpdate");
  await first.page.locator("#updateOutcome").filter({hasText: "重新选择原文件"}).waitFor();
  assert(await first.page.isDisabled("#applyUpdate"));
  assert.equal(await first.page.innerText("#loadedVersion"), "web-A");
  await first.page.click("#versionDialog [data-close]");
  await page.locator("#playbackSeek").click();
  await page.selectOption("#playbackRate", "1.5");
  await until("seek and rate", () => host.state.playback.mediaTime > 3 && host.state.playback.playbackRate === 1.5);
  const order = host.state.clips.map(c => c.id);
  const later = page.locator(`.clip-row[data-clip-id="${order[2]}"]`);
  await later.locator('[data-action="more"]').click();
  await later.locator('[data-action="next"]').click();
  await until("next pinned", () => host.state.nextClip === order[2]);
  await later.locator(".arr-check").check();
  await page.click("#arrangeCompact");
  await page.click("#groupByDiscovery");
  await until("grouping on", () => host.state.groupByDiscovery);
  await page.evaluate(() => {
    window.showDirectoryPicker = async () =>
      (await navigator.storage.getDirectory()).getDirectoryHandle("排位录像", {create: true});
  });
  await page.click("#autoCut");
  await page.click("#cutPick");
  await page.locator("#cutStatus").filter({hasText: "正在监听"}).waitFor();
  await page.click("#cutDialog [data-close]");
  const before = host.state;
  const chunks = host.chunks;
  await second.page.evaluate(() => {
    const player = document.querySelector("#player");
    player.addEventListener("loadstart", () => player.dataset.reloaded = "yes");
  });
  await showVersions(page, "web-B");
  await page.locator("#applyUpdate:enabled").waitFor();
  assert(await page.locator("#updateWatch").isVisible());
  await shot(page, "ready");
  const teammates = [first, second];
  const notices = await Promise.all(teammates.map(c => c.page.evaluateHandle(() => {
    const banner = document.querySelector("#presenceEvent"), messages = [];
    const observer = new MutationObserver(() => {
      if (banner.textContent.includes("房主")) messages.push(banner.textContent);
    });
    observer.observe(banner, {childList: true});
    return {observer, messages};
  })));
  let duringUpdate;
  // Hold the new script beyond the normal disconnect window while the other two players stay.
  await page.route("**/room.js", async route => {
    await until("host seat released", () => teammates.every(c => c.state.members.length === 2));
    await delay(5500);
    duringUpdate = teammates.map(c => [c.state.members.length, c.state.host === before.host]);
    console.log("Slow web update, occupied seats and same host", duringUpdate);
    await route.continue();
  }, {times: 1});
  await Promise.all([page.waitForEvent("load"), page.click("#applyUpdate")]);
  await page.waitForSelector("#addClips:enabled");
  await until("same room, local media restored", () => ready(3));
  await page.waitForFunction(t => {
    const video = document.getElementById("player");
    return video.paused && video.readyState >= 2 && !video.seeking && video.playbackRate === 1.5 && Math.abs(video.currentTime - t) < .01;
  }, before.playback.mediaTime);
  assert.deepEqual(duringUpdate, [[2, true], [2, true]]);
  assert.equal(host.state.host, before.host);
  for (const handle of notices) {
    assert.deepEqual(await handle.evaluate(({observer, messages}) => {
      observer.disconnect();
      return messages;
    }), [], "an intentional update must not announce a departure or a new arrival");
    await handle.dispose();
  }
  console.log("PASS slow update released the seat and kept the host without extra teammate notices");
  assert.equal(host.state.activeClip, before.activeClip);
  assert.deepEqual(host.state.clips.map(c => c.id), order);
  assert.equal(host.state.nextClip, order[2]);
  assert.equal(host.admissions, 1);
  assert.equal(host.chunks, chunks);
  assert.equal(await second.page.locator("#player").getAttribute("data-reloaded"), null);
  assert.equal(await page.locator("#groupByDiscovery").getAttribute("aria-checked"), "true");
  assert.equal(await page.locator("#arrangeCompact").getAttribute("aria-pressed"), "true");
  assert(await later.locator(".arr-check").isChecked());
  await showVersions(page, "web-B");
  assert.equal(await page.innerText("#loadedVersion"), "web-B");
  assert.equal(await page.innerText("#roomServiceVersion"), "srv-A");
  assert.match(await page.innerText("#updateOutcome"), /进度已保留/);
  assert.match(await page.innerText("#updateOutcome"), /恢复监听.*开启/);
  await shot(page, "returned");
  await page.click("#versionDialog [data-close]");
  console.log("PASS reader updated to web-B on srv-A with identity, clip, rate, time, pin, checks, compact and grouping retained");
  await page.locator("#autoCut").filter({hasText: "恢复监听"}).click();
  assert.match(await page.innerText("#cutStatus"), /监听已暂停/);
  await page.locator("#cutResume").filter({hasText: "开启 · 排位录像"}).click();
  await page.locator("#cutStatus").filter({hasText: "正在监听"}).waitFor();
  assert.deepEqual(host.state.clips.map(c => c.id), order);
  await page.click("#cutStop");
  await page.click("#cutDialog [data-close]");
  console.log("PASS watch paused through the update and resumed only after confirming the original directory");
  await assertDeferredCut(page, recording("B"), "b/web-B", false);
  const newer = await open("新房主");
  await showVersions(newer.page, "web-B");
  assert.equal(await newer.page.innerText("#roomServiceVersion"), "srv-B");
  await until("relay cache purged", () => host.state.clips.every(c => c.cloudPurged));
  const late = await open("后来加入", invite, pass);
  await showVersions(late.page, "web-B");
  assert.equal(await late.page.innerText("#roomServiceVersion"), "srv-A");
  await until("four on A", () => host.state.members.length === 4);
  await late.page.click("#versionDialog [data-close]");
  await late.page.locator(`.clip-row[data-clip-id="${order[0]}"] .resume-picker`).setInputFiles(recording("B"));
  await late.page.waitForFunction(() => {
    const video = document.getElementById("player");
    return !video.hidden && video.readyState >= 2;
  });
  control("activate", "a");
  await showVersions(late.page, "web-A");
  await late.page.click("#applyUpdate");
  await late.page.waitForFunction(() => !document.querySelector("#applyUpdate").disabled ||
    document.querySelector("#updateOutcome").textContent.includes("重新选择原文件"));
  assert.match(await late.page.textContent("#updateOutcome"), /重新选择原文件/);
  assert(await late.page.isDisabled("#applyUpdate"));
  assert.equal(await late.page.getAttribute('meta[name="review-web"]', "content"), "web-B");
  await late.page.click("#versionDialog [data-close]");
  console.log("PASS rollback did not discard a reselected original available only to the current page");
  control("activate", "b");
  for (const person of [late, second, first, host]) {
    await person.page.click("#leave");
    await person.page.waitForSelector("#name");
  }
  control("drained", "a");
  assert.deepEqual(errors, []);
  console.log("PASS old invitation on A, new room on B, A drain refused before and accepted after exit");
} catch (error) {
  for (const [i, {page}] of clients.entries()) {
    await shot(page, "failure-" + i).catch(() => {});
    console.log(await page.locator("#updateStatus,#updateOutcome,#clipMessages,#notice").allTextContents().catch(() => []));
  }
  console.error(errors);
  throw error;
} finally {
  release.resolve();
  await browser?.close();
  for (const child of programs.reverse()) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    await new Promise(resolve => { child.once("exit", resolve); child.kill("SIGTERM"); });
  }
  await rm(work, {recursive: true, force: true});
}
