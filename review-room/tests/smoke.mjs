import {observeMedia} from "./observe-media.mjs";
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const [base, fixture = fileURLToPath(new URL("../../site/demo-apex-clip.mp4", import.meta.url))] = process.argv.slice(2);
if (!base) throw new Error("Usage: node review-room/tests/smoke.mjs http://localhost:8080 [site/demo-apex-clip.mp4]");
const edgeEndpoint = process.env.REVIEW_SMOKE_EDGE_CDP?.trim();
const timeoutMs = Number(process.env.REVIEW_SMOKE_TIMEOUT_MS || 30000);
assert(Number.isSafeInteger(timeoutMs) && timeoutMs > 0, "REVIEW_SMOKE_TIMEOUT_MS must be a positive integer");
const {size} = await stat(fixture);
assert(size > 4 * 1024 * 1024 && size <= 64 * 1024 * 1024,
  "Use a short video between 4 and 64 MiB so at least two chunks can overlap");
const original = await readFile(fixture);
const hash = data => createHash("sha256").update(data).digest("hex");

function observe(page) {
  const observed = { state: null, gets: [], errors: [], sockets: [], steps: 0 };
  page.on("pageerror", error => observed.errors.push(error.message));
  page.on("request", request => {
    if (/\/chunks\/\d+$/.test(request.url()) && request.method() === "GET") observed.gets.push(request.url());
  });
  page.on("websocket", socket => {
    observed.sockets.push(socket.url());
    socket.on("framesent", ({payload}) => {
      if (JSON.parse(payload.toString()).type === "step") observed.steps++;
    });
    socket.on("framereceived", ({payload}) => {
      const frame = JSON.parse(payload.toString());
      observed.state = observeMedia(observed.state, frame);
    });
  });
  return observed;
}

async function until(label, predicate) {
  const deadline = Date.now() + timeoutMs;
  do {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 60));
  } while (Date.now() < deadline);
  throw new Error("Timed out: " + label);
}

async function stage(page, name, pass = "") {
  // This suite exercises the relay pipeline, including partial PUT/GET recovery.
  await page.locator("#directEnabled").uncheck();
  await page.locator("#name").fill(name);
  if (pass) await page.locator("#pass").fill(pass);
  else if (process.env.REVIEW_SMOKE_CREATE_KEY) await page.locator("#key").fill(process.env.REVIEW_SMOKE_CREATE_KEY);
  await page.locator("#submit").click();
  await page.locator("#room").waitFor({state: "visible"});
}

