// End-to-end verification for RASTER/27 UI mode, Classic gray-release toggle,
// URL override (?ui=classic / ?ui=raster), compositor hygiene, and stage banner.
import assert from "node:assert/strict";
import {chromium} from "playwright-core";

const address = new URL(process.argv[2]);
assert(["localhost", "127.0.0.1", "[::1]"].includes(address.hostname));
assert(["http:", "https:"].includes(address.protocol));

const browser = await chromium.launch({channel: "chrome"});
const errors = [];

try {
  const page = await browser.newPage({viewport: {width: 1440, height: 900}, reducedMotion: "no-preference"});
  page.setDefaultTimeout(12000);
  page.on("pageerror", err => errors.push(err.message));

  // 1. Default landing opens in RASTER mode with Sodium surface + pixel assets
  await page.goto(address.origin);
  await page.locator("#entry").waitFor({state: "visible"});
  assert.equal(await page.evaluate(() => document.documentElement.dataset.ui), "raster");
  assert.equal(await page.evaluate(() => document.body.dataset.surface), "sodium");
  assert.equal(await page.locator("body").evaluate(el => getComputedStyle(el).backgroundColor), "rgb(243, 172, 240)");
  assert.equal(await page.locator("#hero-canvas").isVisible(), true);
  assert.equal(await page.locator("#kpiFps svg").count(), 1);
  assert.equal(await page.locator("#rasterBrandLogo svg").count(), 1);
  assert.equal(await page.locator("#rasterMotionToggle").isVisible(), true);
  assert.equal(await page.locator("#uiModeToggle").textContent(), "经典版");

  // 2. Toggle to Classic mode, verify persistence across reload
  await page.click("#uiModeToggle");
  assert.equal(await page.evaluate(() => document.documentElement.dataset.ui), "classic");
  assert.equal(await page.evaluate(() => document.body.dataset.surface), undefined);
  assert.equal(await page.locator("body").evaluate(el => getComputedStyle(el).backgroundColor), "rgb(252, 252, 253)");
  assert.equal(await page.locator("#hero-canvas").isHidden(), true);
  assert.equal(await page.locator("#rasterMotionToggle").isHidden(), true);
  assert.equal(await page.locator("#uiModeToggle").textContent(), "新版界面");

  await page.reload();
  await page.locator("#entry").waitFor({state: "visible"});
  assert.equal(await page.evaluate(() => document.documentElement.dataset.ui), "classic");

  // 3. URL param ?ui=raster overrides stored classic preference
  await page.goto(`${address.origin}/?ui=raster`);
  await page.locator("#entry").waitFor({state: "visible"});
  assert.equal(await page.evaluate(() => document.documentElement.dataset.ui), "raster");
  // Persist raster via double toggle or explicit switch: test classic URL override too
  await page.goto(`${address.origin}/?ui=classic`);
  await page.locator("#entry").waitFor({state: "visible"});
  assert.equal(await page.evaluate(() => document.documentElement.dataset.ui), "classic");
  await page.click("#uiModeToggle");
  assert.equal(await page.evaluate(() => document.documentElement.dataset.ui), "raster");

  // 4. Enter room -> switches to Ink surface, releases hero & idle trail/wipe canvases
  await page.fill("#name", "灰测房主");
  if (await page.isVisible("#key")) await page.fill("#key", process.env.REVIEW_SMOKE_CREATE_KEY || "");
  await page.click("#submit");
  await page.locator("#room").waitFor({state: "visible"});
  await page.waitForFunction(() => document.getElementById("wipe-canvas").hidden);

  assert.equal(await page.evaluate(() => document.body.dataset.surface), "ink");
  assert.equal(await page.locator("#room").evaluate(el => getComputedStyle(el).backgroundColor), "rgb(10, 10, 10)");
  assert.equal(await page.locator("#hero-canvas").evaluate(c => c.width === 0 && c.height === 0), true);
  assert.equal(await page.locator("#wipe-canvas").evaluate(c => c.hidden && c.width === 0 && c.height === 0), true);
  assert.equal(await page.locator("#trail-canvas").evaluate(c => c.hidden && c.width === 0 && c.height === 0), true);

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

  // Clean leave
  await page.click("#leave");
  await page.locator("#entry").waitFor({state: "visible"});
  assert.deepEqual(errors, []);
  console.log("PASS RASTER/Classic gray-release toggle, URL override, compositor hygiene, and stage banner");
} finally {
  await browser.close();
}
