import assert from "node:assert/strict";
import {execFileSync, spawn} from "node:child_process";
import {once} from "node:events";
import {copyFile, mkdir, mkdtemp, readFile, rename, rm, stat} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createInterface} from "node:readline";
import {setTimeout as delay} from "node:timers/promises";
import {chromium} from "playwright-core";
import {DEFAULT_STORAGE_KEY} from "../../site/local-helper-client.mjs";
import {observeMedia} from "./observe-media.mjs";

const url = new URL(process.argv[2]);
const live = process.argv.includes("--deployed");
if (live) {
  assert(["https://review.fpslocalcut.top/", "https://112.126.89.38/review/"].includes(url.href));
  assert(process.env.REVIEW_SMOKE_CREATE_KEY && process.env.REVIEW_HELPER_BIN, "Use an authorized test room and isolated helper");
} else assert.equal(url.hostname, "127.0.0.1");
const dir = await mkdtemp(join(tmpdir(), "assistant-transfer-"));
const recordings = join(dir, "Recordings");
const channel = process.env.REVIEW_BROWSER_CHANNEL || "chrome";
const sample = new URL("../../site/demo-apex-clip.mp4", import.meta.url);
const bin = process.env.REVIEW_HELPER_BIN || join(dir, process.platform === "win32" ? "helper.exe" : "helper");
const previousBin = process.env.REVIEW_PREVIOUS_HELPER_BIN;
const options = {channel, reducedMotion: "reduce", viewport: {width: 1366, height: 900}, timeout: 90000};
const cancel = process.argv.includes("--cancel");
const contexts = new Set(), errors = [];
let helper, token, addr = "127.0.0.1:0", host, peer, third, registrations = 0;

let previousVersion;

async function start({restart = false} = {}) {
  const upgrade = previousBin && restart;
  const executable = previousBin && !restart ? previousBin : bin;
  const initialScope = upgrade ? [] : ["-room-auto-cut-dir", recordings];
  helper = spawn(executable, ["-addr", addr, "-strict-addr", "-no-tray", "-print-json",
    "-config", join(dir, "helper.json"), ...initialScope], {stdio: ["ignore", "pipe", "inherit"]});
  const output = createInterface({input: helper.stdout});
  const [line] = await once(output, "line", {signal: AbortSignal.timeout(30000)});
  const startup = JSON.parse(line);
  ({addr, token} = startup);
  if (!previousBin) return;
  const {version, scopes} = await helperStatus("health");
  assert.ok(version && version === startup.version);
  assert.equal(scopes.roomAutoCut.configured, true);
  assert.equal(scopes.roomAutoCut.name, "Recordings");
  if (upgrade) {
    assert.notEqual(version, previousVersion);
    console.log("PASS restored recording folder across helper upgrade", previousVersion, "->", version);
  } else {
    previousVersion = version;
  }
}

async function stop() {
  if (!helper || helper.exitCode !== null || helper.signalCode !== null) return;
  const exited = once(helper, "exit");
  helper.kill(previousBin ? "SIGTERM" : "SIGKILL");
  await exited;
}

async function until(label, condition, timeout = 150000) {
  const start = Date.now();
  while (!await condition()) {
    if (Date.now() - start > timeout) throw Error("Timed out waiting for " + label);
    await delay(150);
  }
}

