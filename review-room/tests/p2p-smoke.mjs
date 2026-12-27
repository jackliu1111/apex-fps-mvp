import {observeMedia} from "./observe-media.mjs";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFile, stat} from "node:fs/promises";
import {setTimeout as sleep} from "node:timers/promises";
import {fileURLToPath} from "node:url";
import {chromium} from "playwright-core";

// The short public fixture runs both direct and failed-negotiation cases.
// Pass a multi-chunk 4K MKV over a loopback tunnel for the mid-transfer switch.
const [address, fixture = fileURLToPath(new URL("../../site/demo-apex-clip.mp4", import.meta.url))] = process.argv.slice(2);
const switching = /\.mkv$/i.test(fixture);
const retryCase = process.env.REVIEW_SMOKE_CASE?.trim();
const background = retryCase === "background";
const endpoint = (background ? process.env.REVIEW_SMOKE_BACKGROUND_CDP : process.env.REVIEW_SMOKE_EDGE_CDP)?.trim();
const pin = process.env.REVIEW_SMOKE_TLS_SPKI;
const timeout = Number(process.env.REVIEW_SMOKE_TIMEOUT_MS || 30_000);
const chunkSize = 4 * 1024 * 1024;
const direct = "P2P 直连", relay = "服务器中转";
let phase = "configuration";

function origin(value, loopbackOnly) {
  const url = new URL(value);
  const local = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  assert((url.protocol === "https:" || (local && url.protocol === "http:")) &&
    (!loopbackOnly || local) && !url.username && !url.password &&
    url.pathname === "/" && !url.search && !url.hash, "Expected a secure origin (loopback only for MKV)");
  return url.origin;
}

async function until(label, check, limit = timeout) {
  phase = label;
  const end = Date.now() + limit;
  do {
    if (await check()) return;
    await sleep(60);
  } while (Date.now() < end);
  assert.fail("Timed out: " + label);
}

function observe(page) {
  if (process.env.REVIEW_SMOKE_ICE === "1") {
    // Log categories only. SDP and ICE addresses must never appear in test logs.
    page.on("websocket", ws => ws.on("framesent", ({payload}) => {
      const {signal} = JSON.parse(payload.toString());
      if (!signal) return;
      const line = signal.candidate?.candidate || "";
      const type = / typ (host|srflx|prflx|relay) /.exec(line + " ")?.[1];
      console.log("ICE", signal.generation ?? 0, signal.description?.type ||
        (signal.retry ? "retry" : signal.fallback ? "fallback" : type || "unknown"),
        line.includes(".local") ? "mDNS" : "");
    }));
  }
  const view = {signals: [], puts: [], gets: [], needs: new Set(), errors: 0};
  page.on("pageerror", () => view.errors++);
  page.on("request", request => {
    const chunk = new URL(request.url()).pathname.match(/\/chunks\/(\d+)$/);
    if (!chunk) return;
    if (request.method() === "PUT") view.puts.push(Number(chunk[1]));
    if (request.method() === "GET") view.gets.push(Number(chunk[1]));
  });
  page.on("websocket", socket => {
    if (!new URL(socket.url()).pathname.endsWith("/socket")) return;
    socket.on("framereceived", ({payload}) => {
      const frame = JSON.parse(payload.toString());
      if (frame.type === "rtc_signal") view.signals.push({id:frame.from,offer:frame.signal.description?.type==="offer",retry:frame.signal.retry});
      view.room = observeMedia(view.room, frame);
    });
    socket.on("framesent", ({payload}) => {
      const frame = JSON.parse(payload.toString());
      if (frame.type === "rtc_signal") view.signals.push({id:frame.to,offer:frame.signal.description?.type==="offer",retry:frame.signal.retry});
      if (frame.type === "relay_need") for (const index of frame.indices) view.needs.add(index);
    });
  });
  return view;
}

// Drop only signaling on the test tab, in both directions. Keep authentication,
// room snapshots, normal commands and the real DataChannel implementation intact.
async function dropSignals(page, enabled = () => true) {
  let dropped = 0;
  await page.routeWebSocket("**/socket", route => {
    const server = route.connectToServer();
    function forward(target, message) {
      if (enabled() && JSON.parse(message.toString()).type === "rtc_signal") dropped++;
      else target.send(message);
    }
    route.onMessage(message => forward(server, message));
    server.onMessage(message => forward(route, message));
  });
  return () => dropped;
}

