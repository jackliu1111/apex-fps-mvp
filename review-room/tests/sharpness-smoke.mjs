// End-to-end 1080p/4K video sharpness, compositor hygiene, and brush-alignment
// regression check against a live review-room server.
// Usage: node review-room/tests/sharpness-smoke.mjs http://127.0.0.1:8080
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync, inflateSync } from "node:zlib";
import { chromium } from "playwright-core";

const base = process.argv[2];
if (!base) throw new Error("Usage: node review-room/tests/sharpness-smoke.mjs http://127.0.0.1:8080");
const address = new URL(base);
assert(["localhost", "127.0.0.1", "[::1]"].includes(address.hostname));
assert(["http:", "https:"].includes(address.protocol));
const screenshotPath = process.env.SHARPNESS_SCREENSHOT_PATH || "";

const crcTable = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  crcTable[i] = c >>> 0;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(tag, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(tag, 4, 4, "ascii");
  const body = Buffer.concat([head.subarray(4), data]);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([head, data, tail]);
}
function encodePatternPNG(width, height) {
  const halfW = width >> 1, halfH = height >> 1;
  const v1Left = Buffer.alloc(halfW * 3);
  for (let x = 0; x < halfW; x++) {
    const v = (x & 1) === 0 ? 235 : 20;
    v1Left[x * 3] = v1Left[x * 3 + 1] = v1Left[x * 3 + 2] = v;
  }
  const h1Even = Buffer.alloc(halfW * 3, 235);
  const h1Odd = Buffer.alloc(halfW * 3, 20);
  const chkEven = v1Left;
  const chkOdd = Buffer.alloc(halfW * 3);
  for (let x = 0; x < halfW; x++) {
    const v = (x & 1) === 0 ? 20 : 235;
    chkOdd[x * 3] = chkOdd[x * 3 + 1] = chkOdd[x * 3 + 2] = v;
  }
  const gridLine = Buffer.alloc(halfW * 3, 240);
  const gridRow = Buffer.alloc(halfW * 3, 16);
  for (let x = 0; x < halfW; x += 20) gridRow[x * 3] = gridRow[x * 3 + 1] = gridRow[x * 3 + 2] = 240;

  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const off = y * stride;
    raw[off] = 0;
    if (y < halfH) {
      v1Left.copy(raw, off + 1);
      ((y & 1) === 0 ? h1Even : h1Odd).copy(raw, off + 1 + halfW * 3);
    } else {
      ((y & 1) === 0 ? chkEven : chkOdd).copy(raw, off + 1);
      (y % 20 === 0 ? gridLine : gridRow).copy(raw, off + 1 + halfW * 3);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 1 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}
function decodePNG(buf) {
  let pos = 8, width = 0, height = 0, colorType = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === "IHDR") { width = data.readUInt32BE(0); height = data.readUInt32BE(4); colorType = data[9]; }
    else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
  }
  const bpp = colorType === 6 ? 4 : 3;
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const pixels = new Uint8Array(width * height * bpp);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)], rowIn = y * (stride + 1) + 1, rowOut = y * stride;
    for (let x = 0; x < stride; x++) {
      const val = raw[rowIn + x];
      const a = x >= bpp ? pixels[rowOut + x - bpp] : 0;
      const b = y > 0 ? pixels[rowOut - stride + x] : 0;
      const c = y > 0 && x >= bpp ? pixels[rowOut - stride + x - bpp] : 0;
      pixels[rowOut + x] = (filter === 0 ? val : filter === 1 ? val + a : filter === 2 ? val + b : filter === 3 ? val + ((a + b) >> 1) : val + paeth(a, b, c)) & 255;
    }
  }
  return { width, height, bpp, pixels };
}
function luma(png, x, y) {
  const i = (y * png.width + x) * png.bpp;
  return 0.299 * png.pixels[i] + 0.587 * png.pixels[i + 1] + 0.114 * png.pixels[i + 2];
}
function measurePattern(png, rect) {
  const sample = (nx0, ny0, nx1, ny1, axis) => {
    const x0 = Math.max(1, Math.min(png.width - 2, Math.round(rect.left + rect.width * nx0)));
    const x1 = Math.max(x0 + 2, Math.min(png.width - 2, Math.round(rect.left + rect.width * nx1)));
    const y0 = Math.max(1, Math.min(png.height - 2, Math.round(rect.top + rect.height * ny0)));
    const y1 = Math.max(y0 + 2, Math.min(png.height - 2, Math.round(rect.top + rect.height * ny1)));
    let sum = 0, n = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const v = luma(png, x, y);
        sum += axis === "x" ? Math.abs(luma(png, x + 1, y) - v) : Math.abs(luma(png, x, y + 1) - v);
        n++;
      }
    }
    return +(sum / Math.max(1, n)).toFixed(2);
  };
  return {
    v1px: sample(0.05, 0.08, 0.45, 0.42, "x"),
    h1px: sample(0.55, 0.08, 0.95, 0.42, "y"),
  };
}
function diffRegion(a, b, rect) {
  assert.equal(a.width, b.width);
  assert.equal(a.height, b.height);
  const x0 = Math.max(0, Math.floor(rect.left));
  const y0 = Math.max(0, Math.floor(rect.top));
  const x1 = Math.min(a.width, Math.ceil(rect.left + rect.width));
  const y1 = Math.min(a.height, Math.ceil(rect.top + rect.height));
  let diffPixels = 0, maxDiff = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const ia = (y * a.width + x) * a.bpp;
      const ib = (y * b.width + x) * b.bpp;
      const d = Math.max(
        Math.abs(a.pixels[ia] - b.pixels[ib]),
        Math.abs(a.pixels[ia + 1] - b.pixels[ib + 1]),
        Math.abs(a.pixels[ia + 2] - b.pixels[ib + 2])
      );
      if (d > 0) diffPixels++;
      if (d > maxDiff) maxDiff = d;
    }
  }
  return { diffPixels, maxDiff };
}
async function generatePatternMP4(dir, name, width, height, seconds) {
  const pngPath = join(dir, `${name}.png`);
  const mp4Path = join(dir, `${name}.mp4`);
  await writeFile(pngPath, encodePatternPNG(width, height));
  execFileSync("ffmpeg", [
    "-y", "-loop", "1", "-i", pngPath, "-t", String(seconds), "-r", "30",
    "-c:v", "libx264", "-g", "1", "-profile:v", "high", "-pix_fmt", "yuv420p", "-qp", "8",
    "-movflags", "+faststart", mp4Path,
  ], { stdio: "ignore" });
  return mp4Path;
}
async function startNativeServer(files) {
  const server = http.createServer((req, res) => {
    const buf = files[req.url];
    if (buf) {
      res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": buf.length, "Accept-Ranges": "bytes" });
      res.end(buf);
      return;
    }
    const video = new URL(req.url, "http://127.0.0.1").searchParams.get("v") || "/1080p.mp4";
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><style>
      html,body{margin:0;padding:0;width:100%;height:100%;background:#090a0e;overflow:hidden}
      video{display:block;width:100%;height:100%;object-fit:contain}
    </style></head><body><video id="player" src="${video}" playsinline preload="auto" muted></video></body></html>`);
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, stop: () => new Promise(r => server.close(r)) };
}
async function videoContentPhys(page) {
  return page.locator("#player").evaluate(v => {
    const box = v.getBoundingClientRect();
    const scale = Math.min(box.width / v.videoWidth, box.height / v.videoHeight);
    const width = v.videoWidth * scale, height = v.videoHeight * scale;
    const dpr = window.devicePixelRatio || 1;
    const css = { left: box.left + (box.width - width) / 2, top: box.top + (box.height - height) / 2, width, height };
    return {
      dpr,
      videoWidth: v.videoWidth,
      videoHeight: v.videoHeight,
      css,
      phys: { left: css.left * dpr, top: css.top * dpr, width: css.width * dpr, height: css.height * dpr },
    };
  });
}
async function layerNodes(page) {
  const cdp = await page.context().newCDPSession(page);
  let layers = [];
  cdp.on("LayerTree.layerTreeDidChange", ({ layers: next }) => { if (next) layers = next; });
  await cdp.send("LayerTree.enable");
  await cdp.send("DOM.enable");
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  await page.waitForTimeout(80);
  const items = [];
  for (const l of layers) {
    let id = "", tag = "";
    if (l.backendNodeId) {
      try {
        const { node } = await cdp.send("DOM.describeNode", { backendNodeId: l.backendNodeId });
        tag = node.localName || node.nodeName || "";
        if (node.attributes) {
          for (let i = 0; i < node.attributes.length; i += 2) {
            if (node.attributes[i] === "id") id = node.attributes[i + 1];
          }
        }
      } catch {}
    }
    items.push({ tag, id, width: l.width, height: l.height, draws: !!l.drawsContent });
  }
  await cdp.detach();
  return items;
}
async function enterRoom(page, name, pass = "") {
  await page.locator("#directEnabled").uncheck();
  await page.locator("#name").fill(name);
  if (pass) await page.locator("#pass").fill(pass);
  await page.locator("#submit").click();
  await page.locator("#room").waitFor({ state: "visible" });
}
async function leave(page) {
  if (!page || page.isClosed()) return;
  try {
    if (!await page.locator("#room").isVisible()) return;
    if (await page.locator("dialog[open]").count()) await page.keyboard.press("Escape");
    if (await page.evaluate(() => !!document.fullscreenElement)) await page.evaluate(() => document.exitFullscreen());
    if (await page.locator("body.theater").count()) await page.keyboard.press("Escape");
    await page.locator("#leave").click();
    await page.locator("#entry").waitFor();
  } finally {
    await page.close();
  }
}

const workDir = await mkdtemp(join(tmpdir(), "review-room-sharpness-"));
const clip1080 = await generatePatternMP4(workDir, "pattern-1080p", 1920, 1080, 6);
const clip4k = await generatePatternMP4(workDir, "pattern-4k", 3840, 2160, 4);
const buf1080 = await readFile(clip1080);
const buf4k = await readFile(clip4k);
const hash1080 = createHash("sha256").update(buf1080).digest("hex");

const native = await startNativeServer({ "/1080p.mp4": buf1080, "/4k.mp4": buf4k });
const browser = await chromium.launch({ channel: "chrome" });
const errors = [];

try {
  // 1. Byte integrity (Host local File + Guest OPFS Blob URL) & 1080p sharpness across DPIs & modes
  const dpis = [
    { name: "1080p@1x", viewport: { width: 1920, height: 1080 }, dpr: 1, expectPhys: [1920, 1080], expect1to1: true },
    { name: "1080p@1.25x", viewport: { width: 1536, height: 864 }, dpr: 1.25, expectPhys: [1920, 1080], expect1to1: true },
    { name: "1080p@1.5x", viewport: { width: 1280, height: 720 }, dpr: 1.5, expectPhys: [1920, 1080], expect1to1: true },
    { name: "MacRetina@2x", viewport: { width: 1440, height: 900 }, dpr: 2, expectPhys: [2880, 1620], expect1to1: false },
  ];

  for (const cfg of dpis) {
    const nCtx = await browser.newContext({ viewport: cfg.viewport, deviceScaleFactor: cfg.dpr });
    const hCtx = await browser.newContext({ viewport: cfg.viewport, deviceScaleFactor: cfg.dpr });
    const nPage = await nCtx.newPage();
    const hPage = await hCtx.newPage();
    hPage.on("pageerror", e => errors.push(e.message));

    await nPage.goto(`${native.url}/?v=/1080p.mp4`);
    await nPage.locator("#player").evaluate(v => new Promise(r => v.readyState >= 2 ? r() : v.addEventListener("loadeddata", r, { once: true })));
    await nPage.waitForTimeout(100);
    const nativeRect = await videoContentPhys(nPage);
    const nativePng = decodePNG(await nPage.screenshot({ type: "png", scale: "device" }));
    const nativeSharp = measurePattern(nativePng, nativeRect.phys);

    await hPage.goto(base);
    await enterRoom(hPage, "Host");

    let gCtx, gPage;
    if (cfg.name === "1080p@1x") {
      await hPage.locator("#inviteButton").click();
      await hPage.locator("#inviteDialog").waitFor();
      const invite = await hPage.locator("#invite").inputValue();
      const pass = await hPage.locator("#sharePass").inputValue();
      await hPage.locator("#inviteDialog [data-close]").click();
      gCtx = await browser.newContext({ viewport: cfg.viewport, deviceScaleFactor: cfg.dpr });
      gPage = await gCtx.newPage();
      gPage.on("pageerror", e => errors.push(e.message));
      await gPage.goto(invite);
      await enterRoom(gPage, "Guest", pass);
    }

    await hPage.locator("#clipPicker").setInputFiles(clip1080);
    await hPage.waitForFunction(() => {
      const v = document.querySelector("#player");
      return v && !v.hidden && v.readyState >= 2 && v.videoWidth === 1920 && v.videoHeight === 1080;
    });
    if (gPage) {
      await gPage.waitForFunction(() => {
        const v = document.querySelector("#player");
        return v && !v.hidden && v.readyState >= 2 && v.videoWidth === 1920 && v.videoHeight === 1080;
      });
      for (const [who, p] of [["host", hPage], ["guest OPFS", gPage]]) {
        const digest = await p.locator("#player").evaluate(async v => {
          const buf = await (await fetch(v.currentSrc)).arrayBuffer();
          return [...new Uint8Array(await crypto.subtle.digest("SHA-256", buf))]
            .map(b => b.toString(16).padStart(2, "0")).join("");
        });
        assert.equal(digest, hash1080, `${who} media bytes must match original SHA-256`);
      }
    }
    await hPage.waitForTimeout(350);

    // Window mode must match native video placed at the exact same container box
    const winBox = await hPage.locator("#player").evaluate(v => {
      const b = v.getBoundingClientRect();
      return { left: b.left, top: b.top, width: b.width, height: b.height };
    });
    const winRect = await videoContentPhys(hPage);
    await nPage.evaluate(r => {
      const v = document.querySelector("#player");
      Object.assign(v.style, { position: "fixed", left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
    }, winBox);
    await nPage.waitForTimeout(80);
    const winNativePng = decodePNG(await nPage.screenshot({ type: "png", scale: "device" }));
    const winRrPng = decodePNG(await hPage.screenshot({ type: "png", scale: "device" }));
    const winDiff = diffRegion(winNativePng, winRrPng, {
      left: winRect.phys.left + 4, top: winRect.phys.top + 4,
      width: winRect.phys.width - 8, height: winRect.phys.height - 8,
    });
    assert.equal(winDiff.diffPixels, 0, `${cfg.name} window mode must match native pixel-for-pixel`);

    // Enter Theater mode while PAUSED
    const targetPage = gPage || hPage;
    await targetPage.locator("#theater").click();
    await targetPage.locator("body.theater").waitFor();
    await targetPage.waitForTimeout(250);
    if (screenshotPath && cfg.name === "1080p@1x") {
      await targetPage.screenshot({ path: screenshotPath, type: "png", scale: "device" });
    }

    const assertMatchesNative = async (label, checkFullFrame = false) => {
      const rect = await videoContentPhys(targetPage);
      assert(Math.abs(rect.phys.width - cfg.expectPhys[0]) < 1, `${cfg.name} ${label}: expected phys width ${cfg.expectPhys[0]}, got ${rect.phys.width}`);
      assert(Math.abs(rect.phys.height - cfg.expectPhys[1]) < 1, `${cfg.name} ${label}: expected phys height ${cfg.expectPhys[1]}, got ${rect.phys.height}`);
      const png = decodePNG(await targetPage.screenshot({ type: "png", scale: "device" }));
      const sharp = measurePattern(png, rect.phys);
      assert(sharp.v1px >= nativeSharp.v1px * 0.99, `${cfg.name} ${label}: v1px ${sharp.v1px} < native ${nativeSharp.v1px}`);
      assert(sharp.h1px >= nativeSharp.h1px * 0.99, `${cfg.name} ${label}: h1px ${sharp.h1px} < native ${nativeSharp.h1px}`);
      // Compare top 65% unobstructed region (or 100% when idle) directly against native full-viewport PNG
      const cmpRect = checkFullFrame
        ? rect.phys
        : { left: rect.phys.left, top: rect.phys.top, width: rect.phys.width, height: rect.phys.height * 0.65 };
      const diff = diffRegion(nativePng, png, cmpRect);
      assert.equal(diff.diffPixels, 0, `${cfg.name} ${label}: pixel mismatch vs native (${JSON.stringify(diff)})`);
    };

    await assertMatchesNative("theater-paused");

    // Open fine-review filmstrip while paused in theater mode: video must NOT shrink or blur!
    await targetPage.locator("#analysisToggle").click();
    await targetPage.waitForTimeout(200);
    await assertMatchesNative("theater-paused-filmstrip");
    await targetPage.locator("#analysisToggle").click();

    // Non-H.264 warning message in #clipMessages must NOT shrink theater mode!
    await targetPage.evaluate(() => {
      const msg = document.getElementById("clipMessages");
      msg.textContent = "clip.mkv · 此视频可能需要软件解码，部分设备播放会卡顿";
      msg.hidden = false;
    });
    await targetPage.waitForTimeout(150);
    await assertMatchesNative("theater-paused-with-clipMessages");
    await targetPage.evaluate(() => { document.getElementById("clipMessages").hidden = true; });

    // Paused without brush/strokes: #brushCanvas must be hidden & absent from compositor layers
    assert.equal(await targetPage.locator("#brushCanvas").evaluate(c => c.hidden && c.width === 0 && c.height === 0), true,
      `${cfg.name}: idle #brushCanvas must be hidden with 0x0 backing store`);
    if (cfg.name === "1080p@1x") {
      const pausedLayers = await layerNodes(targetPage);
      assert(!pausedLayers.some(l => l.id === "brushCanvas"), "paused view without brush/strokes must not composite #brushCanvas");
    }

    // Play in theater mode and verify idle compositor hygiene + 100% full-frame zero-diff
    if (cfg.name === "1080p@1x") {
      await targetPage.mouse.move(10, 10);
      await hPage.locator("#playToggle").click();
      await targetPage.waitForFunction(() => document.querySelector("#cinema").classList.contains("idle"), null, { timeout: 6000 });
      await targetPage.waitForTimeout(300);
      await assertMatchesNative("theater-playing-idle", true);
      const idleLayers = await layerNodes(targetPage);
      assert(!idleLayers.some(l => l.id === "brushCanvas"), "playing theater must not composite #brushCanvas");
      assert(!idleLayers.some(l => l.id === "playbackControls"), "idle theater must remove #playbackControls from compositor layers");
      assert.equal(await targetPage.locator("#cinema").evaluate(el => getComputedStyle(el).boxShadow), "none", "theater #cinema must have no box-shadow");
      await hPage.locator("#playToggle").click();
      await targetPage.waitForFunction(() => !document.querySelector("#cinema").classList.contains("running"));
    }

    // Fullscreen mode (paused & playing+idle)
    await targetPage.keyboard.press("f");
    await targetPage.waitForFunction(() => document.fullscreenElement?.id === "cinema");
    await targetPage.waitForTimeout(250);
    await assertMatchesNative("fullscreen-paused");
    assert.equal(await targetPage.locator("#cinema").evaluate(el => getComputedStyle(el).boxShadow), "none", "fullscreen #cinema must have no box-shadow");
    if (cfg.name === "1080p@1x") {
      const fsLayers = await layerNodes(targetPage);
      assert(!fsLayers.some(l => l.id === "brushCanvas"), "fullscreen paused without brush must not composite #brushCanvas");
      assert(!fsLayers.some(l => l.id === "cinema" && (l.width > 1920 || l.height > 1080)), "fullscreen #cinema layer must not exceed viewport");
    }
    await targetPage.evaluate(() => document.exitFullscreen());
    await targetPage.waitForFunction(() => !document.fullscreenElement);

    console.log(`PASS ${cfg.name} (native v1px=${nativeSharp.v1px}, h1px=${nativeSharp.h1px}, 0 pixel diff in window/theater/fullscreen)`);
    await leave(gPage);
    await leave(hPage);
    await gCtx?.close();
    await hCtx.close();
    await nCtx.close();
  }

  // 2. 4K (3840x2160) sharpness at 4K@2x (1920x1080 DPR 2)
  {
    const nCtx = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 2 });
    const hCtx = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 2 });
    const nPage = await nCtx.newPage();
    const hPage = await hCtx.newPage();
    hPage.on("pageerror", e => errors.push(e.message));
    await nPage.goto(`${native.url}/?v=/4k.mp4`);
    await nPage.locator("#player").evaluate(v => new Promise(r => v.readyState >= 2 ? r() : v.addEventListener("loadeddata", r, { once: true })));
    await nPage.waitForTimeout(100);
    const nativePng = decodePNG(await nPage.screenshot({ type: "png", scale: "device" }));
    const nativeSharp = measurePattern(nativePng, { left: 0, top: 0, width: 3840, height: 2160 });

    await hPage.goto(base);
    await enterRoom(hPage, "Host4K");
    await hPage.locator("#clipPicker").setInputFiles(clip4k);
    await hPage.waitForFunction(() => {
      const v = document.querySelector("#player");
      return v && !v.hidden && v.readyState >= 2 && v.videoWidth === 3840 && v.videoHeight === 2160;
    });
    await hPage.waitForTimeout(350);

    await hPage.locator("#theater").click();
    await hPage.locator("body.theater").waitFor();
    await hPage.waitForTimeout(250);
    const rect4k = await videoContentPhys(hPage);
    assert(Math.abs(rect4k.phys.width - 3840) < 1 && Math.abs(rect4k.phys.height - 2160) < 1,
      `4K theater paused expected 3840x2160, got ${rect4k.phys.width}x${rect4k.phys.height}`);
    const rr4kPng = decodePNG(await hPage.screenshot({ type: "png", scale: "device" }));
    const rr4kSharp = measurePattern(rr4kPng, rect4k.phys);
    assert(rr4kSharp.v1px >= nativeSharp.v1px * 0.99, `4K v1px ${rr4kSharp.v1px} < native ${nativeSharp.v1px}`);
    assert.equal(diffRegion(nativePng, rr4kPng, { left: 0, top: 0, width: 3840, height: 1400 }).diffPixels, 0,
      "4K theater paused top region must match native 4K pixel-for-pixel");
    console.log(`PASS 4K@2x (3840x2160 exact 1:1, v1px=${rr4kSharp.v1px}, 0 pixel diff vs native)`);
    await leave(hPage);
    await hCtx.close();
    await nCtx.close();
  }

  // 3. Paused-frame brush alignment across Fullscreen (1.5x DPI), Theater (2x DPI), and 21:9 Window (1.25x DPI)
  {
    const hCtx = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1.5 });
    const gCtx = await browser.newContext({ viewport: { width: 1441, height: 901 }, deviceScaleFactor: 1.25 });
    const host = await hCtx.newPage();
    const guest = await gCtx.newPage();
    for (const p of [host, guest]) p.on("pageerror", e => errors.push(e.message));

    await host.goto(base);
    await enterRoom(host, "BrushHost");
    await host.locator("#inviteButton").click();
    await host.locator("#inviteDialog").waitFor();
    const invite = await host.locator("#invite").inputValue();
    const pass = await host.locator("#sharePass").inputValue();
    await host.locator("#inviteDialog [data-close]").click();

    await guest.goto(invite);
    await enterRoom(guest, "BrushGuest", pass);
    await host.locator("#clipPicker").setInputFiles(clip1080);
    await Promise.all([host, guest].map(p => p.waitForFunction(() => {
      const v = document.querySelector("#player");
      return v && !v.hidden && v.readyState >= 2 && v.videoWidth === 1920;
    })));
    await host.waitForTimeout(300);

    // Host enters Fullscreen at 1.5x DPI and enables brush
    await host.keyboard.press("f");
    await host.waitForFunction(() => document.fullscreenElement?.id === "cinema");
    await host.locator("#brushToggle").click();
    await host.waitForFunction(() => !document.getElementById("brushCanvas").hidden && document.getElementById("brushCanvas").dataset.active === "true");
    assert.equal(await host.locator("#brushCanvas").evaluate(c => getComputedStyle(c).objectFit), "fill",
      "#brushCanvas must use object-fit: fill to match DPR backing transform");

    const hostFrame = (await videoContentPhys(host)).css;
    // Draw diagonal stroke from (0.20, 0.30) to (0.60, 0.90) crossing into bottom area!
    await host.mouse.move(hostFrame.left + hostFrame.width * 0.20, hostFrame.top + hostFrame.height * 0.30);
    await host.mouse.down();
    await host.waitForFunction(() =>
      document.getElementById("brushCanvas").dataset.drawing === "true" &&
      getComputedStyle(document.getElementById("playbackControls")).pointerEvents === "none"
    );
    await host.mouse.move(hostFrame.left + hostFrame.width * 0.60, hostFrame.top + hostFrame.height * 0.90, { steps: 10 });
    await host.mouse.up();
    await host.waitForFunction(() => !document.getElementById("brushCanvas").dataset.drawing);

    const checkGuestPainted = async (nx, ny, mode) => {
      await guest.waitForFunction(({ nx, ny }) => {
        const video = document.getElementById("player");
        const canvas = document.getElementById("brushCanvas");
        if (canvas.hidden || !canvas.width || !canvas.height) return false;
        const vb = video.getBoundingClientRect();
        const s = Math.min(vb.width / video.videoWidth, vb.height / video.videoHeight);
        const vw = video.videoWidth * s, vh = video.videoHeight * s;
        const x = vb.left + (vb.width - vw) / 2 + vw * nx;
        const y = vb.top + (vb.height - vh) / 2 + vh * ny;
        const cb = canvas.getBoundingClientRect();
        const px = Math.round((x - cb.left) * canvas.width / cb.width);
        const py = Math.round((y - cb.top) * canvas.height / cb.height);
        const data = canvas.getContext("2d").getImageData(Math.max(0, px - 2), Math.max(0, py - 2), 5, 5).data;
        for (let i = 3; i < data.length; i += 4) if (data[i] > 0) return true;
        return false;
      }, { nx, ny }, { timeout: 4000 });
      assert.equal(await guest.locator("#brushCanvas").evaluate(c => getComputedStyle(c).objectFit), "fill",
        `${mode}: guest #brushCanvas must use object-fit: fill`);
    };

    // Guest in window mode (1441x901 @ 1.25x fractional DPR!)
    await checkGuestPainted(0.40, 0.60, "window-1.25x");
    await checkGuestPainted(0.55, 0.825, "window-1.25x-bottom");

    // Guest switches to Theater mode: stroke stays exact!
    await guest.locator("#theater").click();
    await guest.locator("body.theater").waitFor();
    await checkGuestPainted(0.40, 0.60, "theater-1.25x");

    // Guest switches back to Window with 21:9 pillarbox: stroke stays exact!
    await guest.keyboard.press("Escape");
    await guest.locator("#videoStage").evaluate(stage => {
      stage.style.flex = "none";
      stage.style.aspectRatio = "21 / 9";
    });
    await checkGuestPainted(0.40, 0.60, "window-21:9-1.25x");

    // Resume playback -> strokes clear and #brushCanvas hides again on both host & guest!
    await host.locator("#playToggle").click();
    await Promise.all([host, guest].map(p => p.waitForFunction(() => {
      const c = document.getElementById("brushCanvas");
      return c.hidden && c.width === 0 && c.height === 0;
    })));
    console.log("PASS brush alignment across fullscreen(1.5x), theater(1.25x), 21:9 window, drawing control-fade, and hide-on-play");

    await leave(guest);
    await leave(host);
    await gCtx.close();
    await hCtx.close();
  }

  assert.deepEqual(errors, [], "Unexpected page errors");
} finally {
  await browser.close();
  await native.stop();
  await rm(workDir, { recursive: true, force: true });
}