async function helperStatus(key) {
  const response = await fetch("http://" + addr + "/local-api/" + key, {
    headers: {Origin: url.origin, "X-Helper-Token": token}, signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 200);
  return response.json();
}

async function progress() {
  const {jobs = []} = await helperStatus("room-uploads");
  const status = jobs.map(({state, sent, size, error}) => [state, sent, size, error]);
  const views = [peer, third].map(view => view?.state?.clips.map(c => [
    c.ready.filter(Boolean).length, c.ready.length, ...Object.values(c.progress), !!c.assistantUploading,
  ]));
  console.log("Transfer progress", JSON.stringify({status, views}));
}

async function checkFolderConsent(page) {
  assert(!live);
  await page.click("#network");
  await page.click("#pauseUpload");
  await page.click("#networkDialog [data-close]");
  await page.locator("#clipPicker").setInputFiles({name: "网页上传.mp4", mimeType: "video/mp4", buffer: await readFile(sample)});
  await until("paused browser upload", () => host.state?.clips.some(clip => !clip.autoCut && clip.ready.includes(false)));
  await page.click("#localHelperToggle");
  await page.click("#localCuts summary");
  await page.click("#localCutToggle");
  await page.locator("#localCutSummary").filter({hasText: "正在监听"}).waitFor();
  await capture(page, "local-with-web-upload");
  const localHint = await page.innerText("#localCutStatus");
  const webHint = await page.isVisible("#assistantStatus") ? await page.innerText("#assistantStatus") : "";
  console.log("Browser-only upload with private cuts", {localHint, webHint});
  await page.click("#localCutToggle");
  await page.locator("#localCutSummary").filter({hasText: "未开启"}).waitFor();
  await page.keyboard.press("Escape");
  await page.click("#autoCut");
  await page.locator("#cutResume").filter({hasText: "Recordings"}).waitFor();
  await page.click("#cutResume");
  await page.locator("#cutStatus").filter({hasText: "正在监听"}).waitFor();
  await rename(recordings, join(dir, "Archive"));
  await mkdir(recordings);
  await page.locator("#cutStatus").filter({hasText: "目录已更改"}).waitFor({timeout: 30000});
  assert(await page.isVisible("#cutPick"), "a replaced folder must stop the watcher and make the picker available");
  assert(await page.isHidden("#cutResume"));
  await until("old watch released", async () => !(await helperStatus("offline-cuts")).roomWatching);
  console.log("PASS replacement at the original path stops the room watcher and lets the user reselect");
  await page.reload({waitUntil: "domcontentloaded"});
  await page.locator("#addClips:enabled").waitFor();
  // With no saved helper-backed source, opening Auto Cut is the pairing gesture.
  await page.click("#autoCut");
  await page.waitForSelector('#localHelperToggle[data-helper-state="connected"]');
  await page.locator("#cutResume").filter({hasText: "Recordings"}).waitFor();
  // A second client picks a different folder with the same displayed name.
  const other = join(dir, "Private", "Recordings");
  await mkdir(other, {recursive: true});
  const change = await fetch("http://" + addr + "/local-api/scopes/room-auto-cut", {
    headers: {Origin: url.origin, "X-Helper-Token": token, "Content-Type": "application/json"},
    method: "POST", body: JSON.stringify({path: other}),
  });
  assert.equal(change.status, 200);
  await page.click("#cutResume");
  await page.locator("#cutStatus").filter({hasText: /目录已更改|正在监听/}).waitFor({timeout: 30000});
  const status = await page.innerText("#cutStatus");
  console.log("Old handle after private folder selection", status);
  assert.match(status, /目录已更改/);
  assert(await page.isHidden("#cutResume"));
  assert(await page.isVisible("#cutPick"));
  assert.equal((await helperStatus("offline-cuts")).roomWatching, false);
  assert.doesNotMatch(localHint, /可以关闭/);
  assert.match(webHint, /网页上传已暂停.*恢复.*保持/);
  assert.equal(registrations, 1);
  console.log("PASS stale room consent refused, browser-only upload warning shown alongside private cuts");
}

async function localCuts() {
  const fixture = name => new URL("../../tests/fixtures/recordings-v1/" + name + ".mp4", import.meta.url);
  const query = () => helperStatus("offline-cuts");
  const watch = async (name, expected) => {
    let job;
    await until("local " + name, async () => {
      job = (await query()).jobs?.find(row => row.name === name);
      if (["failed", "pending", "review"].includes(job?.status)) throw Error(job.status + " " + job.error);
      return job?.status === expected;
    }, 210000);
    return job;
  };
  await copyFile(fixture("B"), join(recordings, "开始前.mp4"));
  assert.equal((await query()).enabled, false);
  host = await open("owner", url.href);
  const {page} = host;
  await page.waitForSelector('#localHelperToggle[data-helper-state="connected"]');
  await page.click("#localHelperToggle");
  await page.click("#localCuts summary");
  await page.locator("#localCutFolder").filter({hasText: "Recordings"}).waitFor();
  assert.match(await page.innerText("#localCutSummary"), /未开启/);
  assert.match(await page.innerText("#localCutStatus"), /关掉复盘页也能剪/);
  await capture(page, "local-start");
  await page.click("#localCutToggle");
  await page.locator("#localCutSummary").filter({hasText: "正在监听"}).waitFor();
  await page.keyboard.press("Escape");
  await page.click("#autoCut");
  await page.click("#cutResume");
  await page.locator("#cutStatus").filter({hasText: "停止本机剪辑"}).waitFor();
  assert.equal(host.state.clips.length, 0);
  assert.equal((await query()).enabled, true);
  await host.context.close();
  console.log("PASS opt-in in room, no concurrent room sharing, entire browser closed");
  await copyFile(fixture("B"), join(recordings, "第一场.mp4"));
  const job = await watch("第一场.mp4", "done");
  assert.equal((await query()).jobs.length, 1);
  assert.equal(job.count, 1);
  const output = join(recordings, "ApexLocalCut", job.output);
  const manifest = JSON.parse(await readFile(join(output, "manifest.json"), "utf8"));
  assert.equal(manifest.time.id, job.id);
  assert.equal(manifest.source, job.name);
  assert.equal(manifest.clips.length, job.count);
  for (const clip of manifest.clips) {
    assert.ok(clip.saved && !clip.verificationError && clip.bytes > 0);
    assert.equal((await stat(join(output, clip.name))).size, clip.bytes);
  }
  assert.equal(registrations, 0);
  assert.deepEqual((await helperStatus("room-uploads")).jobs || [], []);
  console.log("PASS only the new recording cut and verified with no room or upload task");
  await stop();
  await copyFile(fixture("C"), join(recordings, "第二场.mp4"));
  await start({restart: true});
  await watch("第二场.mp4", "empty");
  assert.equal((await query()).jobs.length, 2);
  assert.equal((await query()).jobs[0].id, job.id);
  console.log("PASS restart caught up exactly once, no duplicate output");

  host = await open("owner");
  await host.page.waitForSelector('#localHelperToggle[data-helper-state="connected"]');
  await host.page.click("#localCuts summary");
  await host.page.waitForSelector('#localCutJobs [data-state="done"]');
  await host.page.waitForSelector('#localCutJobs [data-state="empty"]');
  await capture(host.page, "local-result");
  await host.page.setViewportSize({width: 390, height: 820});
  await capture(host.page, "local-narrow");
  await host.page.click("#localCutToggle");
  await until("stopped local cuts", async () => !(await query()).enabled);
  await copyFile(fixture("B"), join(recordings, "停用后.mp4"));
  await delay(5000);
  assert.equal((await query()).jobs.length, 2);
  assert.equal(registrations, 0);
  console.log("PASS local jobs visible in lobby, stopped without rejoining, new recordings ignored");
}

async function open(id, target, pass) {
  if (target) assert.equal(new URL(target).origin, url.origin);
  const context = await chromium.launchPersistentContext(join(dir, id), options);
  if (live && id === "owner") await context.grantPermissions(["local-network-access"], {origin: url.origin});
  contexts.add(context);
  context.on("close", () => contexts.delete(context));
  const page = context.pages()[0], view = {context, page};
  page.setDefaultTimeout(90000);
  page.on("pageerror", error => errors.push(error.message));
  page.on("websocket", socket => socket.on("framereceived", ({payload}) => {
    view.state = observeMedia(view.state, JSON.parse(payload.toString()));
  }));
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (request.method() === "POST" && /^\/api\/rooms\/[^/]+\/clips$/.test(path)) registrations++;
  });
  page.on("response", async reply => {
    if (reply.request().method() !== "POST" || !new URL(reply.url()).pathname.startsWith("/local-api/room-uploads/")) return;
    const job = await reply.json().catch(() => null);
    console.log("Task control", reply.request().postDataJSON().action, reply.status(), job?.state);
  });
  await page.route("**/local-api/**", route => new URL(route.request().url()).host === addr ? route.continue() : route.abort());
  if (id === "owner") await page.addInitScript(({key, origin, site}) => {
    if (location.origin === site && !localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({origin, everConnected: true}));
  }, {key: DEFAULT_STORAGE_KEY, origin: "http://" + addr, site: url.origin});
  const config = Promise.withResolvers();
  if (!target) await page.route("**/api/config", async route => {
    await config.promise;
    await route.continue();
  }, {times: 1});
  await page.goto(target || url.href, {waitUntil: "domcontentloaded"});
  assert.equal(new URL(page.url()).origin, url.origin);
  if (!target) {
    try {
      await page.click("#localHelperToggle");
      await page.waitForSelector("#localHelperDialog[open]");
    } finally {
      config.resolve();
    }
    await page.waitForSelector("#entry:visible");
    assert(await page.isVisible("#localHelperDialog"), "loading the lobby must leave desktop controls open");
    for (const selector of ["#home", "#createTab"]) {
      assert.equal(new URL(await page.getAttribute(selector, "href"), url).pathname, url.pathname);
    }
    console.log("PASS desktop tasks stay open when lobby settings arrive late");
    return view;
  }
  await page.fill("#name", id);
  if (pass) await page.fill("#pass", pass);
  else if (live) await page.fill("#key", process.env.REVIEW_SMOKE_CREATE_KEY);
  await page.setChecked("#directEnabled", process.argv.includes("--direct"));
  await page.click("#submit");
  await page.waitForSelector("#room:visible, #entryError:visible");
  assert.equal(await page.isVisible("#entryError"), false, await page.textContent("#entryError"));
  return view;
}

