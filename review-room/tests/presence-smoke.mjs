// Run against an isolated loopback instance. Use real seats and animation
// frames so replacing the roster with a static "after" image fails the test.
import assert from "node:assert/strict";
import {chromium} from "playwright-core";

const address = new URL(process.argv[2]);
assert(["localhost", "127.0.0.1", "[::1]"].includes(address.hostname));
assert(["http:", "https:"].includes(address.protocol));
const browser = await chromium.launch({channel:"chrome"});
const errors = [];
const host = await browser.newPage({reducedMotion:"no-preference"});
const guest = await browser.newPage({viewport:{width:390,height:844}, reducedMotion:"reduce"});
for (const page of [host, guest]) {
  page.setDefaultTimeout(12000);
  page.on("pageerror", error => errors.push(error.name));
}

async function observe() {
  await host.evaluate(() => {
    const first = document.querySelector("#team>div");
    const avatar = document.querySelector("#avatars>span");
    const frames = [];
    let id;
    function sample() {
      const entry = document.querySelector("#entry");
      const wipe = document.querySelector("#wipe-canvas");
      const seats = document.querySelectorAll("#team>div");
      frames.push({
        stable: !first || (seats[0] === first && avatar === document.querySelector("#avatars>span")),
        entry: entry.hidden ? 0 : Number(getComputedStyle(entry).opacity),
        wipeActive: Boolean(wipe && wipe.classList.contains("is-active")),
        x: seats[0]?.getBoundingClientRect().left,
        alpha: seats[1] ? Number(getComputedStyle(seats[1]).opacity) : 0,
      });
      id = requestAnimationFrame(sample);
    }
    sample();
    window.stopObserving = () => {
      cancelAnimationFrame(id);
      return frames;
    };
  });
}

async function checkMotion(joining) {
  await host.waitForFunction(join => {
    const seats = document.querySelectorAll("#team>div");
    return join ? seats.length === 2 && Number(getComputedStyle(seats[1]).opacity) === 1 : seats.length === 1;
  }, joining);
  const frames = await host.evaluate(() => window.stopObserving());
  assert(frames.every(f => f.stable), "the original member kept their DOM nodes");
  const alpha = [...new Set(frames.map(f => f.alpha).filter(a => a > 0 && a < 1))];
  assert(alpha.length >= 3, "member changes include intermediate frames");
  assert.equal(alpha[0] < alpha.at(-1), joining, "member fades in or out in the right direction");
  assert(new Set(frames.map(f => Math.round(f.x))).size >= 3, "the original member moves smoothly");
}

async function ready(page, time) {
  await page.waitForFunction(expected => {
    const v = document.querySelector("#player");
    return !v.hidden && v.readyState >= 2 && !v.seeking && Math.abs(v.currentTime - expected) < .002;
  }, time);
}