const pin = process.env.REVIEW_SMOKE_TLS_SPKI;
const browser = await chromium.launch({
  channel: "chrome",
  args: pin ? ["--ignore-certificate-errors-spki-list=" + pin] : [],
});
let host, guest, edge;
let resumeUpload = () => {};
try {
  const hostContext = await browser.newContext({viewport: {width: 1440, height: 900}});
  if (edgeEndpoint) {
    edge = await chromium.connectOverCDP(edgeEndpoint, {noDefaults: true, timeout: timeoutMs});
  }
  const guestContext = edge ? edge.contexts()[0] : await browser.newContext({viewport: {width: 1100, height: 820}});
  assert(guestContext, "Edge must have an existing browser context");
  host = await hostContext.newPage();
  guest = await guestContext.newPage();
  for (const page of [host, guest]) page.setDefaultTimeout(timeoutMs);
  const h = observe(host);
  const g = observe(guest);
  if (process.env.REVIEW_SMOKE_ROOMS === "1") {
    assert.equal(new URL(base).hostname, "127.0.0.1");
    await checkRoomRotation(hostContext, guestContext);
  }
  await host.goto(base);
  await stage(host, "Host");
  const cleared = async () => !await host.locator("#invite").inputValue() && !await host.locator("#sharePass").inputValue();
  assert(await cleared(), "Invitation must stay hidden until requested");
  await host.locator("#inviteButton").click();
  await host.locator("#inviteDialog").waitFor();
  const invite = await host.locator("#invite").inputValue();
  const pass = await host.locator("#sharePass").inputValue();
  assert(invite && pass, "Invitation must contain a link and a passphrase");
  await host.locator("#inviteDialog [data-close]").click();
  await until("invitation values clear after closing the dialog", cleared);
  await guest.goto(invite);
  await stage(guest, "Guest", pass);
  await until("both online", () => h.state?.members.filter(member => member.online).length === 2);
  assert.equal(new URL(g.sockets[0]).protocol, new URL(base).protocol === "https:" ? "wss:" : "ws:");
  assert(await guest.evaluate(() => isSecureContext && !!navigator.storage?.getDirectory));
  await host.locator("#roster").click();
  await host.locator("#memberDialog").waitFor();
  const members = await host.locator("#members li").allTextContents();
  assert.equal(members.length, 2);
  assert(members.some(name => name.includes("Host")) && members.some(name => name.includes("Guest")));
  await host.locator("#memberDialog [data-close]").click();
  console.log("PASS private invitation, member dialog, WebSocket and native OPFS with", edge ? "Chrome and Edge" : "two Chrome contexts");

  await host.locator("#clipPicker").setInputFiles({
    name: "unplayable.mp4", mimeType: "video/mp4", buffer: Buffer.from("not video"),
  });
  await until("unsupported media fails locally", async () =>
    /无法解码|未找到可播放/.test(await host.locator("#clipMessages").textContent()));
  assert.equal(h.state.clips.length, 0);

  // Hold one PUT before it reaches Go so a guest chunk GET proves the pipeline overlaps.
  const paused = new Promise(resolve => { resumeUpload = resolve; });
  const last = Math.ceil(original.length / (4 * 1024 * 1024)) - 1;
  await host.route("**/chunks/*", async route => {
    if (route.request().method() === "PUT" && route.request().url().endsWith("/" + last)) await paused;
    await route.continue();
  });
  await host.locator("#clipPicker").setInputFiles(fixture);
  await until("guest starts downloading before upload completes", () =>
    g.gets.length && h.state?.clips[0]?.ready.some(chunk => !chunk));
  assert.equal(h.gets.length, 0, "Uploader uses its local original");
  await host.locator("#forcePlay").click();
  await until("host force-plays before guest completes", async () =>
    !(await host.locator("#player").evaluate(video => video.paused)) &&
    (await guest.locator("#player").evaluate(video => video.videoWidth === 0)));
  await host.locator("#playbackRate").selectOption("0.25");
  await until("host slows playback while the guest awaits media", () => h.state?.playback?.playbackRate === 0.25);
  resumeUpload();
  await until("both local players loaded", async () =>
    (await host.locator("#player").evaluate(video => video.readyState >= 2 && video.videoWidth > 0)) &&
    (await guest.locator("#player").evaluate(video => video.readyState >= 2 && video.videoWidth > 0)));
  await until("guest catches up to forced playback without interaction", async () => {
    const [first, second] = await Promise.all([host, guest].map(page =>
      page.locator("#player").evaluate(video => ({paused: video.paused, time: video.currentTime}))));
    return !second.paused && Math.abs(second.time - first.time) < 0.45;
  });
  console.log("PASS forced playback starts before full readiness and the guest catches up automatically");
  await host.locator("#playToggle").click();
  await until("pause after forced playback", () => g.state?.playback?.state === "paused");
  const bytes = await guest.locator("#player").evaluate(async video => {
    const buffer = await (await fetch(video.currentSrc)).arrayBuffer();
    return [...new Uint8Array(await crypto.subtle.digest("SHA-256", buffer))]
      .map(byte => byte.toString(16).padStart(2, "0")).join("");
  });
  assert.equal(bytes, hash(original));
  console.log("PASS overlapping upload/download, uploader skips GET, guest OPFS bytes match original SHA-256");
  await host.locator("#playbackRate").selectOption("1");
  await until("host resets playback rate", () => h.state?.playback?.playbackRate === 1);
  for (const page of [host, guest]) {
    assert(await page.locator(".review-sidebar").isVisible());
    await page.locator("#queueToggle").click();
    assert(await page.locator(".review-sidebar").isHidden());
    await page.locator("#queueToggle").click();
    await page.locator(".review-sidebar").waitFor();
  }
  await checkViewingControls(host, h);
  await checkPlaybackAndDrawing(host, guest, g);
  await checkResume(host, guest, h, g);
  await checkLiveReconnect(host, g);
  if (process.env.REVIEW_SMOKE_ROOMS === "1") {
    await checkSuccessionAndDelete(host, guest, g);
    await checkReentry(guest);
  }
  assert.deepEqual(h.errors, [], "Host page errors");
  assert.deepEqual(g.errors, [], "Guest page errors");
} finally {
  resumeUpload();
  const results = await Promise.allSettled([leave(guest), leave(host)]);
  // CDP close disconnects Playwright. Never close the existing Edge context.
  await Promise.all([edge?.close(), browser.close()]);
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
  }
}

