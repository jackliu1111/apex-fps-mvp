import {observeMedia} from "./observe-media.mjs";
import assert from "node:assert/strict";
import {stat} from "node:fs/promises";
import {setTimeout as sleep} from "node:timers/promises";
import {chromium} from "playwright-core";

// Use only the two ends of a local tunnel. The Edge profile and the Mac's
// temporary directory must already be on volumes with space for this file.
const [address, file] = process.argv.slice(2);
const endpoint = process.env.REVIEW_SMOKE_EDGE_CDP;
if (!address || !file || !endpoint) throw new Error(
  "Usage: REVIEW_SMOKE_EDGE_CDP=http://127.0.0.1:29720 node review-room/tests/large-transfer.mjs http://127.0.0.1:18811 /path/to/4k.mkv"
);
function loopback(value) {
  const url = new URL(value);
  assert(["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) &&
    ["http:", "https:"].includes(url.protocol) && !url.username && !url.password &&
    url.pathname === "/" && !url.search && !url.hash, "Only loopback origins are allowed");
  return url.origin;
}
const base = loopback(address);
const cdp = loopback(endpoint);
const chunkSize = 4 * 1024 * 1024;
const {size} = await stat(file);
assert(size > chunkSize && size <= 2_000_000_000 && /\.mkv$/i.test(file), "Expected a multi-chunk MKV up to 2 GB");

const errors = [];
function observe(page) {
  const view = {};
  page.on("pageerror", error => errors.push(error.message));
  page.on("websocket", socket => {
    const url = new URL(socket.url());
    if (url.host !== new URL(base).host || !url.pathname.endsWith("/socket")) return;
    socket.on("framereceived", ({payload}) => {
      const frame = JSON.parse(payload.toString());
      view.room = observeMedia(view.room, frame);
    });
  });
  return view;
}

async function until(label, check, timeout = 30_000, interval = 100) {
  const deadline = Date.now() + timeout;
  do {
    assert.deepEqual(errors, [], "Uncaught browser errors");
    if (await check()) return;
    await sleep(interval);
  } while (Date.now() < deadline);
  throw new Error("Timed out waiting for " + label);
}

async function enter(page, url, name, pass) {
  assert.equal(new URL(url).origin, base);
  await page.goto(url);
  assert.equal(new URL(page.url()).origin, base);
  await page.locator("#name").fill(name);
  if (pass) await page.locator("#pass").fill(pass);
  else if (process.env.REVIEW_SMOKE_CREATE_KEY && await page.locator("#key").isVisible()) {
    await page.locator("#key").fill(process.env.REVIEW_SMOKE_CREATE_KEY);
  }
  await page.locator("#submit").click();
  await page.locator("#room").waitFor({state: "visible"});
}

async function leave(page, label) {
  if (!page || page.isClosed()) return;
  if (await page.locator("#room").isVisible()) {
    await page.keyboard.press("Escape");
    const start = performance.now();
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith("/leave") && r.request().method() === "POST", {timeout: 90_000}),
      page.locator("#leave").click({timeout: 30_000}),
    ]);
    assert.equal(response.status(), 204);
    const acknowledged = performance.now();
    await page.locator("#entry").waitFor({state: "visible", timeout: 60_000});
    assert.equal(new URL(page.url()).search, "");
    console.log("PASS leave", label, {ackMs: Math.round(acknowledged - start),
      backToEntryMs: Math.round(performance.now() - start)});
  }
}

function player(page) {
  return page.locator("#player").evaluate(video => ({
    width: video.videoWidth, height: video.videoHeight, duration: video.duration,
    time: video.currentTime, paused: video.paused, ready: video.readyState >= 2 && !video.seeking,
    decoded: video.getVideoPlaybackQuality().totalVideoFrames,
  }));
}