try {
  await host.goto(address.origin);
  await host.waitForSelector(".tour-picture.drawing");
  const paper = await host.locator("body").evaluate(el => getComputedStyle(el).backgroundColor);
  await host.click("[data-scene=slow]");
  await host.waitForFunction(() => {
    const v = document.querySelector("#preview");
    return v.muted && !v.paused && v.playbackRate === .5 && v.currentTime > 3.5;
  });
  await host.click("#previewToggle");
  await host.press("#previewSeek", "Home");
  assert(await host.locator("#preview").evaluate(v => v.paused && v.currentTime === 0));
  await host.click("[data-scene=draw]");
  await host.fill("#name", "房主");
  if (await host.isVisible("#key")) await host.fill("#key", process.env.REVIEW_SMOKE_CREATE_KEY || "");
  await observe();
  await host.click("#submit");
  await host.waitForSelector("#team>div");
  await host.waitForSelector("#entry", {state:"hidden"});
  const frames = await host.evaluate(() => window.stopObserving());
  const uiMode = await host.evaluate(() => document.documentElement.dataset.ui);
  if (uiMode === "raster") {
    assert(frames.some(f => f.wipeActive), "raster entry transitions via pixel wipe");
  } else {
    assert(frames.some(f => f.entry > .05 && f.entry < .95), "entry fades into the room");
  }
  assert(await host.locator("#preview").evaluate(v => v.paused));
  assert.equal(await host.textContent("#queueCount"), "0");
  const roomBg = await host.locator("#room").evaluate(el => getComputedStyle(el).backgroundColor);
  if (uiMode === "raster") {
    assert.equal(paper, "rgb(243, 172, 240)", "raster lobby uses sodium surface");
    assert.equal(roomBg, "rgb(10, 10, 10)", "raster room uses ink dark surface");
  } else {
    assert.equal(roomBg, paper);
  }
  assert(await host.isHidden("#flow"));
  assert(await host.isHidden("#motion"));
  await host.click("#inviteSeat");
  const invitation = await host.inputValue("#invite");
  const pass = await host.inputValue("#sharePass");
  await host.keyboard.press("Escape");
  await guest.goto(address.origin);
  await guest.waitForSelector(".tour-picture.drawing");
  assert(await guest.locator("#preview").evaluate(v => v.paused));
  await guest.fill("#name", "队友");
  await guest.click("#joinTab");
  assert.equal(await guest.inputValue("#name"), "队友");
  await guest.locator("#roomLink").evaluate((field, text) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", text);
    field.dispatchEvent(new ClipboardEvent("paste", {clipboardData, cancelable:true}));
  }, invitation + "\n房间口令：" + pass);
  assert(await guest.inputValue("#pass") === pass, "paste recognizes the room passphrase");
  await guest.uncheck("#directEnabled");
  await observe();
  await guest.click("#submit");
  await guest.waitForSelector("#room");
  await checkMotion(true);
  assert(await guest.locator("#team").evaluate(el => !el.getAnimations({subtree:true}).length));
  assert.equal(await guest.evaluate(() => document.documentElement.scrollWidth), 390);
  await observe();
  await guest.click("#leave");
  await checkMotion(false);
  await guest.waitForSelector("#entry");
  assert(await host.isHidden("#flow"));
  console.log("PASS shared theme, invitation paste, continuous join and leave, static waiting room and reduced motion");

  // A lone direct-mode sharer has no cloud copy to recover from.
  await host.click("#addExample");
  await ready(host, 0);
  await host.click("#stepForward");
  await ready(host, 1 / 30);
  await host.reload();
  await ready(host, 1 / 30);
  assert.equal(await host.textContent("#queueCount"), "1");
  assert(await host.isHidden("#flow"));
  assert(await host.locator("#preview").evaluate(v => v.paused && !v.currentSrc));
  await guest.goto(invitation);
  await guest.fill("#name", "队友");
  await guest.fill("#pass", pass);
  await guest.uncheck("#directEnabled");
  // Limit the guest's actual download to make intermediate byte counts observable.
  const cdp = await guest.context().newCDPSession(guest);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditionsByRule", {offline:false, matchedNetworkConditions:[
    {urlPattern:"", latency:10, downloadThroughput:400000, uploadThroughput:-1},
  ]});
  await guest.click("#submit");
  await guest.waitForFunction(() => document.querySelector("#receiveMeter").value > .06);
  assert(await guest.isHidden("#flow") && await guest.isHidden("#motion"), "reduced motion keeps the native progress bar");
  await guest.emulateMedia({reducedMotion:"no-preference"});
  await guest.waitForSelector("#flow");
  await guest.waitForFunction(() => document.querySelector("#receiveMeter").value > .2);
  const percent = await guest.locator("#receiveMeter").evaluate(bar => bar.value);
  assert(await guest.locator("#flow").evaluate(canvas => {
    const data = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
    return data.some((v, i) => i % 4 === 3 && v);
  }), "incoming bytes light up the progress track");
  await guest.click("#motion");
  await guest.waitForFunction(p => document.querySelector("#receiveMeter").value > p + .05, percent);
  assert(await guest.isHidden("#flow"), "pausing motion does not pause the transfer");
  await guest.click("#motion");
  await guest.waitForSelector("#flow");
  await ready(guest, 1 / 30);
  assert(await guest.isHidden("#flow") && await guest.isHidden("#motion"));
  console.log("PASS live transfer progress, manual motion pause and cleanup on playback");
  await guest.click("#stepForward");
  await Promise.all([host, guest].map(page => ready(page, 2 / 30)));
  for (const page of [guest, host]) {
    await page.click("#leave");
    await page.waitForSelector("#entry");
  }
  assert.deepEqual(errors, []);
  console.log("PASS direct-only sample reload, late join and shared frame stepping");
} finally {
  await browser.close();
}