async function enter(page, base, url, name, pass, directEnabled = true) {
  phase = "enter " + name;
  assert(new URL(url).origin === base, "Invitation must stay on the selected origin");
  await page.goto(url);
  assert(new URL(page.url()).origin === base, "Unexpected navigation before admission");
  await page.locator("#name").fill(name);
  assert(await page.locator("#directEnabled").isChecked(), "Direct transport should be enabled by default");
  if (!directEnabled) await page.locator("#directEnabled").uncheck();
  if (pass) await page.locator("#pass").fill(pass);
  else if (process.env.REVIEW_SMOKE_CREATE_KEY && await page.locator("#key").isVisible()) {
    await page.locator("#key").fill(process.env.REVIEW_SMOKE_CREATE_KEY);
  }
  // A short clip can finish between CDP round trips. Observe the real UI at
  // the source, retaining just transitions and a nonzero speed for each mode.
  const stats = await page.evaluateHandle(direction => {
    const mode = document.querySelector("#networkMode");
    const speed = document.querySelector("#transferSpeed");
    const result = {modes: [], rates: {}};
    function sample() {
      const label = mode.textContent.trim();
      if (label && result.modes.at(-1) !== label) result.modes.push(label);
      const rate = speed.textContent.trim();
      const reading = rate.split(direction)[1]?.trim();
      if (Number.parseFloat(reading) > 0 && reading.includes("/s")) result.rates[label] = rate;
    }
    const observer = new MutationObserver(sample);
    for (const el of [mode, speed]) observer.observe(el, {subtree: true, childList: true, characterData: true});
    sample();
    return result;
  }, pass ? "↓" : "↑");
  await page.locator("#submit").click();
  await page.locator("#room").waitFor();
  return stats;
}

async function leave(page) {
  if (!page || page.isClosed()) return;
  let step = "controls";
  const start = Date.now();
  try {
    if (!await page.locator("#room").isVisible()) return;
    if (await page.locator("dialog[open]").count()) await page.keyboard.press("Escape");
    step = "server acknowledgement";
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith("/leave") && r.request().method() === "POST"),
      page.locator("#leave").click(),
    ]);
    assert.equal(response.status(), 204);
    const ackMs = Date.now() - start;
    step = "return to lobby";
    await page.locator("#entry").waitFor({timeout: Math.max(timeout, 60_000)});
    if (switching) console.log("PASS leave", {ackMs, totalMs: Date.now() - start});
  } catch (error) {
    console.error("Leave failed", step, error.name, Date.now() - start);
    throw error;
  } finally {
    await page.close();
  }
}

async function waitMode(pages, mode) {
  await until(mode, async () => (await Promise.all(pages.map(page =>
    page.locator("#networkMode").textContent()))).every(text => text.includes(mode)));
}

async function openConnections(page, entry = "#network") {
  await page.locator(entry).click();
  await page.getByText("连接详情", {exact: true}).click();
}

async function switchToRelay(guest, g, h, clip) {
  const id = g.room.members.find(member => member.name === "Guest").id;
  await openConnections(guest);
  const toggle = guest.locator("#networkDialog #useDirect");
  await toggle.waitFor();
  assert(await toggle.isChecked(), "Direct mode should be active before manual switch");
  await until("first P2P chunk committed in OPFS", () => g.room.clips[0].progress?.[id] > 0);
  const cached = await guest.evaluate(async ({id, clipId}) => {
    let dir = await navigator.storage.getDirectory();
    for (const name of ["apex-review-room", new URLSearchParams(location.search).get("room"), id, clipId]) {
      dir = await dir.getDirectoryHandle(name);
    }
    const file = await (await dir.getFileHandle("bitmap")).getFile();
    return [...new Uint8Array(await file.arrayBuffer())].flatMap((flag, index) => flag ? [index] : []);
  }, {id, clipId: clip.id});
  assert(cached.length > 0 && cached.length < clip.ready.length, "Need a partially cached MKV");
  assert(h.puts.length + g.gets.length === 0, "Relay started before manual switch");
  await toggle.uncheck();
  if (await guest.locator("#networkDialog").isVisible()) await guest.keyboard.press("Escape");
  return cached;
}

