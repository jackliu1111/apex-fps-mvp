// End-to-end verification for RASTER/27 UI mode, Classic gray-release toggle,
// unified Route-A topbar, slimmed above-the-fold #entry, URL override,
// compositor hygiene, and stage banner.
import assert from "node:assert/strict";
import {chromium} from "playwright-core";

const address = new URL(process.argv[2]);
assert(["localhost", "127.0.0.1", "[::1]"].includes(address.hostname));
assert(["http:", "https:"].includes(address.protocol));

const browser = await chromium.launch({channel: "chrome"});
const errors = [];

async function assertEntryAboveFold(page, label) {
  const metrics = await page.evaluate(() => {
    const cover = document.querySelector("#entry .cover")?.getBoundingClientRect();
    const admission = document.querySelector("#entry .admission")?.getBoundingClientRect();
    const topbar = document.querySelector(".topbar");
    return {
      vh: window.innerHeight,
      vw: window.innerWidth,
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      topbarOverflow: topbar ? topbar.scrollWidth - topbar.clientWidth : 0,
      coverBottom: cover ? Math.round(cover.bottom) : 0,
      admissionBottom: admission ? Math.round(admission.bottom) : 0,
      twoColumn: Boolean(cover && admission && admission.left >= cover.right - 2),
    };
  });
  assert(metrics.docOverflow <= 1, `${label}: horizontal overflow ${metrics.docOverflow}px`);
  assert(metrics.topbarOverflow <= 1, `${label}: topbar overflow ${metrics.topbarOverflow}px`);
  assert(metrics.twoColumn, `${label}: #entry must render 2-column layout`);
  assert(metrics.coverBottom <= metrics.vh + 2, `${label}: .cover bottom ${metrics.coverBottom} > vh ${metrics.vh}`);
  assert(metrics.admissionBottom <= metrics.vh + 2, `${label}: .admission bottom ${metrics.admissionBottom} > vh ${metrics.vh}`);
}

