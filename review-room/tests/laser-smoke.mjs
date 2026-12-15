// End-to-end multi-member live laser pointer verification against a live review-room server.
// Usage: node review-room/tests/laser-smoke.mjs http://127.0.0.1:8080 [site/demo-apex-clip.mp4]
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const [base, fixture = fileURLToPath(new URL("../../site/demo-apex-clip.mp4", import.meta.url))] = process.argv.slice(2);
if (!base) throw new Error("Usage: node review-room/tests/laser-smoke.mjs http://127.0.0.1:8080 [site/demo-apex-clip.mp4]");

const windowShot = process.env.LASER_WINDOW_SCREENSHOT || "";
const theaterShot = process.env.LASER_THEATER_SCREENSHOT || "";
const timeoutMs = Number(process.env.REVIEW_SMOKE_TIMEOUT_MS || 30000);

async function until(label, predicate, limit = timeoutMs) {
  const deadline = Date.now() + limit;
  do {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 40));
  } while (Date.now() < deadline);
  throw new Error("Timed out: " + label);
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
    if (await page.locator("#laserToggle").getAttribute("aria-pressed") === "true") {
      await page.locator("#laserToggle").click();
    }
    if (await page.locator("body.theater").count()) await page.locator("#theater").click();
    await page.locator("#leave").click();
    await page.locator("#entry").waitFor();
  } finally {
    await page.close();
  }
}

async function videoContentBox(page) {
  return page.locator("#player").evaluate(video => {
    const box = video.getBoundingClientRect();
    const scale = Math.min(box.width / video.videoWidth, box.height / video.videoHeight);
    const width = video.videoWidth * scale;
    const height = video.videoHeight * scale;
    return {
      left: box.left + (box.width - width) / 2,
      top: box.top + (box.height - height) / 2,
      width,
      height,
    };
  });
}

async function sampleCanvasPixel(page, canvasId, nx, ny, radius = 5) {
  const frame = await videoContentBox(page);
  return page.locator(`#${canvasId}`).evaluate((canvas, { x, y, r }) => {
    if (canvas.hidden || !canvas.width || !canvas.height) return { painted: false, r: 0, g: 0, b: 0, a: 0 };
    const box = canvas.getBoundingClientRect();
    if (!box.width || !box.height) return { painted: false, r: 0, g: 0, b: 0, a: 0 };
    const px = Math.round((x - box.left) * canvas.width / box.width);
    const py = Math.round((y - box.top) * canvas.height / box.height);
    const sx = Math.max(0, px - r);
    const sy = Math.max(0, py - r);
    const sw = Math.min(canvas.width - sx, r * 2 + 1);
    const sh = Math.min(canvas.height - sy, r * 2 + 1);
    if (sw <= 0 || sh <= 0) return { painted: false, r: 0, g: 0, b: 0, a: 0 };
    const data = canvas.getContext("2d").getImageData(sx, sy, sw, sh).data;
    let best = { painted: false, r: 0, g: 0, b: 0, a: 0 };
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] > best.a) {
        best = { painted: true, r: data[i], g: data[i + 1], b: data[i + 2], a: data[i + 3] };
      }
    }
    return best;
  }, { x: frame.left + frame.width * nx, y: frame.top + frame.height * ny, r: radius });
}

async function sweepHover(page, points, stepDelayMs = 18) {
  const frame = await videoContentBox(page);
  for (const [nx, ny] of points) {
    await page.mouse.move(frame.left + frame.width * nx, frame.top + frame.height * ny);
    if (stepDelayMs > 0) await page.waitForTimeout(stepDelayMs);
  }
}

const browser = await chromium.launch({ channel: "chrome" });
const errors = [];
let host, guest, hCtx, gCtx;