// For the short sample, verify the entire file. For the MKV, hash one 4 MiB
// range at a time on both devices. Never send media buffers through CDP.
function digests(page, size) {
  return page.locator("#player").evaluate(async (video, {size, step}) => {
    if (!video.currentSrc.startsWith("blob:" + location.origin + "/")) throw new Error("Expected local media");
    const hashes = [];
    for (let start = 0; start < size; start += step) {
      const end = Math.min(size, start + step);
      const range = start + "-" + (end - 1);
      const response = await fetch(video.currentSrc, {headers: {Range: "bytes=" + range}});
      if (response.status !== 206 || response.headers.get("Content-Range") !== "bytes " + range + "/" + size) {
        await response.body?.cancel();
        throw new Error("Invalid local range response");
      }
      const bytes = await response.arrayBuffer();
      if (bytes.byteLength !== end - start) throw new Error("Unexpected local file size");
      const hash = await crypto.subtle.digest("SHA-256", bytes);
      hashes.push(Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join(""));
    }
    return hashes;
  }, {size, step: switching ? chunkSize : size}, {timeout: Math.max(timeout, 180_000)});
}

async function playback([host, guest]) {
  const players = () => Promise.all([host, guest].map(page => page.locator("#player").evaluate(video => ({
    paused: video.paused, time: video.currentTime, decoded: video.getVideoPlaybackQuality().totalVideoFrames,
  }))));
  await guest.locator("#playToggle").click();
  await until("both players advancing in sync", async () => {
    const [a, b] = await players();
    return [a, b].every(p => !p.paused && p.time > 0.35 && p.decoded > 1) && Math.abs(a.time - b.time) < 0.45;
  });
  await host.locator("#playToggle").click();
  await until("both players paused", async () => (await players()).every(p => p.paused));
}

async function mixed(browser, base, size) {
  console.log("Checking simultaneous direct and relay peers in one room");
  const pages = [];
  try {
    for (let i = 0; i < 3; i++) pages.push(await browser.newPage({viewport: {width: 1280, height: 800}}));
    const [host, peer, cloud] = pages;
    const [h, p, c] = pages.map(observe);
    await enter(host, base, base, "Host");
    await host.locator("#inviteButton").click();
    const invite = await host.locator("#invite").inputValue();
    const pass = await host.locator("#sharePass").inputValue();
    await host.locator("#inviteDialog [data-close]").click();
    await enter(peer, base, invite, "Direct", pass);
    await waitMode([host, peer], direct);
    await enter(cloud, base, invite, "Relay", pass, false);
    await waitMode([host], "直连 + 中转");
    await host.locator("#clipPicker").setInputFiles(fixture);
    await until("all three members ready", () => h.room?.clips[0] &&
      Object.values(h.room.clips[0].progress).filter(n => n === 1).length === 3);
    await waitMode([peer], direct);
    await waitMode([cloud], relay);
    await until("all three local files", async () => (await Promise.all(pages.map(page =>
      page.locator("#player").evaluate(v => v.readyState >= 2)))).every(Boolean));
    phase = "mixed routes";
    console.log("Mixed chunks", {puts:h.puts, gets:c.gets, ready:h.room.clips[0].ready});
    const expected = h.room.clips[0].ready.map((_, i) => i);
    assert.equal(p.gets.length, 0);
    assert.equal(p.needs.size, 0);
    assert.deepEqual(h.puts.toSorted((a, b) => a - b), expected);
    assert.deepEqual(c.gets.toSorted((a, b) => a - b), expected);
    const [source, viaPeer, viaCloud] = await Promise.all(pages.map(page => digests(page, size)));
    assert.deepEqual(viaPeer, source);
    assert.deepEqual(viaCloud, source);
    const screenshots = process.env.REVIEW_SMOKE_SCREENSHOTS;
    if (screenshots) await host.screenshot({path: screenshots + "/mixed.png"});
    await openConnections(host);
    const routes = await host.locator("#peerRoutes li").allTextContents();
    assert(routes.some(text => text.includes("Direct" + direct)));
    assert(routes.some(text => text.includes("Relay" + relay)));
    if (screenshots) await host.screenshot({path: screenshots + "/routes.png"});
    assert(!h.errors && !p.errors && !c.errors);
    console.log("PASS mixed: both SHA-256 hashes, pair-specific labels, one cloud upload per chunk, no direct peer GETs");
  } finally {
    const results = await Promise.allSettled(pages.map(leave));
    assert(results.every(result => result.status === "fulfilled"), "Failed to leave a mixed room cleanly");
  }
}