async function leave(page) {
  if (!page || page.isClosed()) return;
  try {
    if (!await page.locator("#room").isVisible()) return;
    if (await page.locator("dialog[open]").count()) await page.keyboard.press("Escape");
    if (await page.evaluate(() => !!document.fullscreenElement)) await page.locator("#fullscreen").click();
    if (await page.locator("body.theater").count()) await page.locator("#theater").click();
    await page.locator("#leave").click();
    await page.locator("#entry").waitFor();
  } finally {
    await page.close();
  }
}

async function checkViewingControls(page, observed) {
  const steps = observed.steps;
  const volume = page.locator("#localVolume");
  const initial = Number(await volume.inputValue());
  await volume.press("ArrowLeft");
  assert(Number(await volume.inputValue()) < initial, "Focused range handles arrow keys");
  await volume.press("ArrowRight");
  await volume.press("t");
  assert.equal(await page.locator("body.theater").count(), 0);

  await page.locator("#shortcuts").click();
  await page.locator("#shortcutDialog").waitFor();
  assert(await page.locator("#keys").innerText());
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("t");
  assert.equal(await page.locator("body.theater").count(), 0);
  await page.keyboard.press("Escape");
  await page.locator("#shortcutDialog").waitFor({state: "hidden"});
  assert.equal(observed.steps, steps, "Range and dialog keys must not send a frame step");

  const time = await page.locator("#player").evaluate(v => v.currentTime);
  await page.locator("#analysisToggle").click();
  await page.locator("#filmstrip canvas").nth(13).waitFor();
  assert.match(await page.locator("#frameNumber").innerText(), /第 \d+ 帧/);
  const alpha = await page.locator("#filmstrip canvas").evaluateAll(frames =>
    frames.map(c => c.getContext("2d").getImageData(80, 45, 1, 1).data[3]));
  assert.deepEqual(alpha, Array(14).fill(255));
  assert.equal(await page.locator("#player").evaluate(v => v.currentTime), time);
  await page.locator('#quickRates button[value="0.5"]').click();
  await until("shared analysis rate", () => observed.state.playback.playbackRate === 0.5);
  await page.locator('#quickRates button[value="1"]').click();
  await until("restore shared rate", () => observed.state.playback.playbackRate === 1);
  const seek = page.locator("#playbackSeek");
  const beforeHover = observed.state.playback.version;
  await seek.hover();
  await page.locator("#seekHint").waitFor();
  assert.match(await page.locator("#seekHint").textContent(), /^\d+:\d{2}\.\d{3}$/);
  assert.equal(observed.state.playback.version, beforeHover);
  assert.equal(await page.locator("#player").evaluate(v => v.currentTime), time);
  await page.mouse.move(5, 5);
  await page.locator("#seekHint").waitFor({state: "hidden"});
  await seek.press("Home");
  const atFrame = frame => until("frame label and player at " + frame, async () =>
    await page.locator("#frameNumber").textContent() === "第 " + frame + " 帧" &&
    await page.locator("#player").evaluate((v, time) => !v.seeking && Math.abs(v.currentTime - time) < .001, (frame-1)/30));
  await atFrame(1);
  for (const [button, frame] of [["stepForward",2], ["stepForward",3], ["stepForward",4],
    ["stepBack",3], ["stepBack",2], ["stepBack",1]]) {
    await page.locator("#" + button).click();
    await atFrame(frame);
    assert.match(await page.locator("#playbackTime").textContent(), /^\d+:\d{2}\.\d{3} \/ /);
  }
  console.log("PASS 30 fps frame labels and decoded position 1-2-3-4-3-2-1");
  await page.locator("#analysisToggle").click();
  assert.equal(await page.locator("#filmstrip canvas").count(), 0);
  console.log("PASS collapsible queue, 14 local filmstrip frames, stable playback position and synchronized quick rates");
  await page.locator("body").click({position: {x: 3, y: 3}});
  await page.keyboard.press("t");
  await page.locator("body.theater").waitFor();
  assert(await page.locator(".review-sidebar").isHidden());
  await page.keyboard.press("Escape");
  await page.locator(".review-sidebar").waitFor();
  await page.keyboard.press("f");
  await page.waitForFunction(() => document.fullscreenElement?.id === "cinema");
  await page.locator("#fullscreen").click();
  await page.waitForFunction(() => !document.fullscreenElement);
  console.log("PASS focused input and dialog key handling, theater and fullscreen entry and exit");
}