async function capture(page, name) {
  if (!process.env.REVIEW_HANDOFF_EVIDENCE) return;
  const dialog = page.locator("dialog[open]").last();
  if (!await dialog.isVisible() && name === "failure") {
    return page.screenshot({path: join(process.env.REVIEW_HANDOFF_EVIDENCE, name + ".png"),
      mask: [page.locator("#key,#pass,#invite,#sharePass")]});
  }
  await dialog.screenshot({path: join(process.env.REVIEW_HANDOFF_EVIDENCE, name + ".png"),
    mask: [page.locator("#key,#pass,#invite,#sharePass")]});
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1), "no horizontal overflow");
}

function complete(view, count = 3) {
  // Relay chunks are removed once everybody has their own copy.
  return view.state?.clips.length === count && view.state.clips.every(c =>
    !c.assistantUploading && view.state.members.every(m => c.progress[m.id] === 1));
}

async function run() {
  if (previousBin) assert(!cancel && !process.argv.includes("--privacy"), "Use an upload or --offline run to exercise upgrade");
  await mkdir(recordings);
  if (!process.env.REVIEW_HELPER_BIN) execFileSync("go", ["build", "-o", bin, "./cmd/apex-local-helper"], {
    cwd: new URL("../../local-helper/", import.meta.url),
  });
  await start();
  if (process.argv.includes("--offline")) return localCuts();
  host = await open("owner", url.href);
  const {page} = host;
  await page.waitForSelector('#localHelperToggle[data-helper-state="connected"]');
  if (process.argv.includes("--privacy")) return checkFolderConsent(page);
  await page.click("#inviteButton");
  const invite = await page.inputValue("#invite"), pass = await page.inputValue("#sharePass");
  await page.click("#inviteDialog [data-close]");
  peer = await open("first", invite, pass);
  third = await open("second", invite, pass);
  await until("three independent browsers", () => host.state?.members.length === 3);
  console.log("PASS three players in separate browser processes");
  await peer.page.click("#network");
  await peer.page.click("#openBrowserCache");
  await peer.page.waitForSelector("#cacheDialog #browserCacheClear");
  await peer.page.keyboard.press("Escape");
  await peer.page.keyboard.press("Escape");
  console.log("PASS browser cache reachable without connecting a helper");
  await page.click("#autoCut");
  await page.click("#cutResume");
  await page.locator("#cutStatus").filter({hasText: "正在监听"}).waitFor();
  await page.click("#cutDialog [data-close]");
  await copyFile(sample, join(recordings, "第一局.mp4"));
  await until("first clip received", () => [host, peer, third].every(view => complete(view, 1)));
  console.log("PASS first recording ready for both teammates");
  for (const viewer of [peer, third]) {
    await viewer.page.waitForFunction(() => document.querySelector("#player").readyState >= 2);
    await viewer.page.locator("#player").evaluate(video => {
      video.addEventListener("loadstart", () => video.dataset.reloads = "true");
    });
  }
  await page.click("#network");
  await page.click("#pauseUpload");
  await page.click("#rateLimits summary");
  await page.selectOption("#uploadRatePreset", "custom");
  await page.fill("#uploadRateCustom", "0.25");
  await page.locator("#uploadRateCustom").blur();
  await page.click("#networkDialog [data-close]");
  for (const name of ["第二局", "第三局"]) {
    await copyFile(sample, join(recordings, name + ".mp4"));
    await until("saved " + name, () => host.state.clips.some(c => c.name.startsWith(name) && c.hasSource));
  }
  assert.equal(host.state.clips.length, 3);
  assert.equal(registrations, 3);
  console.log("PASS three recordings saved and registered exactly once");
  const initial = host.state.clips.map(c => [c.id, c.uploader, c.name, c.autoCut]);
  const active = host.state.activeClip;
  await page.click("#network");
  await page.click("#openUploads");
  await page.locator("#assistantTarget").filter({hasText: "2 段"}).waitFor();
  assert.equal(await page.locator("#assistantFiles li").count(), 2);
  assert.ok(host.state.clips.every(c => !c.assistantUploading));
  await capture(page, "confirm");
  await page.click("#assistantConfirm");
  await until("helper owns both pending rows", () => host.state.clips.filter(c => c.assistantUploading).length === 2);
  await page.locator("#assistantStatus").filter({hasText: "可以关闭"}).waitFor();
  assert.match(await page.innerText("#assistantStatus"), /新录像不会自动分享到房间/);
  assert.equal(await page.locator('#assistantJobs [data-state="paused"]').count(), 2);
  await capture(page, "paused");
  await page.setViewportSize({width: 390, height: 820});
  await capture(page, "paused-narrow");
  await page.setViewportSize(options.viewport);
  console.log("PASS one ready clip skipped, two paused jobs safely transferred");
  if (cancel) {
    if (process.argv.includes("--disconnect")) {
      await page.click("#localHelperDisconnect");
      await page.waitForSelector("#localHelperDialog", {state: "hidden"});
    } else await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await page.click("#leave");
    await page.click("#leaveCancelUploads");
    await until("cancelled with recoverable rows", () => peer.state.members.length === 2 &&
      peer.state.clips.filter(c => c.recoverable && !c.assistantUploading).length === 2);
    console.log("PASS explicit cancellation leaves both rows recoverable");
    return;
  }

  await host.context.close();
  await until("seat released with active uploads", () => peer.state.members.length === 2 &&
    peer.state.clips.filter(c => c.assistantUploading).length === 2);
  await stop();
  await start({restart: true});

  const lobby = await open("owner");
  host = lobby;
  const tasks = lobby.page.locator('#assistantJobs [data-state="paused"]');
  await tasks.nth(1).waitFor();
  assert.equal(peer.state.members.length, 2);
  console.log("PASS restarted helper kept both tasks paused without joining a room");
  for (const remaining of [1, 0]) {
    await tasks.first().getByText("继续", {exact: true}).click();
    await lobby.page.waitForFunction(n => document.querySelectorAll('#assistantJobs [data-state="paused"]').length === n ||
      !document.querySelector("#assistantIssue").hidden, remaining, {timeout: 20000});
    assert.equal(await tasks.count(), remaining, await lobby.page.textContent("#assistantIssue"));
  }
  await lobby.context.close();
  assert.ok(!complete(peer), "the helper still had work after browser exit");
  const monitor = setInterval(() => progress().catch(() => {}), 10000);
  try {
    await until("both teammates have every clip", () => complete(peer) && complete(third), 150000);
    await progress();
  } finally {
    clearInterval(monitor);
  }
  for (const viewer of [peer, third]) {
    assert.deepEqual(viewer.state.clips.map(c => [c.id, c.uploader, c.name, c.autoCut]), initial);
    assert.equal(viewer.state.activeClip, active);
    assert.equal(await viewer.page.getAttribute("#player", "data-reloads"), null);
    assert.equal(viewer.state.members.length, 2);
    assert.ok(viewer.state.clips.every(clip => !clip.assistantUploading));
  }
  console.log("PASS helper restarted, both peers received 3/3 without a playback reload or a phantom seat");
  for (const [id] of initial) {
    await peer.page.locator(`.clip-row[data-clip-id="${id}"] .clip-select`).click();
    for (const view of [peer, third]) {
      await until("active clip", () => view.state.activeClip === id);
      await view.page.waitForFunction(() => document.querySelector("#player").readyState >= 2 &&
        document.querySelector("#player").videoWidth > 0);
    }
  }
  host = await open("owner", invite, pass);
  await until("third member back", () => peer.state.members.length === 3 && host.state?.clips.length === 3);
  assert.equal(registrations, 3);
  assert.deepEqual(host.state.clips.map(clip => clip.id), initial.map(row => row[0]));
  console.log("PASS original clip IDs, authors and cut ranges kept after return, only three registrations");
}

try {
  await run();
  assert.deepEqual(errors, []);
} catch (error) {
  await progress().catch(() => {});
  if (host && !host.page.isClosed()) {
    await capture(host.page, "failure").catch(() => {});
    const hints = await host.page.locator("#assistantStatus,#assistantIssue,#cutStatus,#cutTasks,#assistantJobs,#assistantTarget,#localCutStatus,#localCutError,#localCutSummary")
      .allTextContents().catch(() => []);
    if (!live) console.error("UI", hints, errors);
  }
  if (live) throw Error("Deployed transfer check failed at " + error.stack?.split("\n").find(line => line.includes("assistant-upload-smoke.mjs:")));
  throw error;
} finally {
  if (live) {
    for (const view of [host, peer, third]) {
      if (!view || view.page.isClosed()) continue;
      if (await view.page.isVisible("#leave")) await view.page.click("#leave", {timeout: 3000}).catch(() => {});
    }
  }
  await Promise.allSettled([...contexts].map(context => context.close()));
  await stop();
  await rm(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 300});
}