async function scenario(browser, edge, base, size, kind) {
  console.log("Checking", kind, background ? "Chrome + background Chrome" : edge ? "Chrome + Edge" : "two Chrome contexts");
  phase = "create test tabs";
  let host, guest, receiver, cover;
  try {
    host = await browser.newPage({viewport: {width: 1440, height: 900}});
    // Keep the 4K receiver's OPFS on the configured test volume, with
    // a fresh temporary browser profile for each invocation.
    if (!edge) receiver = switching ?
      await chromium.launchPersistentContext("", {channel:"chrome",viewport:{width:1100,height:820}}) :
      await browser.newContext({viewport:{width:1100,height:820}});
    guest = await (receiver || edge.contexts()[0]).newPage();
    const pages = [host, guest];
    for (const page of pages) page.setDefaultTimeout(timeout);
    const [h, g] = pages.map(observe);
    let drop = true;
    const auto = kind === "online" || kind === "initial";
    const stall = kind === "stall";
    const jitter = kind === "jitter";
    const blocked = kind === "timeout" || auto ? await dropSignals(host, () => drop) : null;
    const hostStats = await enter(host, base, base, "Host");
    await host.locator("#inviteButton").click();
    const invite = await host.locator("#invite").inputValue();
    const pass = await host.locator("#sharePass").inputValue();
    assert(invite && pass, "Missing room invitation");
    await host.locator("#inviteDialog [data-close]").click();
    const guestStats = await enter(guest, base, invite, "Guest", pass);
    await until("two online members", () => g.room?.members.filter(member => member.online).length === 2);
    if (auto) {
      await waitMode(pages, relay);
      assert(blocked() > 0);
      drop = false;
      if (kind === "online") {
        const session = await host.context().newCDPSession(host);
        for (const offline of [true,false]) {
          await session.send("Network.overrideNetworkState", {offline, latency:0,downloadThroughput:-1,uploadThroughput:-1});
          await host.waitForFunction(value => navigator.onLine !== value, offline);
        }
      }
      await waitMode(pages,direct);
      assert(h.signals.some(s => s.retry));
    }
    if (!blocked) await waitMode(pages, direct);
    let pauseCount;
    if (stall || jitter) {
      pauseCount = await paceFrames(host,base,stall ? 9700 : 1600, "index === 1 && offset === 0");
    }
    if (background) {
      // Use the default context over CDP with noDefaults. Playwright's
      // ordinary test contexts enable focus emulation on every tab.
      phase = "background the receiver";
      cover = await guest.context().newPage();
      await cover.bringToFront();
      await guest.waitForFunction(() => document.hidden, null, {polling: 200});
      console.log("Receiver visibility", await guest.evaluate(() => document.visibilityState));
    }
    if (kind === "direct" && !switching && !edge) {
      await host.click("#network");
      await host.getByRole("button", {name: "暂停上传"}).click();
      assert(await host.getByRole("button", {name: "恢复上传"}).isVisible());
      await host.click("#networkDialog [data-close]");
    }
    phase = "add the fixture";
    assert(new URL(host.url()).origin === base && new URL(guest.url()).origin === base, "Unexpected origin");
    await host.locator("#clipPicker").setInputFiles(fixture);
    let lastStep = -1;
    await until("register the clip", async () => {
      if (g.room?.clips.length) return true;
      if (switching) {
        const message = await host.locator("#clipMessages").textContent();
        const step = Math.floor(Number(message.match(/(\d+)%/)?.[1] || 0) / 25);
        if (step !== lastStep) console.log("Checking file", step * 25 + "%");
        lastStep = step;
        if (await host.locator("#addClips").isEnabled() && message && !message.startsWith("正在校验") &&
            !message.includes("此视频可能需要软件解码")) {
          assert.fail("File registration rejected");
        }
      }
      return false;
    }, switching ? Math.max(120_000, timeout) : timeout);
    const clip = g.room.clips[0];
    assert(clip.size === size && clip.chunkSize === chunkSize, "Unexpected clip size or chunk size");
    assert(clip.preferDirect, "The clip should request direct transfer");
    if (kind === "direct" && !switching && !edge) {
      // Outlast the protocol's eight-second no-progress deadline.
      await sleep(9000);
      await waitMode(pages,direct);
      assert.equal(h.puts.length,0);
      assert.equal(g.gets.length,0);
      const guestId=g.room.members.find(m=>m.name==="Guest").id;
      assert.equal(g.room.clips[0].progress[guestId] || 0,0);
      await host.click("#network");
      await host.getByRole("button", {name: "恢复上传"}).click();
      assert(await host.getByRole("button", {name: "暂停上传"}).isVisible());
      await host.click("#networkDialog [data-close]");
      console.log("PASS intentional P2P pause without relay or false readiness");
    }
    if (switching) {
      const quota = await guest.evaluate(async () => (await navigator.storage.estimate()).quota);
      console.log("Registered", size, "bytes,", clip.ready.length, "chunks, OPFS quota",quota);
      assert(quota >= size, "OPFS quota below fixture size");
    }
    const cached = kind === "switch" ? await switchToRelay(guest, g, h, clip) : [];
    if (kind === "switch") console.log("Switching after", cached.length, "durable chunks");
    if (blocked) await until("signaling dropped", () => blocked() > 0);
    const mode = (blocked && !auto) || kind === "switch" ? relay : direct;
    if (stall) {
      await until("stalled direct reader requested relay", () => g.needs.size > 0);
      assert.deepEqual([...g.needs],[1]);
    }
    await waitMode(pages, mode);
    if (stall) assert(h.signals.some(s => s.retry));
    lastStep = -1;
    let observation = Date.now();
    await until("both members ready", async () => {
      if ((switching || process.env.REVIEW_SMOKE_ICE === "1") && Date.now() - observation > (switching ? 15000 : 5000)) {
        observation = Date.now();
        const view = await guest.evaluate(() => ["networkMode","transferSpeed","receiveStage","receiveBytes","receiveCache"]
          .map(id => document.getElementById(id).textContent));
        console.log("Receiver", ...view, "ready", Object.values(g.room.clips[0].progress), "requests", h.puts.length, g.gets.length);
      }
      const values = Object.values(g.room.clips[0].progress);
      const step = Math.floor(10 * Math.min(...values, 1));
      if (switching && step !== lastStep) console.log("Delivery", step * 10 + "%");
      lastStep = step;
      return values.filter(p => p === 1).length === 2;
    },
      switching ? Math.max(900_000, timeout) : timeout);
    await until("both players decoded", async () => (await Promise.all(pages.map(page =>
      page.locator("#player").evaluate(v => v.readyState >= 2 && v.videoWidth > 0)))).every(Boolean));
    if (kind === "background") {
      assert(await guest.evaluate(() => document.hidden));
      await cover.close();
      await guest.bringToFront();
    }
    phase = "SHA-256";
    const [source, cache] = await Promise.all(pages.map(page => digests(page, size)));
    if (!switching) assert.equal(source[0], createHash("sha256").update(await readFile(fixture)).digest("hex"));
    assert.deepEqual(cache, source, "Guest OPFS SHA-256 differs from source");
    await playback(pages);
    if (switching) {
      await openConnections(guest);
      await guest.locator("#diagnostic summary").click();
      console.log("Receiver", await guest.locator("#diagnosticText").innerText());
      await guest.keyboard.press("Escape");
    }
    const stats = await Promise.all([hostStats, guestStats].map(handle => handle.jsonValue()));
    phase = "transfer verification";
    console.log("Transport", {kind, bytes: size, digests: source.length, dropped: blocked?.() || 0,
      cached: cached.length, missing: g.needs.size, puts: h.puts.length, gets: g.gets.length,
      sender: stats[0], receiver: stats[1]});
    assert(!h.errors && !g.errors, "Uncaught page error");
    assert(!h.gets.length && !g.puts.length, "Only the original holder may upload and only the guest may download");
    const indices = clip.ready.map((_, index) => index);
    if (stall || jitter) assert.equal(pauseCount(),1);
    const recovered = kind === "direct" && g.needs.size > 0;
    const expected = stall ? [1] : kind === "switch" || recovered ? indices.filter(index => g.needs.has(index)) : blocked && !auto ? indices : [];
    if (kind === "switch") {
      assert(expected.length && cached.every(index => !g.needs.has(index)), "A cached chunk was requested again");
    }
    // Progress can advance between reading the bitmap and clicking. Compare
    // the exact final missing set sent in relay_need, including any last ACKs.
    const sorted = values => values.toSorted((a, b) => a - b);
    assert.deepEqual(sorted(h.puts), expected, "Unexpected or duplicate relay PUTs");
    assert.deepEqual(sorted(g.gets), expected, "Unexpected or duplicate relay GETs");
    assert.deepEqual(g.room.clips[0].ready, indices.map(index => expected.includes(index)), "Unexpected server bitmap");
    if (recovered) {
      assert(stats.every(s => s.modes.includes(relay)), "Missing automatic relay indication");
      assert.fail("Delivery verified with " + expected.length + " relay chunks. Direct-only run required.");
    }
    if (blocked) assert(stats.some(s => s.modes.some(m => m.includes("正在连接"))), "Missing connection attempt");
    if (stall) assert(stats.every(s => s.modes.includes(relay)));
    if (!switching) assert(stats.every(s => Object.keys(s.rates).some(m => m.includes(mode))),
      "Missing nonzero sender or receiver speed");
    console.log("PASS", kind, "SHA-256, chunk accounting, playback and pause");
  } finally {
    const results = await Promise.allSettled([leave(guest), leave(host)]);
    await cover?.close();
    await receiver?.close();
    assert(results.every(result => result.status === "fulfilled"), "Failed to leave a test room cleanly");
  }
}