async function checkPlaybackAndDrawing(host, guest, g) {
  const playback = () => g.state?.playback;
  const playerState = page => page.locator("#player").evaluate(video => ({
    paused: video.paused,
    seeking: video.seeking,
    time: video.currentTime,
    rate: video.playbackRate,
    volume: video.volume,
    muted: video.muted,
  }));
  await until("both members media ready", () => Object.values(g.state?.clips[0]?.progress ?? {}).filter(x => x === 1).length === 2);
  for (const page of [host, guest]) {
    await page.locator(".clip-row.is-active .clip-preview").waitFor();
    assert.match(await page.locator("#frameStepHint").innerText(), /\b30\s*fps\b/i);
  }
  assert(Math.abs(g.state.clips[0].frameRate - 30) < 0.001, "Use the 30 fps site/demo-apex-clip.mp4 fixture");
  await guest.locator("#playToggle").click();
  await until("both players start from guest control", async () =>
    !(await playerState(host)).paused && !(await playerState(guest)).paused);
  await host.locator("#localMute").click();
  assert.equal((await playerState(host)).muted, true);
  assert.equal((await playerState(guest)).muted, false);
  await host.locator("#playbackRate").selectOption("0.25");
  await until("0.25x reaches both players", async () => playback()?.playbackRate === 0.25 &&
    Math.abs((await playerState(host)).rate - 0.25) < 0.02 &&
    Math.abs((await playerState(guest)).rate - 0.25) < 0.02);
  await host.locator("#playToggle").click();
  await until("both players pause", async () => playback()?.state === "paused" &&
    (await playerState(host)).paused && (await playerState(guest)).paused);
  async function step(direction, action) {
    const expected = playback().mediaTime + direction / 30;
    await action();
    await until("authoritative frame step of 1/30s", () => Math.abs(playback().mediaTime - expected) < 0.001);
    await until("both players settle on the selected frame", async () => {
      const players = await Promise.all([host, guest].map(playerState));
      return players.every(player => player.paused && !player.seeking && Math.abs(player.time - expected) < 0.001);
    });
  }
  await guest.locator("body").click({position: {x: 3, y: 3}});
  await step(1, () => guest.keyboard.press("ArrowRight"));
  await step(-1, () => guest.keyboard.press("ArrowLeft"));
  await step(1, () => host.locator("#stepForward").click());
  await step(-1, () => guest.locator("#stepBack").click());
  console.log("PASS thumbnails, shared play/pause and 0.25x, 30 fps keyboard and button steps within 1 ms on both players");

  // Exercise different render shapes with actual pillarboxing on the guest.
  const wideStage = () => guest.locator("#videoStage").evaluate(stage => {
    stage.style.flex = "none";
    stage.style.aspectRatio = "21 / 9";
    const box = stage.getBoundingClientRect();
    return Math.abs(box.width / box.height - 21 / 9) < 0.01;
  });
  assert(await wideStage(), "Guest uses a 21:9 video stage");
  await host.locator("#brushToggle").click();
  const content = page => page.locator("#player").evaluate(video => {
    const box = video.getBoundingClientRect();
    const scale = Math.min(box.width / video.videoWidth, box.height / video.videoHeight);
    const width = video.videoWidth * scale, height = video.videoHeight * scale;
    return {x: box.x + (box.width - width) / 2, y: box.y + (box.height - height) / 2, width, height};
  });
  const bounds = await content(host);
  assert(bounds?.width && bounds.height, "Video content is visible");
  await host.mouse.move(bounds.x + bounds.width * 0.23, bounds.y + bounds.height * 0.32);
  await host.mouse.down();
  await host.mouse.move(bounds.x + bounds.width * 0.43, bounds.y + bounds.height * 0.52, {steps: 8});
  await host.mouse.up();
  const paintedAt = async page => {
    const frame = await content(page);
    return page.locator("#brushCanvas").evaluate((canvas, {x, y}) => {
      const box = canvas.getBoundingClientRect();
      if (!box.width || !box.height || !canvas.width || !canvas.height) return false;
      const px = Math.round((x - box.x) * canvas.width / box.width);
      const py = Math.round((y - box.y) * canvas.height / box.height);
      const pixels = canvas.getContext("2d").getImageData(px - 3, py - 3, 7, 7).data;
      return pixels.some((component, index) => index % 4 === 3 && component > 0);
    }, {x: frame.x + frame.width * 0.33, y: frame.y + frame.height * 0.42});
  };
  await until("guest receives a stroke at the same normalized video pixel", () => paintedAt(guest));

  await host.locator("#brushClear").click();
  await host.locator("#clearDialog").waitFor();
  await host.keyboard.press("Escape");
  await host.locator("#clearDialog").waitFor({state:"hidden"});
  assert(await paintedAt(guest), "Cancelling clear must retain the shared drawing");
  const member = g.state.members.find(item => item.name === "Guest");
  const downloads = g.gets.length;
  g.state = null;
  await guest.reload();
  await until("same guest reconnects and reopens cached file", async () =>
    g.state?.members.some(item => item.id === member.id && item.online) &&
    guest.locator("#player").evaluate(video => video.videoWidth > 0 && video.readyState >= 2));
  assert.equal(g.gets.length, downloads, "Refreshing the guest reuses complete OPFS cache");
  assert(await wideStage(), "Guest restores the 21:9 test layout after reload");
  await until("paused stroke survives refresh", () => paintedAt(guest));
  await host.locator("#playToggle").click();
  await until("playback clears the stroke", async () => !(await paintedAt(guest)));
  console.log("PASS paused annotations sync across resolutions, refresh preserves identity/cache/stroke, play clears canvas");
}

