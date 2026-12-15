// End-to-end verification of the persistent shortcut hint bar (#122 / #129):
// visibility on clip load, single-source key consistency, ? modal trigger,
// responsive progressive collapse, zero overflow/wrapping/overlap across normal,
// narrow, theater, and fullscreen modes (plus Windows Ctrl+Z width check).
// Usage: node review-room/tests/shortcut-hints-smoke.mjs http://127.0.0.1:8080 [site/demo-apex-clip.mp4]
import assert from "node:assert/strict";
import {fileURLToPath} from "node:url";
import {chromium} from "playwright-core";

const [base, fixture = fileURLToPath(new URL("../../site/demo-apex-clip.mp4", import.meta.url))] = process.argv.slice(2);
if (!base) throw new Error("Usage: node review-room/tests/shortcut-hints-smoke.mjs http://127.0.0.1:8080 [site/demo-apex-clip.mp4]");

const windowShot = process.env.HINTS_WINDOW_SCREENSHOT || "";
const theaterShot = process.env.HINTS_THEATER_SCREENSHOT || "";
const narrowShot = process.env.HINTS_NARROW_SCREENSHOT || "";
const timeoutMs = Number(process.env.REVIEW_SMOKE_TIMEOUT_MS || 30000);

async function enterRoom(page, name) {
  await page.locator("#directEnabled").uncheck();
  await page.locator("#name").fill(name);
  await page.locator("#submit").click();
  await page.locator("#room").waitFor({state: "visible"});
}

async function leave(page) {
  if (!page || page.isClosed()) return;
  try {
    if (!await page.locator("#room").isVisible()) return;
    if (await page.locator("dialog[open]").count()) await page.keyboard.press("Escape");
    if (await page.evaluate(() => !!document.fullscreenElement)) await page.evaluate(() => document.exitFullscreen());
    if (await page.locator("body.theater").count()) await page.locator("#theater").click();
    await page.locator("#leave").click();
    await page.locator("#entry").waitFor();
  } finally {
    await page.close();
  }
}

async function inspectHintBar(page, label) {
  const report = await page.evaluate(() => {
    const controls = document.getElementById("playbackControls");
    const toolbar = document.querySelector(".playback-toolbar");
    const hints = document.getElementById("shortcutHints");
    const more = document.getElementById("shortcutHintsMore");
    const controlsRect = controls.getBoundingClientRect();
    const toolbarRect = toolbar.getBoundingClientRect();
    const hintsRect = hints.getBoundingClientRect();
    const children = Array.from(hints.children);
    const visible = [];
    for (const child of children) {
      const style = getComputedStyle(child);
      const rect = child.getBoundingClientRect();
      if (style.display === "none" || rect.width === 0 || rect.height === 0) continue;
      visible.push({
        id: child.dataset.shortcutId,
        tier: child.dataset.tier || null,
        text: child.innerText.replace(/\s+/g, " ").trim(),
        kbds: Array.from(child.querySelectorAll("kbd"), k => k.textContent),
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
        height: rect.height,
      });
    }
    const moreRect = more.getBoundingClientRect();
    const moreCenterX = moreRect.left + moreRect.width / 2;
    const moreCenterY = moreRect.top + moreRect.height / 2;
    const moreHit = more.contains(document.elementFromPoint(moreCenterX, moreCenterY));
    return {
      controlsHeight: controlsRect.height,
      viewportHeight: window.innerHeight,
      toolbarBottom: toolbarRect.bottom,
      hintsTop: hintsRect.top,
      hintsHeight: hintsRect.height,
      toolbarKbdCount: toolbar.querySelectorAll("kbd").length,
      overflow: {
        doc: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
        controls: controls.scrollWidth > controls.clientWidth + 1,
        toolbar: toolbar.scrollWidth > toolbar.clientWidth + 1,
        hints: hints.scrollWidth > hints.clientWidth + 1,
      },
      hintsScrollWidth: hints.scrollWidth,
      hintsClientWidth: hints.clientWidth,
      visible,
      moreHit,
    };
  });

  assert.equal(report.toolbarKbdCount, 0, `${label}: toolbar buttons must remain uncluttered (no <kbd> inside .playback-toolbar)`);
  assert(report.hintsTop >= report.toolbarBottom - 1, `${label}: #shortcutHints must sit below .playback-toolbar`);
  assert.deepEqual(report.overflow, {doc: false, controls: false, toolbar: false, hints: false},
    `${label}: horizontal overflow detected (${JSON.stringify(report.overflow)}, hints ${report.hintsScrollWidth}/${report.hintsClientWidth})`);
  assert(report.visible.length >= 4, `${label}: expected core hints + ? visible, got ${report.visible.length}`);
  assert(report.moreHit, `${label}: #shortcutHintsMore button must stay hit-testable inside viewport`);

  // Verify single-row alignment (no vertical wrap) and zero horizontal overlap.
  const tops = report.visible.map(v => v.top);
  const bottoms = report.visible.map(v => v.bottom);
  assert(Math.max(...bottoms) - Math.min(...tops) <= 32,
    `${label}: hint bar wrapped vertically (span ${Math.max(...bottoms) - Math.min(...tops)}px)`);
  for (let i = 0; i < report.visible.length; i++) {
    assert(report.visible[i].height <= 30, `${label}: item "${report.visible[i].id}" wrapped (${report.visible[i].height}px tall)`);
    if (i > 0) {
      assert(report.visible[i - 1].right <= report.visible[i].left + 0.5,
        `${label}: overlap between "${report.visible[i - 1].id}" and "${report.visible[i].id}"`);
    }
  }
  return report;
}