// Pace the real sender at a debugger breakpoint. No application functions
// are replaced and each frame still crosses the negotiated DataChannel.
async function paceFrames(page, base, delay, once) {
  const cdp = await page.context().newCDPSession(page);
  const url = base + "/peer-transport.mjs";
  const code = await (await page.request.get(url)).text();
  const lineNumber = code.split("\n").findIndex(line => line.includes("channel.send(new Uint8Array"));
  assert(lineNumber >= 0);
  await cdp.send("Debugger.enable");
  let sent = 0, pauses = 0;
  cdp.on("Debugger.paused", async () => {
    pauses++;
    sent += 8 * 16384;
    await sleep(delay);
    await cdp.send("Debugger.resume").catch(() => {});
  });
  await cdp.send("Debugger.setBreakpointByUrl", {url, lineNumber, condition:once || "offset % 131072 === 0"});
  return () => once ? pauses : sent - 131072;
}

async function slow(browser, base, kind) {
  assert.equal(new URL(base).hostname, "127.0.0.1");
  const pages = await Promise.all([0, 1].map(() => browser.newPage({viewport: {width: 1366, height: 768}})));
  const [host, guest] = pages;
  const [h, g] = pages.map(observe);
  try {
    await enter(host, base, base, "Host");
    await host.locator("#inviteButton").click();
    const invite = await host.locator("#invite").inputValue();
    const pass = await host.locator("#sharePass").inputValue();
    await host.locator("#inviteDialog [data-close]").click();
    await enter(guest, base, invite, "Guest", pass, kind === "slow-direct");
    await waitMode(pages, kind === "slow-direct" ? direct : relay);
    await guest.locator("#queue").waitFor();
    const sent = kind === "slow-direct" ? await paceFrames(host,base,300) : null;
    const session = await guest.context().newCDPSession(guest);
    await session.send("Network.enable");
    await session.send("Network.emulateNetworkConditionsByRule", {offline:false, matchedNetworkConditions:[
      {urlPattern:"", latency:10, downloadThroughput:320000, uploadThroughput:-1},
    ]});
    await host.locator("#clipPicker").setInputFiles(fixture);
    await until("receiving payload", async () => g.room?.clips[0] &&
      parseFloat((await guest.locator("#transferSpeed").textContent()).split("↓")[1]) > 0);
    const id = g.room.members.find(m => m.name === "Guest").id;
    const sample = async () => {
      const result = await guest.evaluate(async ({id, clip}) => {
        let dir = await navigator.storage.getDirectory();
        for (const name of ["apex-review-room", new URLSearchParams(location.search).get("room"), id, clip]) {
          dir = await dir.getDirectoryHandle(name);
        }
        const bitmap = await (await dir.getFileHandle("bitmap")).getFile();
        const read = selector => document.querySelector(selector).innerText;
        return {bitmap:[...new Uint8Array(await bitmap.arrayBuffer())], stage:read("#mediaStatus"),
          row:read("#clipList"), members:read("#readinessMembers"), speed:read("#transferSpeed"),
          received:Number(document.querySelector("#mediaStatus").dataset.received)};
      }, {id, clip:g.room.clips[0].id});
      console.log(kind, result, sent?.(), await host.locator("#transferSpeed").textContent());
      return result;
    };
    await until("sustained payload", async () => !sent || sent() >= 524288);
    const first = await sample();
    if (process.env.REVIEW_SMOKE_SCREENSHOTS) await guest.screenshot({path:process.env.REVIEW_SMOKE_SCREENSHOTS + "/" + kind + ".png"});
    assert.deepEqual(first.bitmap, [0,0]);
    assert(first.received > 0);
    await until("intra-chunk progress", async () => Number(await guest.locator("#mediaStatus").getAttribute("data-received")) > first.received);
    const next = await sample();
    assert(next.received > first.received && next.received < chunkSize);
    assert.deepEqual(next.bitmap,[0,0]);
    assert.equal(g.room.clips[0].progress[id] || 0, 0);
    await until("cached", () => g.room.clips[0].progress[id] === 1);
    const {size} = await stat(fixture);
    assert.deepEqual(await digests(guest,size),await digests(host,size));
    assert.equal(h.puts.length,kind === "slow-direct" ? 0 : 2);
    assert.equal(g.gets.length,h.puts.length);
    console.log("PASS",kind);
  } finally {
    await Promise.all(pages.map(leave));
  }
}