async function checkResume(host, guest, h, g) {
  const name = "resume-smoke.mp4";
  const upload = data => ({name, mimeType: "video/mp4", buffer: data});
  const member = state => state.members.find(item => item.name === "Guest");
  const resumeClip = observed => observed.state?.clips.find(clip => clip.name === name);
  const last = Math.ceil(original.length / (4 * 1024 * 1024)) - 1;
  const indexOf = url => Number(url.split("/").at(-1));
  let abortTail;
  const holdTail = new Promise(resolve => { abortTail = resolve; });

  await host.unroute("**/chunks/*");
  await host.route("**/chunks/*", async route => {
    if (route.request().method() === "PUT" && indexOf(route.request().url()) === last) {
      await holdTail;
      await route.abort().catch(() => {});
    } else await route.continue();
  });
  try {
    await host.locator("#clipPicker").setInputFiles(upload(original));
    const guestId = member(g.state).id;
    const fraction = last * 4 * 1024 * 1024 / original.length;
    await until("guest commits all available parts of second clip", () =>
      Math.abs((resumeClip(g)?.progress?.[guestId] ?? 0) - fraction) < 1e-8);
    const id = resumeClip(g).id;
    const cacheGets = g.gets.filter(url => url.includes(`/clips/${id}/`)).length;
    g.state = null;
    await guest.reload();
    await until("guest restores partial OPFS bitmap", () =>
      Math.abs((resumeClip(g)?.progress?.[guestId] ?? 0) - fraction) < 1e-8);
    assert.equal(g.gets.filter(url => url.includes(`/clips/${id}/`)).length, cacheGets,
      "Already committed OPFS chunks should not be fetched after reload");

    const uploaderId = h.state.host;
    const completeId = h.state.clips[0].id;
    abortTail();
    h.state = null;
    await host.reload();
    await host.unroute("**/chunks/*");
    await until("host reconnects without File and the partial clip is interrupted", () =>
      h.state?.host === uploaderId && resumeClip(h)?.interrupted);
    let restored = false;
    await until("former uploader reacquires its fully uploaded active clip", async () => {
      if (!restored && h.state?.clips.find(c => c.id === completeId)?.cloudPurged) {
        restored = true;
        if (await guest.locator("#queue").isHidden()) await guest.locator("#queueToggle").click();
        await guest.locator(`.clip-row[data-clip-id="${completeId}"] .clip-restore`).click();
      }
      return h.gets.some(url => url.includes(`/clips/${completeId}/`)) &&
        (await host.locator("#player").evaluate(video => video.videoWidth > 0 && video.readyState >= 2));
    });
    await host.locator("#queue").waitFor();
    const row = host.locator(`.clip-row[data-clip-id="${id}"]`);
    await row.getByRole("button", {name: "重选原文件"}).waitFor({state: "visible"});
    assert.deepEqual(resumeClip(h).ready, Array.from({length: last + 1}, (_, i) => i !== last));

    const resumed = [];
    host.on("request", request => {
      if (request.method() === "PUT" && request.url().includes(`/clips/${id}/chunks/`)) {
        resumed.push(indexOf(request.url()));
      }
    });
    const wrong = Buffer.from(original);
    wrong[wrong.length - 2] ^= 1;
    const mismatch = host.waitForResponse(response => response.url().endsWith(`/clips/${id}/source`));
    await row.locator(".resume-picker").setInputFiles(upload(wrong));
    assert.equal((await mismatch).status(), 409, "A same-size file with different content should be rejected");
    await until("uploader sees the original-file mismatch", async () =>
      /原文件不一致/.test(await host.locator("#notice").textContent()));
    assert.equal(resumeClip(h).interrupted, true);
    assert.deepEqual(resumed, []);
    await row.locator(".resume-picker").setInputFiles(upload(original));
    await until("reselected upload completes", () =>
      resumeClip(h)?.ready.every(Boolean) && !resumeClip(h)?.interrupted);
    assert.deepEqual(resumed, [last], "Only the missing chunk should be uploaded after reselection");
    await row.locator(".clip-select").click();
    await until("both members can open resumed clip", () =>
      resumeClip(g)?.progress?.[guestId] === 1 && g.state.activeClip === id);
    console.log("PASS partial OPFS reuse, uploader refresh marks interruption, same-size mismatch rejected, only missing PUT resumes");
  } finally {
    abortTail();
  }
}

