import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { chromium } from "playwright-core";

const [base, fixture] = process.argv.slice(2);
if (!base || !fixture) throw new Error("Usage: node review-room/tests/smoke.mjs http://localhost:8080 /path/to/short.mp4");
const {size} = await stat(fixture);
assert(size > 4 * 1024 * 1024 && size <= 64 * 1024 * 1024,
  "Use a short video between 4 and 64 MiB so at least two chunks can overlap");
const original = await readFile(fixture);
const hash = data => createHash("sha256").update(data).digest("hex");

function observe(page) {
  const observed = { state: null, gets: [], errors: [], sockets: [] };
  page.on("pageerror", error => observed.errors.push(error.message));
  page.on("request", request => {
    if (/\/chunks\/\d+$/.test(request.url()) && request.method() === "GET") observed.gets.push(request.url());
  });
  page.on("websocket", socket => {
    observed.sockets.push(socket.url());
    socket.on("framereceived", ({payload}) => {
      const frame = JSON.parse(payload.toString());
      if (frame.members) observed.state = frame;
    });
  });
  return observed;
}

async function until(label, predicate, timeout = 15000) {
  const deadline = Date.now() + timeout;
  do {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 60));
  } while (Date.now() < deadline);
  throw new Error("Timed out: " + label);
}

async function stage(page, name, pass = "") {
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
let resumeUpload = () => {};
try {
  const hostContext = await browser.newContext({viewport: {width: 1440, height: 900}});
  const guestContext = await browser.newContext({viewport: {width: 1100, height: 820}});
  const host = await hostContext.newPage();
  const guest = await guestContext.newPage();
  const h = observe(host);
  const g = observe(guest);
  await host.goto(base);
  await stage(host, "Host");
  await guest.goto(await host.locator("#invite").inputValue());
  await stage(guest, "Guest", await host.locator("#sharePass").inputValue());
  await until("both online", () => h.state?.members.filter(member => member.online).length === 2);
  assert.equal(new URL(g.sockets[0]).protocol, new URL(base).protocol === "https:" ? "wss:" : "ws:");
  assert(await guest.evaluate(() => isSecureContext && !!navigator.storage?.getDirectory));
  console.log("PASS admission, independent browser contexts, WebSocket and native OPFS");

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
  await checkPlaybackAndDrawing(host, guest, g);
  await checkResume(host, guest, h, g);
  await checkLiveReconnect(host, g);
  assert.deepEqual(h.errors, [], "Host page errors");
  assert.deepEqual(g.errors, [], "Guest page errors");
} finally {
  resumeUpload();
  await browser.close();
}

async function checkPlaybackAndDrawing(host, guest, g) {
  const playback = () => g.state?.playback;
  const playerState = page => page.locator("#player").evaluate(video => ({
    paused: video.paused,
    time: video.currentTime,
    rate: video.playbackRate,
    volume: video.volume,
    muted: video.muted,
  }));
  await until("both members media ready", () => Object.values(g.state?.clips[0]?.progress ?? {}).filter(x => x === 1).length === 2);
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
  const time = playback().mediaTime;
  await guest.locator("body").click({position: {x: 3, y: 3}});
  await guest.keyboard.press("ArrowRight");
  await until("frame step advances exactly 1/60s", () =>
    Math.abs(playback().mediaTime - time - 1 / 60) < 1e-7);
  await until("both players seek to frame", async () => Promise.all([host, guest].map(playerState))
    .then(players => players.every(player => Math.abs(player.time - playback().mediaTime) < 0.04)));
  console.log("PASS guest can play, host pauses and sets 0.25x, guest frame step advances 1/60s");

  // Exercise different render shapes with actual pillarboxing on the guest.
  await guest.locator("#videoStage").evaluate(stage => { stage.style.aspectRatio = "21 / 9"; });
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

  const member = g.state.members.find(item => item.name === "Guest");
  const downloads = g.gets.length;
  g.state = null;
  await guest.reload();
  await until("same guest reconnects and reopens cached file", async () =>
    g.state?.members.some(item => item.id === member.id && item.online) &&
    guest.locator("#player").evaluate(video => video.videoWidth > 0 && video.readyState >= 2));
  assert.equal(g.gets.length, downloads, "Refreshing the guest reuses complete OPFS cache");
  await guest.locator("#videoStage").evaluate(stage => { stage.style.aspectRatio = "21 / 9"; });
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
    await until("former uploader reacquires its fully uploaded active clip", async () =>
      h.gets.some(url => url.includes(`/clips/${completeId}/`)) &&
      (await host.locator("#player").evaluate(video => video.videoWidth > 0 && video.readyState >= 2)));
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
  let connection;
  await host.routeWebSocket("**/socket", route => {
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
  await host.route("**/chunks/*", async route => {
    const request = route.request();
    if (request.method() !== "PUT") return route.continue();
    const index = Number(request.url().split("/").at(-1));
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
      clip()?.ready.slice(0, last).every(Boolean) && !clip()?.ready[last]);
    const hostId = g.state.host;
    await host.context().setOffline(true);
    await connection.close({code: 1011});
    await until("guest sees the uploader disconnect", () =>
      g.state?.members.some(item => item.id === hostId && !item.online));
    holding = false;
    interrupt();
    await host.context().setOffline(false);
    await until("same-page reconnect completes with its original File", () =>
      g.state?.members.some(item => item.id === hostId && item.online) && clip()?.ready.every(Boolean));
    assert.deepEqual(retryIndices, [last], "The browser should retry only the missing chunk");
    console.log("PASS network interruption without reload resumes using the retained File and bitmap");
  } finally {
    interrupt();
    await host.context().setOffline(false);
  }
}