try {
  hCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1.5 });
  gCtx = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1.25 });
  host = await hCtx.newPage();
  guest = await gCtx.newPage();
  for (const p of [host, guest]) {
    p.setDefaultTimeout(timeoutMs);
    p.on("pageerror", e => errors.push(e.message));
  }

  await host.goto(base);
  await enterRoom(host, "小林");
  await host.locator("#inviteButton").click();
  await host.locator("#inviteDialog").waitFor();
  const invite = await host.locator("#invite").inputValue();
  const pass = await host.locator("#sharePass").inputValue();
  await host.locator("#inviteDialog [data-close]").click();

  await guest.goto(invite);
  await enterRoom(guest, "小北", pass);

  await host.locator("#clipPicker").setInputFiles(fixture);
  await Promise.all([host, guest].map(p => p.waitForFunction(() => {
    const v = document.getElementById("player");
    return v && !v.hidden && v.readyState >= 2 && v.videoWidth > 0;
  })));
  await until("both members media ready", async () => {
    const text = await host.locator("#readyButton").textContent();
    return text?.includes("2/2");
  });

  // 1. Compositor hygiene before activation + shortcut dialog registration (P added, J/L intact).
  for (const p of [host, guest]) {
    const idleCanvas = await p.locator("#laserCanvas").evaluate(c => ({
      hidden: c.hidden,
      width: c.width,
      height: c.height,
      objectFit: getComputedStyle(c).objectFit,
    }));
    assert.deepEqual(idleCanvas, { hidden: true, width: 0, height: 0, objectFit: "fill" });
    assert.equal(await p.locator("#laserToggle").isDisabled(), false);
  }
  await host.locator("#shortcuts").click();
  await host.locator("#shortcutDialog").waitFor();
  const keysText = await host.locator("#keys").innerText();
  assert(keysText.includes("开关激光笔") && keysText.includes("P"), "Shortcut dialog must include P for laser");
  assert(keysText.includes("J / L"), "Shortcut dialog must preserve J / L seek");
  await host.keyboard.press("Escape");
  await host.locator("#shortcutDialog").waitFor({ state: "hidden" });
  console.log("PASS idle #laserCanvas compositor hygiene (hidden 0x0, object-fit: fill) and shortcut table (P + J/L)");

  // 2. Pause state: mutual exclusion between B and P, zero brush disturbance, hover-to-point, click does NOT play.
  await host.locator("body").click({ position: { x: 3, y: 3 } });
  await host.keyboard.press("b");
  assert.equal(await host.locator("#brushToggle").getAttribute("aria-pressed"), "true");
  const hostFrame = await videoContentBox(host);
  await host.mouse.move(hostFrame.left + hostFrame.width * 0.15, hostFrame.top + hostFrame.height * 0.20);
  await host.mouse.down();
  await host.mouse.move(hostFrame.left + hostFrame.width * 0.25, hostFrame.top + hostFrame.height * 0.30, { steps: 6 });
  await host.mouse.up();
  await until("guest receives paused brush stroke", async () => (await sampleCanvasPixel(guest, "brushCanvas", 0.20, 0.25)).painted);

  // Press P -> laser turns ON, brush turns OFF, brush stroke stays intact!
  await host.keyboard.press("p");
  assert.equal(await host.locator("#laserToggle").getAttribute("aria-pressed"), "true");
  assert.equal(await host.locator("#brushToggle").getAttribute("aria-pressed"), "false");
  assert.equal(await host.locator("#brushCanvas").getAttribute("data-active"), "false");
  assert.equal(await host.locator("#laserCanvas").getAttribute("data-active"), "true");
  assert((await sampleCanvasPixel(host, "brushCanvas", 0.20, 0.25)).painted, "enabling laser must not clear brush strokes");

  // Put Guest into a 21:9 pillarboxed stage to verify cross-aspect normalized alignment!
  await guest.locator("#videoStage").evaluate(stage => {
    stage.style.flex = "none";
    stage.style.aspectRatio = "21 / 9";
  });

  // Hover-to-point WITHOUT holding left-click!
  await sweepHover(host, [
    [0.45, 0.40], [0.50, 0.42], [0.55, 0.44], [0.60, 0.46], [0.64, 0.48],
  ]);
  await until("guest receives host laser aligned on 21:9 stage", async () =>
    (await sampleCanvasPixel(guest, "laserCanvas", 0.64, 0.48)).painted);

  // Clicking video stage while laser ON must NOT toggle playback!
  const clickBox = await videoContentBox(host);
  await host.mouse.click(clickBox.left + clickBox.width * 0.64, clickBox.top + clickBox.height * 0.48);
  await host.waitForTimeout(200);
  assert.equal(await host.locator("#player").evaluate(v => v.paused), true, "clicking stage while laser ON must not start playback");

  // Switch back to Brush (B) -> Laser automatically turns OFF, brush undo still undoes host's stroke!
  await host.keyboard.press("b");
  assert.equal(await host.locator("#brushToggle").getAttribute("aria-pressed"), "true");
  assert.equal(await host.locator("#laserToggle").getAttribute("aria-pressed"), "false");
  assert.equal(await host.locator("#laserCanvas").getAttribute("data-active"), "false");
  await host.locator("#brushUndo").click();
  await until("brush undo still works cleanly after laser", async () =>
    !(await sampleCanvasPixel(guest, "brushCanvas", 0.20, 0.25)).painted);
  await host.keyboard.press("b"); // turn brush off
  console.log("PASS mutual exclusion (B <-> P), paused hover-to-point, click guard, and untouched brush undo");

  // 3. Playback (including 0.5x slow-motion) + simultaneous multi-member colored lasers + screenshots!
  await host.locator("#playbackRate").selectOption("0.5");
  await host.locator("#playToggle").click();
  await until("both playing at 0.5x", async () =>
    !(await host.locator("#player").evaluate(v => v.paused)) &&
    !(await guest.locator("#player").evaluate(v => v.paused)));
  assert.equal(await host.locator("#brushToggle").isDisabled(), true, "brush stays disabled during playback");
  assert.equal(await host.locator("#laserToggle").isDisabled(), false, "laser stays enabled during slow-motion playback");

  // Restore Guest normal aspect ratio briefly for clean window screenshot, enable laser on both!
  await guest.locator("#videoStage").evaluate(stage => {
    stage.style.flex = "";
    stage.style.aspectRatio = "";
  });
  await host.locator("body").click({ position: { x: 3, y: 3 } });
  await host.keyboard.press("p");
  await guest.locator("#laserToggle").click();
  assert.equal(await host.locator("#laserToggle").getAttribute("aria-pressed"), "true");
  assert.equal(await guest.locator("#laserToggle").getAttribute("aria-pressed"), "true");

  // Both sweep smooth curved trails simultaneously during live slow-motion playback!
  const hostCurve = [
    [0.24, 0.56], [0.27, 0.52], [0.31, 0.48], [0.35, 0.45],
    [0.39, 0.44], [0.43, 0.46], [0.46, 0.49], [0.49, 0.50],
  ];
  const guestCurve = [
    [0.78, 0.34], [0.74, 0.37], [0.70, 0.41], [0.66, 0.46],
    [0.62, 0.50], [0.58, 0.53], [0.55, 0.55], [0.52, 0.56],
  ];
  await Promise.all([
    sweepHover(host, hostCurve, 16),
    sweepHover(guest, guestCurve, 16),
  ]);
  await until("host sees both own coral laser and guest cyan laser during playback", async () => {
    const localPt = await sampleCanvasPixel(host, "laserCanvas", 0.49, 0.50, 8);
    const remotePt = await sampleCanvasPixel(host, "laserCanvas", 0.52, 0.56, 8);
    return localPt.painted && remotePt.painted;
  });
  // Verify distinct member colors (Host is #f47e65 warm coral -> R > B; Guest is #6ec8dd cool cyan -> B > R).
  const hostSample = await sampleCanvasPixel(host, "laserCanvas", 0.39, 0.44, 8);
  const guestSample = await sampleCanvasPixel(host, "laserCanvas", 0.66, 0.46, 8);
  assert(hostSample.painted && hostSample.r > hostSample.b, `expected host warm coral trail, got ${JSON.stringify(hostSample)}`);
  assert(guestSample.painted && guestSample.b > guestSample.r, `expected guest cool cyan trail, got ${JSON.stringify(guestSample)}`);

  if (windowShot) {
    await host.screenshot({ path: windowShot, type: "png" });
  }
  console.log("PASS simultaneous multi-member colored laser pointers with tapered trails during 0.5x playback");

  // 4. Theater mode (T): controls stay clickable, multi-member alignment, screenshot, Escape layering!
  await host.locator("#theater").click();
  await host.locator("body.theater").waitFor();
  await Promise.all([
    sweepHover(host, [
      [0.28, 0.42], [0.32, 0.39], [0.36, 0.37], [0.40, 0.38], [0.44, 0.40], [0.47, 0.43],
    ], 14),
    sweepHover(guest, [
      [0.72, 0.54], [0.68, 0.50], [0.64, 0.47], [0.60, 0.45], [0.56, 0.44], [0.53, 0.45],
    ], 14),
  ]);
  await until("theater host sees guest laser accurately", async () =>
    (await sampleCanvasPixel(host, "laserCanvas", 0.53, 0.45, 8)).painted);
  if (theaterShot) {
    await host.screenshot({ path: theaterShot, type: "png" });
  }
  // Clicking a .playback-controls button in Theater mode works while laser is ON!
  await host.locator("#playToggle").click();
  await until("theater playToggle pauses video while laser is ON", async () =>
    await host.locator("#player").evaluate(v => v.paused));
  assert.equal(await host.locator("#laserToggle").getAttribute("aria-pressed"), "true", "pausing keeps laser ON");

  // Holding pointerdown on #laserCanvas hides overlaid .playback-controls so the bottom HUD (ny=0.92) is reachable!
  const theaterFrame = await videoContentBox(host);
  await host.mouse.move(theaterFrame.left + theaterFrame.width * 0.50, theaterFrame.top + theaterFrame.height * 0.50);
  await host.mouse.down();
  await host.waitForFunction(() =>
    document.getElementById("laserCanvas").dataset.pointing === "true" &&
    getComputedStyle(document.getElementById("playbackControls")).pointerEvents === "none"
  );
  await host.mouse.move(theaterFrame.left + theaterFrame.width * 0.50, theaterFrame.top + theaterFrame.height * 0.92, { steps: 8 });
  await until("guest receives theater bottom-HUD laser at ny=0.92", async () =>
    (await sampleCanvasPixel(guest, "laserCanvas", 0.50, 0.92, 8)).painted);
  await host.mouse.up();
  await host.waitForFunction(() => !document.getElementById("laserCanvas").dataset.pointing);

  // During playback in Theater mode, hovering laser over the video must not prevent .playback-controls from auto-hiding.
  await host.locator("#playToggle").click();
  await until("theater playback resumed", async () => !(await host.locator("#player").evaluate(v => v.paused)));
  for (let i = 0; i < 6; i++) {
    await host.mouse.move(theaterFrame.left + theaterFrame.width * (0.35 + i * 0.05), theaterFrame.top + theaterFrame.height * 0.42);
    await host.waitForTimeout(480);
  }
  await host.waitForFunction(() => document.getElementById("cinema").classList.contains("idle"), null, { timeout: 3000 });
  await host.keyboard.press(" ");
  await until("theater playback paused via Space", async () => await host.locator("#player").evaluate(v => v.paused));

  // Pressing Escape while a form control (<select>) is focused must not accidentally disable laser.
  await host.locator("#playbackRate").focus();
  await host.keyboard.press("Escape");
  assert.equal(await host.locator("#laserToggle").getAttribute("aria-pressed"), "true",
    "Esc inside focused <select> must not turn off laser");
  await host.locator("body").click({ position: { x: 3, y: 3 } });

  // First Escape exits laser mode while staying in Theater; second Escape exits Theater!
  await host.keyboard.press("Escape");
  assert.equal(await host.locator("#laserToggle").getAttribute("aria-pressed"), "false", "first Esc exits laser");
  assert.equal(await host.locator("body.theater").count(), 1, "first Esc must keep Theater open");
  await host.keyboard.press("Escape");
  assert.equal(await host.locator("body.theater").count(), 0, "second Esc exits Theater");
  console.log("PASS theater mode alignment, bottom-HUD hold-to-point, idle hide during playback, clickable controls, and clean Escape layering");

  // 5. Fullscreen cross-viewport alignment + pointerleave fade-out + 0x0 canvas release!
  await guest.keyboard.press("f");
  await guest.waitForFunction(() => document.fullscreenElement?.id === "cinema");
  await host.keyboard.press("p");
  await sweepHover(host, [[0.35, 0.35], [0.42, 0.42], [0.50, 0.50]], 16);
  await until("fullscreen guest sees host laser at exact normalized point", async () =>
    (await sampleCanvasPixel(guest, "laserCanvas", 0.50, 0.50, 8)).painted);
  await guest.evaluate(() => document.exitFullscreen());
  await guest.waitForFunction(() => !document.fullscreenElement);

  // Turn guest laser OFF and move host pointer out of video -> trail fades out and guest #laserCanvas releases to 0x0!
  await guest.locator("#laserToggle").click();
  assert.equal(await guest.locator("#laserToggle").getAttribute("aria-pressed"), "false");
  await host.mouse.move(5, 5); // pointerleave
  await until("guest #laserCanvas fades out and releases to hidden 0x0 within ~1.2s", async () =>
    guest.locator("#laserCanvas").evaluate(c => c.hidden && c.width === 0 && c.height === 0), 3000);
  await until("host enabled-but-idle #laserCanvas stays hit-testable with 0x0 backing store", async () =>
    host.locator("#laserCanvas").evaluate(c => !c.hidden && c.width === 0 && c.height === 0), 3000);
  console.log("PASS fullscreen alignment, pointerleave auto-fade, and #121 0x0 compositor release");

  // 6. Touch drag (pointerdown -> pointermove -> pointerup) works cleanly!
  await host.locator("#laserCanvas").evaluate(canvas => {
    const video = document.getElementById("player");
    const box = video.getBoundingClientRect();
    const s = Math.min(box.width / video.videoWidth, box.height / video.videoHeight);
    const w = video.videoWidth * s, h = video.videoHeight * s;
    const left = box.left + (box.width - w) / 2, top = box.top + (box.height - h) / 2;
    const fire = (type, nx, ny) => canvas.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, pointerId: 77, pointerType: "touch", isPrimary: true,
      clientX: left + w * nx, clientY: top + h * ny,
    }));
    fire("pointerdown", 0.30, 0.65);
    fire("pointermove", 0.35, 0.65);
    fire("pointermove", 0.40, 0.65);
    fire("pointerup", 0.40, 0.65);
  });
  await until("guest receives touch-drag laser points", async () =>
    (await sampleCanvasPixel(guest, "laserCanvas", 0.40, 0.65, 8)).painted);
  await until("touch-drag trail fades cleanly after pointerup", async () =>
    guest.locator("#laserCanvas").evaluate(c => c.hidden && c.width === 0 && c.height === 0), 3000);
  console.log("PASS touch pointerdown/pointermove/pointerup drag and auto-fade");

  // 7. J / L ±5s seek remains completely untouched!
  await host.keyboard.press("p"); // turn host laser off
  await host.locator("body").click({ position: { x: 3, y: 3 } });
  const beforeL = await host.locator("#player").evaluate(v => v.currentTime);
  await host.keyboard.press("l");
  await until("L seeks forward", async () =>
    (await host.locator("#player").evaluate(v => v.currentTime)) > beforeL + 1);
  const afterL = await host.locator("#player").evaluate(v => v.currentTime);
  await host.keyboard.press("j");
  await until("J seeks backward", async () =>
    (await host.locator("#player").evaluate(v => v.currentTime)) < afterL - 1);
  console.log("PASS J / L ±5s seek completely untouched");

  assert.deepEqual(errors, [], "Unexpected page errors");
} finally {
  await Promise.allSettled([leave(guest), leave(host)]);
  await hCtx?.close();
  await gCtx?.close();
  await browser.close();
}