async function checkLiveReconnect(host, g) {
  // A routed WebSocket has separate browser and server legs. Offline mode
  // alone does not stop Playwright from reconnecting the upstream leg.
  let client, connection, offline = false;
  await host.routeWebSocket("**/socket", route => {
    if (offline) return route.close({code: 1011});
    client = route;
    connection = route.connectToServer();
  });
  await host.reload();
  await until("host is connected through the network test route", async () => connection && host.locator("#room").isVisible());

  const title = "live-reconnect-smoke.mp4";
  const clip = () => g.state?.clips.find(item => item.name === title);
  const last = Math.ceil(original.length / (4 * 1024 * 1024)) - 1;
  let holding = true;
  let interrupt;
  const waitForDisconnect = new Promise(resolve => { interrupt = resolve; });
  const retryIndices = [];
  const attempts = [];
  let reconnected = false;
  const recordResult = (req, result) => {
    const attempt = attempts.find(item => item.req === req);
    if (attempt) attempt.result = result;
  };
  host.on("requestfailed", req => recordResult(req, req.failure()?.errorText));
  host.on("response", res => recordResult(res.request(), res.status()));
  await host.route("**/chunks/*", async route => {
    const request = route.request();
    if (request.method() !== "PUT") return route.continue();
    const index = Number(request.url().split("/").at(-1));
    attempts.push({req: request, index, holding, reconnected,
      sameClip: request.url().includes("/clips/" + clip()?.id + "/")});
    if (holding && index === last) {
      await waitForDisconnect;
      return route.abort().catch(() => {});
    }
    if (!holding) retryIndices.push(index);
    return route.continue();
  });

  try {
    await host.locator("#clipPicker").setInputFiles({name: title, mimeType: "video/mp4", buffer: original});
    await until("server commits all chunks except the held tail", () =>
      clip()?.ready.slice(0, last).every(Boolean) && !clip()?.ready[last] &&
      attempts.some(a => a.holding && a.index === last));
    const hostId = g.state.host;
    offline = true;
    await host.context().setOffline(true);
    await Promise.all([client.close({code: 1011}), connection.close({code: 1011})]);
    await until("both pages observe the disconnect before releasing the old tail", async () =>
      g.state?.members.some(item => item.id === hostId && !item.online) &&
      await host.locator("#room.disconnected").count() === 1);
    holding = false;
    interrupt();
    await host.context().setOffline(false);
    offline = false;
    reconnected = true;
    await until("same-page reconnect completes with its original File", () =>
      g.state?.members.some(item => item.id === hostId && item.online) && clip()?.ready.every(Boolean));
    console.log("Reconnect PUTs", attempts.map(({req, ...info}) => info));
    assert.deepEqual(retryIndices, [last], "The browser should retry only the missing chunk");
    console.log("PASS network interruption without reload resumes using the retained File and bitmap");
  } finally {
    offline = false;
    interrupt();
    await host.context().setOffline(false);
  }
}