// Fetch the original File URL on the Mac and the completed OPFS File URL on
// Windows. Require a range response before allocating the buffer. Only the
// ordered SHA-256 digests cross the CDP connection.
function digests(page) {
  return page.locator("#player").evaluate(async (video, {size, chunkSize}) => {
    const url = video.currentSrc;
    if (!url.startsWith("blob:" + location.origin + "/")) throw new Error("Expected local player media");
    const result = [];
    for (let i = 0; i < size; i += chunkSize) {
      const end = Math.min(i + chunkSize, size);
      const range = i + "-" + (end - 1);
      const response = await fetch(url, {headers: {Range: "bytes=" + range}});
      if (response.status !== 206 || response.headers.get("Content-Range") !== "bytes " + range + "/" + size) {
        await response.body?.cancel();
        throw new Error("Invalid player range response at offset " + i);
      }
      const bytes = await response.arrayBuffer();
      if (bytes.byteLength !== end - i) throw new Error("Short read at offset " + i);
      const hash = await crypto.subtle.digest("SHA-256", bytes);
      result.push(Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join(""));
    }
    return result;
  }, {size, chunkSize}, {timeout: 180_000});
}

function progress(page) {
  return page.evaluate(() => ({
    upload: document.querySelector(".clip-info")?.textContent,
    members: Array.from(document.querySelectorAll(".ready-status"), el => el.textContent),
    rates: Array.from(document.querySelectorAll(".clip-rate:not([hidden])"), el => el.textContent),
    bars: Array.from(document.querySelectorAll(".transfer-bar:not([hidden])"), el => el.style.getPropertyValue("--progress")),
    ready: document.querySelector("#readinessSummary")?.textContent,
  }));
}

async function transfer(pages, views) {
  const [host, guest] = pages;
  const [h, g] = views;
  await Promise.all(pages.map(page => page.locator("#queueToggle").click()));
  const start = performance.now();
  await host.locator("#clipPicker").setInputFiles(file);
  await until("video preflight and registration", async () => {
    if (h.room?.clips?.length) return true;
    const error = await host.locator("#clipMessages").textContent();
    if (error && !error.startsWith("正在校验")) throw new Error(error.split("：").at(-1));
  }, 120_000, 250);
  const clip = h.room.clips[0];
  assert.equal(clip.size, size);
  assert.equal(clip.chunkSize, chunkSize);
  const chunks = Math.ceil(size / chunkSize);
  assert.equal(clip.ready.length, chunks);
  const registered = performance.now();
  console.log("Registered", {bytes: size, chunks, width: clip.width, height: clip.height,
    duration: clip.duration, frameRate: clip.frameRate ?? "unknown (60 fps fallback)",
    preflightSeconds: (registered - start) / 1000});
  let lastReport = 0;
  const samples = [];
  await until("both original and cache ready", async () => {
    const now = performance.now();
    const current = await Promise.all(pages.map(progress));
    current.forEach((status, i) => {
      if (status.members.some(text => text.includes("缓存空间不足"))) throw new Error("Insufficient OPFS space");
      if (status.bars.some(bar => parseInt(bar) > 0 && parseInt(bar) < 100) &&
          (!samples[i] || status.rates.some(rate => rate.includes("/s")))) samples[i] = status;
    });
    if (now - lastReport > 10_000) {
      console.log("In progress", {seconds: (now - registered) / 1000, ...current[1]});
      lastReport = now;
    }
    return views.every(view => {
      const item = view.room?.clips?.[0];
      return item?.ready.every(Boolean) && item.id === clip.id &&
        Object.values(item.progress).filter(value => value === 1).length === 2;
    });
  }, 15 * 60_000, 300);
  const seconds = (performance.now() - registered) / 1000;
  console.log("Transfer", {seconds, MiBPerSecond: size / 1024 ** 2 / seconds, samples});
  assert(samples[0] && samples[1], "Expected intermediate progress on both pages");
  assert(samples.some(sample => sample.rates.some(rate => rate.includes("/s"))), "Missing transfer speed");
  await until("both players decoded", async () => (await Promise.all(pages.map(player))).every(
    p => p.ready && p.width === clip.width && p.height === clip.height && Math.abs(p.duration - clip.duration) < 0.01));
  await Promise.all(pages.map(async page => {
    await page.locator(".clip-preview").waitFor({state: "visible"});
    assert(await page.locator(".clip-preview").evaluate(canvas =>
      canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data.some((v, i) => i % 4 === 3 && v > 0)));
    const status = await progress(page);
    assert.match(status.ready, /2\/2/);
    assert(status.members.includes("本地原文件") && status.members.includes("本地缓存"));
    assert.equal(status.bars.length, 0);
  }));
  console.log("PASS thumbnails, readiness and transfer indicators", await progress(guest));
  const [original, cache] = await Promise.all(pages.map(digests));
  assert.equal(original.length, chunks);
  assert.equal(cache.length, chunks);
  original.forEach((digest, index) => assert.equal(cache[index], digest, "SHA-256 mismatch at chunk " + index));
  console.log("PASS SHA-256 for every 4 MiB chunk and tail", {bytes: size, chunks});
  return clip;
}