const browser = await chromium.launch({channel: "chrome"});
const errors = [];
let ctx, winCtx, page, winPage;

try {
  ctx = await browser.newContext({viewport: {width: 1440, height: 900}, deviceScaleFactor: 2});
  page = await ctx.newPage();
  page.setDefaultTimeout(timeoutMs);
  page.on("pageerror", err => errors.push(err.message));

  await page.goto(base);
  await enterRoom(page, "小林");

  // 1. Before any clip is loaded, #playbackControls (and #shortcutHints) remain hidden.
  assert.equal(await page.locator("#shortcutHints").isVisible(), false, "hint bar must stay hidden before a clip is loaded");

  // 2. Load a clip: hint bar appears immediately without hover or opening #shortcutDialog.
  await page.locator("#clipPicker").setInputFiles(fixture);
  await page.waitForFunction(() => {
    const v = document.getElementById("player");
    return v && !v.hidden && v.readyState >= 2 && v.videoWidth > 0;
  });
  await page.locator("#shortcutHints").waitFor({state: "visible"});
  await page.locator("#entry").waitFor({state: "hidden"});
  await page.waitForTimeout(450);
  const desktop = await inspectHintBar(page, "desktop-1440x900");
  assert.deepEqual(
    desktop.visible.map(v => v.id),
    ["playToggle", "stepFrame", "laserToggle", "brushToggle", "brushUndo", "localMute", "theater", "fullscreen", "shortcuts"],
    "desktop view must display all 8 high-frequency shortcuts + ? immediately"
  );
  assert.deepEqual(desktop.visible.find(v => v.id === "laserToggle").kbds, ["P"]);
  assert.deepEqual(desktop.visible.find(v => v.id === "brushToggle").kbds, ["B"]);
  assert.deepEqual(desktop.visible.find(v => v.id === "playToggle").kbds, ["空格"]);
  assert.deepEqual(desktop.visible.find(v => v.id === "stepFrame").kbds, ["←", "→"]);
  if (windowShot) {
    await page.screenshot({path: windowShot, type: "png"});
  }
  console.log("PASS desktop 1440x900 immediate visibility, all 8 core hints + ?, single-row zero overflow");

  // 3. Clicking ? in the hint bar opens #shortcutDialog with full shortcut list (including secondary shortcuts).
  await page.locator("#shortcutHintsMore").click();
  await page.locator("#shortcutDialog").waitFor({state: "visible"});
  const keysText = await page.locator("#keys").innerText();
  for (const expected of ["空格", "← / →", "Shift + ← / →", "J / L", "1 / 2 / 3 / 4", "开关激光笔", "P", "B", "Ctrl / ⌘ + Z", "Alt + ↑ / ↓", "M", "T", "F", "Esc", "?"]) {
    assert(keysText.includes(expected), `#shortcutDialog must include "${expected}"`);
  }
  assert(await page.locator("#keys kbd").count() >= 15, "#shortcutDialog must style keycaps with <kbd>");
  await page.keyboard.press("Escape");
  await page.locator("#shortcutDialog").waitFor({state: "hidden"});
  console.log("PASS clicking ? hint opens full #shortcutDialog with complete key reference");

  // 4. Live keyboard bindings match displayed hints (P, B, M, T, ?).
  await page.locator("body").click({position: {x: 3, y: 3}});
  await page.keyboard.press("p");
  assert.equal(await page.locator("#laserToggle").getAttribute("aria-pressed"), "true");
  await page.keyboard.press("p");
  assert.equal(await page.locator("#laserToggle").getAttribute("aria-pressed"), "false");
  await page.keyboard.press("b");
  assert.equal(await page.locator("#brushToggle").getAttribute("aria-pressed"), "true");
  await page.keyboard.press("b");
  assert.equal(await page.locator("#brushToggle").getAttribute("aria-pressed"), "false");
  await page.keyboard.press("m");
  assert.equal(await page.locator("#localMute").getAttribute("aria-pressed"), "true");
  await page.keyboard.press("m");
  assert.equal(await page.locator("#localMute").getAttribute("aria-pressed"), "false");
  console.log("PASS live keyboard bindings (P, B, M) match displayed shortcut hints");

  // 5. Theater mode (T): dark overlay contrast, compact height, ? opens modal, idle hides controls.
  await page.keyboard.press("t");
  await page.locator("body.theater").waitFor();
  await page.waitForTimeout(200);
  const theater = await inspectHintBar(page, "theater-1440x900");
  assert.equal(theater.visible.length, 9, "theater mode must display all 8 core hints + ?");
  assert(theater.controlsHeight < theater.viewportHeight * 0.30,
    `theater #playbackControls must stay compact (${theater.controlsHeight}px / ${theater.viewportHeight}px)`);
  if (theaterShot) {
    await page.screenshot({path: theaterShot, type: "png"});
  }
  // Clicking ? inside theater hint bar still opens full #shortcutDialog even though .player-head is hidden.
  await page.locator("#shortcutHintsMore").click();
  await page.locator("#shortcutDialog").waitFor({state: "visible"});
  await page.keyboard.press("Escape");
  await page.locator("#shortcutDialog").waitFor({state: "hidden"});

  // Theater with fine-review expanded at 1280x720 must still stay within bottom 35% (sharpness-smoke headroom).
  await page.setViewportSize({width: 1280, height: 720});
  await page.locator("#analysisToggle").click();
  await page.waitForTimeout(150);
  const theater720 = await inspectHintBar(page, "theater-1280x720-filmstrip");
  assert(theater720.controlsHeight < 720 * 0.35,
    `theater 720p with filmstrip must keep top 65% unobstructed (${theater720.controlsHeight}px)`);
  await page.locator("#analysisToggle").click();
  await page.setViewportSize({width: 1440, height: 900});

  // Playing in theater mode hides #playbackControls (and #shortcutHints) on idle.
  await page.locator("#playToggle").click();
  await page.mouse.move(10, 10);
  await page.waitForFunction(() => document.getElementById("cinema").classList.contains("idle"), null, {timeout: 6000});
  await page.waitForFunction(() => getComputedStyle(document.getElementById("playbackControls")).visibility === "hidden", null, {timeout: 2000});
  await page.mouse.move(20, 20);
  await page.locator("#playToggle").click();
  await page.waitForFunction(() => !document.getElementById("cinema").classList.contains("running"));
  console.log("PASS theater mode contrast, compactness, ? modal trigger, and idle hide");

  // 6. Fullscreen mode (F): clean layout, zero overflow, compact height.
  await page.keyboard.press("f");
  await page.waitForFunction(() => document.fullscreenElement?.id === "cinema");
  await page.waitForTimeout(200);
  const fs = await inspectHintBar(page, "fullscreen-1440x900");
  assert.equal(fs.visible.length, 9, "fullscreen mode must display all 8 core hints + ?");
  assert(fs.controlsHeight < fs.viewportHeight * 0.30, "fullscreen #playbackControls must stay compact");
  await page.locator("#shortcutHintsMore").click();
  await page.locator("#shortcutDialog").waitFor({state: "visible"});
  await page.locator("#shortcutDialog [data-close]").click();
  await page.locator("#shortcutDialog").waitFor({state: "hidden"});
  await page.evaluate(() => document.exitFullscreen());
  await page.waitForFunction(() => !document.fullscreenElement);
  await page.keyboard.press("Escape"); // exit theater
  await page.locator("body.theater").waitFor({state: "detached"});
  console.log("PASS fullscreen mode hint bar visibility, layout, and compactness");

  // 7. Responsive checks across desktop, narrow split, tablet, and phone widths (sidebar open & closed).
  const widths = [
    {w: 1280, h: 720, minItems: 9, sidebar: true},
    {w: 1024, h: 768, minItems: 7, sidebar: true},
    {w: 1024, h: 768, minItems: 9, sidebar: false},
    {w: 805, h: 768, minItems: 5, sidebar: true},
    {w: 760, h: 768, minItems: 9, sidebar: false},
    {w: 540, h: 768, minItems: 7, sidebar: false},
    {w: 410, h: 768, minItems: 5, sidebar: false},
    {w: 390, h: 768, minItems: 5, sidebar: false},
    {w: 375, h: 700, minItems: 4, sidebar: false},
    {w: 320, h: 600, minItems: 4, sidebar: true, analysis: true},
    {w: 310, h: 600, minItems: 4, sidebar: false},
  ];
  for (const cfg of widths) {
    await page.setViewportSize({width: cfg.w, height: cfg.h});
    const queueVisible = await page.locator("#queue").isVisible();
    if (queueVisible !== cfg.sidebar) await page.locator("#queueToggle").click();
    if (cfg.analysis) await page.locator("#analysisToggle").click();
    await page.waitForTimeout(100);
    const rep = await inspectHintBar(page, `responsive-${cfg.w}x${cfg.h}-sidebar:${cfg.sidebar}`);
    assert(rep.visible.length >= cfg.minItems,
      `${cfg.w}x${cfg.h}: expected >= ${cfg.minItems} visible hint items, got ${rep.visible.length}`);
    for (const required of ["playToggle", "laserToggle", "brushToggle", "shortcuts"]) {
      assert(rep.visible.some(v => v.id === required), `${cfg.w}x${cfg.h}: core item "${required}" must remain visible`);
    }
    if (narrowShot && cfg.w === 540) {
      await page.screenshot({path: narrowShot, type: "png"});
    }
    if (cfg.analysis) await page.locator("#analysisToggle").click();
  }
  console.log("PASS responsive progressive collapse and zero overflow across 1280px down to 320x600");

  // 8. Windows/Linux platform formatting check (wider "Ctrl+Z" keycap) across narrow widths.
  winCtx = await browser.newContext({viewport: {width: 1280, height: 720}});
  await winCtx.addInitScript(() => {
    Object.defineProperty(navigator, "platform", {get: () => "Win32"});
    Object.defineProperty(navigator, "userAgentData", {get: () => ({platform: "Windows"})});
  });
  winPage = await winCtx.newPage();
  winPage.setDefaultTimeout(timeoutMs);
  winPage.on("pageerror", err => errors.push(err.message));
  await winPage.goto(base);
  await enterRoom(winPage, "WindowsTester");
  await winPage.locator("#clipPicker").setInputFiles(fixture);
  await winPage.waitForFunction(() => {
    const v = document.getElementById("player");
    return v && !v.hidden && v.readyState >= 2 && v.videoWidth > 0;
  });
  await winPage.locator("#shortcutHints").waitFor({state: "visible"});
  const win1280 = await inspectHintBar(winPage, "win-1280x720");
  assert.deepEqual(win1280.visible.find(v => v.id === "brushUndo")?.kbds, ["Ctrl+Z"]);
  for (const [w, h] of [[1024, 768], [805, 768], [760, 768], [540, 768], [390, 768], [320, 600]]) {
    await winPage.setViewportSize({width: w, height: h});
    await winPage.waitForTimeout(80);
    await inspectHintBar(winPage, `win-${w}x${h}`);
  }
  console.log("PASS Windows Ctrl+Z keycap rendering and zero overflow across all widths");

  assert.deepEqual(errors, [], "Unexpected page errors");
} finally {
  await Promise.allSettled([leave(winPage), leave(page)]);
  await winCtx?.close();
  await ctx?.close();
  await browser.close();
}