async function checkSuccessionAndDelete(host, guest, g) {
  const guestID = g.state.members.find(member => member.name === "Guest").id;
  for (const page of [host, guest]) {
    if (await page.locator("#queue").isHidden()) await page.locator("#queueToggle").click();
  }
  const rows = guest.locator("#clipList .clip-row");
  const last = rows.last();
  const target = await last.getAttribute("data-clip-id");
  for (let i = await rows.count() - 1; i > 0; i--) {
    await rows.nth(i).locator(".clip-select").press("Alt+ArrowUp");
    await until("move clip one place", () => g.state.clips[i - 1].id === target);
  }
  await until("reordered clip first in both playlists", async () =>
    (await host.locator(".clip-row").first().getAttribute("data-clip-id")) === target &&
    g.state.clips[0].id === target);
  const more = rows.first().locator('[data-action="more"]');
  await more.click();
  const remove = rows.first().locator('[data-action="delete"]');
  assert.equal(await remove.isVisible(), false, "Guest cannot delete another member's upload");
  await guest.keyboard.press("Escape");
  const before = g.state.clips.length;
  await host.locator("#leave").click();
  await until("guest becomes host", () => g.state.host === guestID && g.state.members.length === 1);
  await more.click();
  await remove.click();
  await guest.click("#arrangeCancel");
  assert.equal(g.state.clips.length, before);
  await more.click();
  await remove.click();
  await guest.click("#arrangeConfirm");
  await until("new host can delete the first clip", async () =>
    g.state.clips.length === before - 1 && !g.state.clips.some(clip => clip.id === target) &&
    (await rows.count()) === before - 1);
  await guest.locator("#leave").click();
  await guest.locator("#entry").waitFor({state: "visible"});
  console.log("PASS playlist reorder, host succession, deletion permissions and leave");
}