async function playback(pages, views, clip) {
  const [host, guest] = pages;
  const read = () => Promise.all(pages.map(player));
  await guest.locator("#playToggle").click();
  await until("both players advancing", async () => {
    const [a, b] = await read();
    return [a, b].every(p => !p.paused && p.time > 0.35 && p.decoded > 1) && Math.abs(a.time - b.time) < 0.4;
  });
  console.log("PASS synchronized playback", await read());
  await host.locator("#playToggle").click();
  async function pausedAt(action, expected) {
    await until(action, async () => {
      const state = views[0].room.playback;
      if (state.action !== action || state.state !== "paused" ||
          (expected != null && Math.abs(state.mediaTime - expected) > 1e-7) ||
          views[1].room.playback.version !== state.version) return false;
      return (await read()).every(p => p.ready && p.paused && Math.abs(p.time - state.mediaTime) < 0.0001);
    });
    console.log("PASS " + action, {server: views[0].room.playback.mediaTime, players: (await read()).map(p => p.time)});
  }
  await pausedAt("pause");
  const initial = views[0].room.playback.mediaTime;
  await guest.locator("#stepForward").click();
  await pausedAt("step", initial + 1 / (clip.frameRate || 60));
  await host.locator("#stepBack").click();
  await pausedAt("step", initial);
}

const chrome = await chromium.launch({channel: "chrome", headless: true});
let edge, host, guest;
try {
  edge = await chromium.connectOverCDP(cdp, {timeout: 15_000, noDefaults: true});
  host = await chrome.newPage({viewport: {width: 1440, height: 900}});
  guest = await edge.contexts()[0].newPage();
  const pages = [host, guest], views = pages.map(observe);
  await enter(host, base, "Mac Chrome");
  await host.locator("#inviteButton").click();
  const invite = await host.locator("#invite").inputValue();
  const pass = await host.locator("#sharePass").inputValue();
  assert(pass && new URL(invite).searchParams.has("room"));
  await host.locator("#inviteDialog [data-close]").click();
  await enter(guest, invite, "Windows Edge", pass);
  await until("two members connected", () => views.every(v => v.room?.members.filter(m => m.online).length === 2));
  assert(await guest.evaluate(() => isSecureContext && navigator.platform.startsWith("Win") &&
    !!navigator.storage?.getDirectory && !!crypto.subtle), "Windows Edge needs secure local OPFS and Web Crypto");
  const clip = await transfer(pages, views);
  await playback(pages, views, clip);
  assert.deepEqual(errors, [], "Browser errors");
} finally {
  const results = await Promise.allSettled([leave(guest, "Windows"), leave(host, "Mac")]);
  await guest?.close().catch(() => {});
  await edge?.close().catch(() => {}); // Disconnect CDP, preserving Edge's existing tabs.
  await chrome.close();
  if (results.some(r => r.status === "rejected")) {
    for (const result of results) if (result.status === "rejected") console.error(result.reason);
    process.exitCode = 1;
  } else console.log("Left room on both sides");
}