async function recovery(browser, base, size) {
  assert.equal(new URL(base).hostname, "127.0.0.1");
  const pages = await Promise.all([0,1,2].map(() => browser.newPage({viewport:{width:1366,height:768}})));
  const [host, guest, other] = pages;
  const [h,g,c] = pages.map(observe);
  const shot = async (name, page = host) => {
    const dir = process.env.REVIEW_SMOKE_SCREENSHOTS;
    if (dir) await page.screenshot({path:dir + "/" + name + ".png"});
  };
  try {
    await enter(host,base,base,"Host");
    await host.locator("#inviteButton").click();
    const invite = await host.locator("#invite").inputValue();
    const pass = await host.locator("#sharePass").inputValue();
    await host.keyboard.press("Escape");
    await enter(other,base,invite,"Other",pass);
    await waitMode([host,other],direct);
    let drop = true, dropped = 0;
    const hostID = h.room.host;
    const otherID = h.room.members.find(m => m.name === "Other").id;
    await guest.routeWebSocket("**/socket", route => {
      const server = route.connectToServer();
      function forward(target,message) {
        const frame = JSON.parse(message.toString());
        if (drop && frame.type === "rtc_signal" && (frame.from || frame.to) === hostID) {
          dropped++;
          return;
        }
        target.send(message);
      }
      route.onMessage(message => forward(server,message));
      server.onMessage(message => forward(route,message));
    });
    await enter(guest,base,invite,"Guest",pass);
    await waitMode([host], "直连 + 中转");
    assert(dropped > 0);
    const cdp = await guest.context().newCDPSession(guest);
    await cdp.send("Network.emulateNetworkConditionsByRule", {offline:false, matchedNetworkConditions:[
      {urlPattern:"", latency:10, downloadThroughput:380000, uploadThroughput:-1},
    ]});
    await host.locator("#clipPicker").setInputFiles(fixture);
    await openConnections(host);
    const row = host.locator("#peerRoutes li").filter({hasText:"Guest"});
    const action = row.getByRole("button",{name:"重新尝试直连"});
    const bytes = async () => Number(await guest.locator("#mediaStatus").getAttribute("data-received"));
    await until("relay bytes",async () => await bytes() > 0);
    await shot("retry-before");
    const first = await bytes();
    await action.click();
    await row.getByText("中转中，正在重试直连").waitFor();
    await shot("retry-pending");
    await until("relay advances during retry",async () => await bytes() > first);
    const next = await bytes();
    await action.waitFor();
    await shot("retry-failed");
    assert((await row.innerText()).includes("建连超时"));
    await until("relay completed after retry failure",() => Object.values(h.room.clips[0].progress).filter(x=>x===1).length===3);
    assert.deepEqual(await digests(host,size),await digests(guest,size));
    assert.deepEqual(g.gets.toSorted(),[0,1]);
    assert.deepEqual(h.puts.toSorted(),[0,1]);
    await cdp.send("Network.emulateNetworkConditionsByRule", {offline:false, matchedNetworkConditions:[]});
    drop = false;
    await host.keyboard.press("Escape");
    await host.locator("#roster").click();
    const target = host.locator("#members li").filter({hasText:"Guest"});
    await target.getByText(relay,{exact:true}).waitFor();
    await shot("member-retry");
    await target.locator(".retry-direct").click();
    await target.getByText(direct,{exact:true}).waitFor();
    assert(await target.locator(".retry-direct").isHidden());
    await openConnections(host, "#memberNetwork");
    await row.getByText(direct,{exact:true}).waitFor();
    await host.locator("#diagnostic summary").click();
    await shot("retry-restored");
    const report = await host.locator("#diagnosticText").innerText();
    assert(!report.includes(hostID) && !report.includes(otherID) && !report.includes(pass));
    console.log(report);
    await host.keyboard.press("Escape");
    await waitMode(pages,direct);
    const longName = "联机复盘-" + "决赛圈多人视角-".repeat(7) + "demo-apex-clip.mp4";
    await host.locator("#clipPicker").setInputFiles({name:longName,mimeType:"video/mp4",buffer:await readFile(fixture)});
    await until("second clip registered", () => h.room.clips.length===2);
    await until("second clip delivered",() => Object.values(h.room.clips[1].progress).filter(x=>x===1).length===3)
      .catch(async error => {
        for (const page of pages) console.log(await page.locator("#clipList").innerText(),await page.locator("#networkMode").innerText());
        throw error;
      });
    assert.deepEqual(g.gets.toSorted(),[0,1]);
    assert.deepEqual(h.puts.toSorted(),[0,1]);
    assert.equal(c.gets.length,0);
    assert.equal(c.needs.size,0);
    assert.equal(h.signals.filter(s => s.id===otherID && s.offer).length,1);
    assert.equal(h.signals.filter(s => s.id===otherID && s.retry).length,0);
    assert(!h.errors && !c.errors && !g.errors);
    await playback([host,guest]);
    await shot("focus");
    await host.locator("#queue").waitFor();
    await host.locator("#analysisToggle").click();
    await host.locator("#filmstrip canvas").nth(13).waitFor();
    assert((await host.locator(".clip-select").last().getAttribute("title")).includes(longName));
    for (const [width,height] of [[1366,768],[1920,1080],[2560,1440],[760,800],[2520,1080]]) {
      await host.setViewportSize({width,height});
      await shot("room-"+width);
      assert(await host.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    }
    await host.setViewportSize({width:1366,height:768});
    const zoom = await host.context().newCDPSession(host);
    await zoom.send("Emulation.setPageScaleFactor",{pageScaleFactor:1.25});
    await host.waitForFunction(() => visualViewport.scale > 1.2);
    await shot("zoom");
    await zoom.send("Emulation.resetPageScaleFactor");
    await host.waitForFunction(() => visualViewport.scale === 1);
    console.log("Verified retry: dropped",dropped,"relay during retry",first,next,"third peer uninterrupted, second clip direct, five viewports and zoom");
  } finally {
    phase = "leave retry room";
    await Promise.all(pages.map(leave));
  }
  console.log("PASS retry");
}

async function main() {
  assert(address, "Usage: node review-room/tests/p2p-smoke.mjs URL [site/demo-apex-clip.mp4 | loopback-only.mkv]");
  const base = origin(address, switching);
  const cdp = endpoint && origin(endpoint, switching);
  assert(Number.isSafeInteger(timeout) && timeout > 0, "Invalid REVIEW_SMOKE_TIMEOUT_MS");
  const {size} = await stat(fixture);
  assert(switching ? size > 4 * chunkSize && size <= 2_000_000_000 :
    /\.mp4$/i.test(fixture) && size > chunkSize && size <= 64 * 1024 ** 2, "Expected a short MP4 or a loopback-only multi-chunk MKV");
  phase = "launch Chrome";
  if (background) assert(cdp && new URL(cdp).hostname === "127.0.0.1", "Expected REVIEW_SMOKE_BACKGROUND_CDP");
  const browser = await chromium.launch({channel: "chrome", args: pin ? ["--ignore-certificate-errors-spki-list=" + pin] : []});
  let edge;
  try {
    if (cdp) {
      phase = "connect to Edge";
      edge = await chromium.connectOverCDP(cdp, {noDefaults: true, timeout});
      assert(edge.contexts()[0], "Expected a running Edge profile");
    }
    if (["online","initial","stall","jitter","background"].includes(retryCase)) {
      assert(!switching && (!edge || background || retryCase === "initial") && new URL(base).hostname === "127.0.0.1");
      return await scenario(browser,edge,base,size,retryCase);
    }
    if (retryCase === "retry") return await recovery(browser, base, size);
    if (retryCase === "slow") {
      for (const kind of ["slow-direct", "slow-relay"]) await slow(browser, base, kind).catch(report);
      return;
    }
    const cases = switching ? ["switch", "direct"] : ["direct", "timeout"];
    if (retryCase) assert(cases.includes(retryCase), "Unknown case for this fixture");
    if (!retryCase && !switching && !edge) await mixed(browser, base, size).catch(report);
    for (const kind of retryCase ? [retryCase] : switching ? ["switch"] : cases) {
      // Even when the real network prevents P2P, independently exercise fallback.
      await scenario(browser, edge, base, size, kind).catch(report);
    }
  } finally {
    // CDP close disconnects Playwright. Never close the existing Edge context.
    await Promise.all([edge?.close(), browser.close()]);
  }
}

function report(error) {
  // Playwright call logs can contain the invitation, passphrase or creation key.
  console.error("FAIL", phase, error.code === "ERR_ASSERTION" ? error.message.split("\n")[0] : error.name);
  process.exitCode = 1;
}

main().catch(report);