async function checkReentry(originalTab) {
  const observer = observe(originalTab);
  await stage(originalTab, "Original");
  await originalTab.locator("#inviteButton").click();
  const pass = await originalTab.locator("#sharePass").inputValue();
  await originalTab.locator("#inviteDialog [data-close]").click();
  await originalTab.locator("#clipPicker").setInputFiles(fixture);
  const rows = originalTab.locator("#clipList .clip-row");
  await until("uploaded before duplication", () => observer.state?.clips[0]?.ready.every(Boolean));
  const clipId = await rows.getAttribute("data-clip-id");

  // The browser copies the opener's tab session into the new tab.
  const popup = originalTab.waitForEvent("popup");
  await originalTab.evaluate(() => { window.open(location.href, "_blank"); });
  const replacement = await popup;
  const errors = [];
  replacement.on("pageerror", error => errors.push(error.message));
  try {
    await replacement.locator("#room").waitFor({state: "visible"});
    await originalTab.locator("#entry").waitFor({state: "visible"});
    assert.match(await originalTab.locator("#entryError").textContent(), /其他标签页/);
    await stage(originalTab, "Rejoined", pass);
    await replacement.locator("#queue").waitFor();
    await rows.first().waitFor();
    assert.equal(await rows.count(), 1, "Rejoining must replace the previous seat's playlist rows");
    assert.equal(await rows.getAttribute("data-clip-id"), clipId);
    assert(await rows.locator(".clip-select").isEnabled());
    await rows.locator('[data-action="more"]').click();
    assert.equal(await rows.locator('[data-action="delete"]').isVisible(), false, "New seat has no owner controls");
    await originalTab.keyboard.press("Escape");
    await until("both tabs can play the file after rejoining", async () =>
      (await Promise.all([originalTab, replacement].map(page =>
        page.locator("#player").evaluate(video => video.videoWidth > 0 && video.readyState >= 2)))).every(Boolean));
    await replacement.locator('.clip-row [data-action="more"]').click();
    await replacement.locator('[data-action="delete"]').click();
    await replacement.click("#arrangeConfirm");
    await until("deletion removes the last playlist row from the new seat", async () => (await rows.count()) === 0);
    assert.deepEqual(errors, [], "Replacement tab page errors");
    console.log("PASS duplicated tab retains ownership, original tab rejoins with a clean playlist and player");
  } finally {
    await leave(replacement);
  }
}

async function checkRoomRotation(firstContext, secondContext) {
  const first = await firstContext.newPage();
  const second = await secondContext.newPage();
  const a = observe(first), b = observe(second);
  const stall = Promise.withResolvers();
  try {
    await Promise.all([first, second].map(page => page.goto(base)));
    await Promise.all([stage(first, "First"), stage(second, "Second")]);
    assert.notEqual(first.url(), second.url());
    // Hold the first room's requests before they reach the server. Its
    // uploader is online but no chunk can commit until another room runs.
    await first.route("**/chunks/*", async route => {
      await stall.promise;
      await route.continue().catch(() => {});
    });
    const firstRequest = first.waitForRequest(request =>
      request.method() === "PUT" && request.url().includes("/chunks/"));
    await first.locator("#clipPicker").setInputFiles(fixture);
    await firstRequest;
    await second.locator("#clipPicker").setInputFiles(fixture);
    await until("second room queues without stealing the first upload", () =>
      a.state?.uploadFocus && b.state?.clips.length === 1 && b.state.uploadFocus === "");
    await until("second room uploads during stall", () => b.state.clips[0].ready.every(Boolean));
    assert(a.state.clips[0].ready.every(value => !value), "First upload is still stalled");
    stall.resolve();
    await until("first room resumes", () => a.state.clips[0].ready.every(Boolean));
    assert.deepEqual([...a.errors, ...b.errors], []);
    console.log("PASS two competing rooms rotate a stalled upload and both finish without manual selection");
  } finally {
    stall.resolve();
    await Promise.all([leave(first), leave(second)]);
  }
}