try {
  const page = await browser.newPage({viewport: {width: 1440, height: 900}, reducedMotion: "no-preference"});
  page.setDefaultTimeout(12000);
  page.on("pageerror", err => errors.push(err.message));

  // 1. Switch from the classic default to RASTER mode with Sodium surface, unified topbar, and slimmed #entry
  await page.goto(address.origin);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.ui), "classic");
  await page.click("#uiModeToggle");
  await page.locator("#entry").waitFor({state: "visible"});
  assert.equal(await page.evaluate(() => document.documentElement.dataset.ui), "raster");
  assert.equal(await page.evaluate(() => document.body.dataset.surface), "sodium");
  assert.equal(await page.locator("body").evaluate(el => getComputedStyle(el).backgroundColor), "rgb(243, 172, 240)");
  assert.equal(await page.locator("#rasterBrandLogo svg").count(), 1);
  assert.equal(await page.locator("#rasterBrandLogo svg").getAttribute("aria-label"), "LOCAL/CUT");
  assert.equal(await page.locator("#portal").isVisible(), true);
  assert.equal(await page.locator("#portal").textContent(), "主页");
  assert.equal(await page.locator("#back").isVisible(), true);
  assert.equal(await page.locator("#back").textContent(), "本地选片");
  assert.equal(await page.locator(".topbar-nav .section-name").isVisible(), true);
  assert.equal(await page.locator(".topbar-nav .section-name").textContent(), "联机复盘");
  assert.equal(await page.locator(".topbar-nav .section-name").getAttribute("aria-current"), "page");
  assert.equal(await page.locator("#hero-canvas").count(), 0);
  assert.equal(await page.locator(".raster-entry-header").count(), 0);
  assert.equal(await page.locator(".entry-tracks-section").count(), 0);
  assert.equal(await page.locator("#rasterMotionToggle").isVisible(), true);
  assert.equal(await page.locator("#uiModeToggle").textContent(), "经典界面");
  assert.equal(await page.locator("#entry .admission").evaluate(el => getComputedStyle(el).boxShadow), "none");
  assert.equal(await page.locator("#entry .admission").evaluate(el => getComputedStyle(el).backgroundColor), "rgb(255, 255, 255)");
  await assertEntryAboveFold(page, "raster 1440x900");

  // Check 1280x800 in RASTER mode (create & join tabs)
  await page.setViewportSize({width: 1280, height: 800});
  await assertEntryAboveFold(page, "raster 1280x800 create");
  await page.click("#joinTab");
  assert.equal(await page.locator("#inviteField").isVisible(), true);
  assert.equal(await page.locator("#passField").isVisible(), true);
  await assertEntryAboveFold(page, "raster 1280x800 join");
  await page.click("#createTab");

  // 2. Toggle to Classic mode, verify unified topbar, above-the-fold fit, and persistence across reload
  await page.click("#uiModeToggle");
  assert.equal(await page.evaluate(() => document.documentElement.dataset.ui), "classic");
  assert.equal(await page.evaluate(() => document.body.dataset.surface), undefined);
  assert.equal(await page.locator("body").evaluate(el => getComputedStyle(el).backgroundColor), "rgb(252, 252, 253)");
  assert.equal(await page.locator("#portal").isVisible(), true);
  assert.equal(await page.locator("#back").isVisible(), true);
  assert.equal(await page.locator(".topbar-nav .section-name").isVisible(), true);
  assert.equal(await page.locator("#rasterMotionToggle").isHidden(), true);
  assert.equal(await page.locator("#uiModeToggle").textContent(), "像素界面");
  await assertEntryAboveFold(page, "classic 1280x800");
  await page.setViewportSize({width: 1440, height: 900});
  await assertEntryAboveFold(page, "classic 1440x900");

  await page.reload();
  await page.locator("#entry").waitFor({state: "visible"});
  assert.equal(await page.evaluate(() => document.documentElement.dataset.ui), "classic");

  // 3. URL param ?ui=raster overrides stored classic preference
  await page.goto(`${address.origin}/?ui=raster`);
  await page.locator("#entry").waitFor({state: "visible"});
  assert.equal(await page.evaluate(() => document.documentElement.dataset.ui), "raster");
  await page.goto(`${address.origin}/?ui=classic`);
  await page.locator("#entry").waitFor({state: "visible"});
  assert.equal(await page.evaluate(() => document.documentElement.dataset.ui), "classic");
  await page.click("#uiModeToggle");
  assert.equal(await page.evaluate(() => document.documentElement.dataset.ui), "raster");

  // Check narrow lobby topbar has zero overflow
  for (const width of [900, 720, 540, 390]) {
    await page.setViewportSize({width, height: 800});
    const overflow = await page.locator(".topbar").evaluate(el => el.scrollWidth - el.clientWidth);
    assert(overflow <= 1, `lobby raster ${width}px topbar overflow ${overflow}px`);
  }
  await page.setViewportSize({width: 1440, height: 900});

  // 4. Enter room -> switches to Ink surface, hides lobby nav links, releases idle wipe/trail canvases
  await page.fill("#name", "灰测房主");
  if (await page.isVisible("#key")) await page.fill("#key", process.env.REVIEW_SMOKE_CREATE_KEY || "");
  await page.click("#submit");
  await page.locator("#room").waitFor({state: "visible"});
  await page.waitForFunction(() => document.getElementById("wipe-canvas").hidden);

  assert.equal(await page.evaluate(() => document.body.dataset.surface), "ink");
  assert.equal(await page.locator("#room").evaluate(el => getComputedStyle(el).backgroundColor), "rgb(10, 10, 10)");
  assert.equal(await page.locator("#portal").isHidden(), true);
  assert.equal(await page.locator("#back").isHidden(), true);
  assert.equal(await page.locator("#crew").isVisible(), true);
  assert.equal(await page.locator("#wipe-canvas").evaluate(c => c.hidden && c.width === 0 && c.height === 0), true);
  assert.equal(await page.locator("#trail-canvas").evaluate(c => c.hidden && c.width === 0 && c.height === 0), true);

  for (const width of [1440, 1100, 900, 720, 540, 390]) {
    await page.setViewportSize({width, height: 800});
    const overflow = await page.locator(".topbar").evaluate(el => el.scrollWidth - el.clientWidth);
    assert(overflow <= 1, `in-room raster ${width}px topbar overflow ${overflow}px`);
  }
  await page.setViewportSize({width: 1440, height: 900});

  // 5. Add built-in example clip, verify stage tool banner on Laser (P) and Brush (B)
  await page.click("#addExample");
  await page.waitForFunction(() => {
    const v = document.getElementById("player");
    return v && !v.hidden && v.readyState >= 2;
  });
  assert.equal(await page.locator("#stageToolBanner").isHidden(), true);

  await page.click("#laserToggle");
  assert.equal(await page.locator("#stageToolBanner").isVisible(), true);
  assert.match(await page.locator("#stageModeFlag").textContent(), /LASER/);

  await page.click("#brushToggle");
  assert.equal(await page.locator("#stageToolBanner").isVisible(), true);
  assert.match(await page.locator("#stageModeFlag").textContent(), /BRUSH/);

  await page.click("#brushToggle");
  assert.equal(await page.locator("#stageToolBanner").isHidden(), true);

  // 6. Toggle motion preference inside room
  await page.click("#rasterMotionToggle");
  assert.equal(await page.evaluate(() => document.documentElement.dataset.motion), "off");
  assert.equal(await page.locator("#rasterMotionToggle").textContent(), "动效: 关");
  await page.click("#rasterMotionToggle");
  assert.equal(await page.evaluate(() => document.documentElement.dataset.motion), "on");

  // 7. Toggle between RASTER and Classic live inside the active room without dropping session
  await page.click("#uiModeToggle");
  assert.equal(await page.evaluate(() => document.documentElement.dataset.ui), "classic");
  assert.equal(await page.locator("#room").evaluate(el => getComputedStyle(el).backgroundColor), "rgb(252, 252, 253)");
  assert.equal(await page.locator("#connection").textContent(), "已连接");
  assert.equal(await page.locator("#queueCount").textContent(), "1");

  await page.click("#uiModeToggle");
  assert.equal(await page.evaluate(() => document.documentElement.dataset.ui), "raster");
  assert.equal(await page.locator("#room").evaluate(el => getComputedStyle(el).backgroundColor), "rgb(10, 10, 10)");

  // Clean leave restores lobby nav links
  await page.click("#leave");
  await page.locator("#entry").waitFor({state: "visible"});
  assert.equal(await page.locator("#portal").isVisible(), true);
  assert.equal(await page.locator("#back").isVisible(), true);
  assert.deepEqual(errors, []);
  console.log("PASS RASTER/Classic unified topbar, slimmed above-the-fold #entry, compositor hygiene, and stage banner");
} finally {
  await browser.close();
}
