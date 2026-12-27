// Only use the checked-in real-recording fixture and an isolated loopback room.
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {fileURLToPath} from "node:url";
import {chromium} from "playwright-core";
import {observeMedia} from "./observe-media.mjs";

const url = new URL(process.argv[2]);
assert.equal(url.hostname, "127.0.0.1");
const file = fileURLToPath(new URL("../../tests/fixtures/recordings-v1/B.mp4", import.meta.url));
const original = await readFile(file);
const noCombat = fileURLToPath(new URL("../../tests/fixtures/recordings-v1/C.mp4", import.meta.url));
const browser = await chromium.launch({channel: "chrome"});
const clients = [], registrations = [], errors = [], admissions = [];
const direct = process.argv.includes("--direct");

async function join(name, address, pass) {
  const page = await browser.newPage({viewport: {width: 1280, height: 800}});
  const client = {page};
  clients.push(client);
  page.on("pageerror", error => errors.push(error.message));
  page.on("websocket", ws => ws.on("framereceived", ({payload}) => {
    client.state = observeMedia(client.state, JSON.parse(payload.toString()));
  }));
  page.on("request", req => {
    if (req.method() !== "POST") return;
    const path = new URL(req.url()).pathname;
    if (path.endsWith("/clips")) registrations.push(req.postDataJSON());
    if (/\/rooms(\/[^/]+\/(join|ingest)|\/workspace)?$/.test(path)) admissions.push(path);
  });
  await page.route("**/local-api/**", route => route.abort());
  await page.goto(address);
  await page.locator("#directEnabled").setChecked(direct);
  await page.fill("#name", name);
  if (pass) await page.fill("#pass", pass);
  await page.click("#submit");
  await page.locator("#addClips:enabled").waitFor();
  return page;
}

async function drop(page, selector) {
  const cdp = await page.context().newCDPSession(page);
  const target = page.locator(selector);
  await target.scrollIntoViewIfNeeded();
  const box = await target.boundingBox();
  for (const type of ["dragEnter", "dragOver", "drop"]) {
    await cdp.send("Input.dispatchDragEvent", {
      type, x: box.x + box.width / 2, y: box.y + box.height / 2,
      data: {items: [], files: [file], dragOperationsMask: 1},
    });
  }
  await cdp.detach();
}

async function stagedFiles(page) {
  return page.evaluate(async () => {
    const files = [];
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle("apex-review-manual-cuts");
    for await (const room of root.values()) {
      for await (const seat of room.values()) {
        for await (const handle of seat.values()) files.push((await handle.getFile()).size);
      }
    }
    return files;
  });
}

const warns = page => page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", {cancelable: true})));
async function pick(page, recording = file) {
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.click("#cutFilePick")]);
  assert.equal(chooser.isMultiple(), false);
  await chooser.setFiles(recording);
}

async function ready(count) {
  await Promise.all(clients.map(({page}) => page.waitForFunction(count =>
    document.querySelector("#clipCount").textContent === String(count) &&
    document.querySelectorAll(".clip-info.is-ready").length === count, count, {timeout: 45000})));
  for (const {state} of clients) {
    assert.equal(state.members.length, 3);
    assert.equal(state.clips.length, count);
    assert(state.clips.every(clip => state.members.every(member => clip.progress[member.id] === 1)));
  }
}

try {
  const host = await join("甲", url.href);
  await host.click("#inviteButton");
  const invite = await host.inputValue("#invite"), pass = await host.inputValue("#sharePass");
  await host.click("#inviteDialog [data-close]");
  const page = await join("乙", invite, pass);
  await join("丙", invite, pass);
  await page.click("#autoCut");
  const choices = page.locator("#cutFileChoices input");
  const confirm = page.locator("#cutFileConfirm");
  const status = page.locator("#cutFileStatus");
  assert(await page.locator("#cutFilePick").isVisible(), "existing recordings need a file picker");
  assert(await page.locator("#cutPick").isVisible(), "watching remains optional");

  await pick(page, []);
  assert.equal(await warns(page), false);
  const failed = Promise.withResolvers();
  await page.route("**/assets/efficientsed/model.json", async route => {
    await failed.promise;
    await route.fulfill({status: 503});
  }, {times: 1});
  const reading = page.waitForRequest("**/assets/efficientsed/model.json");
  await drop(page, "#cutFileDrop");
  await reading;
  assert(await warns(page));
  failed.resolve();
  await status.filter({hasText: /失败/}).waitFor();
  assert.equal(registrations.length, 0);
  assert.equal(await warns(page), false);

  await pick(page, noCombat);
  await status.filter({hasText: /没有发现候选片段/}).waitFor({timeout: 45000});
  assert.equal(await warns(page), false);
  await drop(page, "#cutDrop");
  await choices.first().waitFor({timeout: 45000});
  await page.click("#cutFileCancel");
  assert.equal(await warns(page), false);
  assert.equal(registrations.length, 0);
  console.log("PASS picker cancel, failed analysis, no candidates and explicit cancellation kept the original local");

  for (const method of ["picker", "drop"]) {
    const before = registrations.length;
    if (method === "picker") await pick(page);
    else {
      // An isolated OPFS directory substitutes only for the native directory prompt.
      await page.evaluate(() => {
        window.showDirectoryPicker = async () =>
          (await navigator.storage.getDirectory()).getDirectoryHandle("Recordings", {create: true});
      });
      await page.click("#cutPick");
      await page.locator("#cutStatus").filter({hasText: /正在监听/}).waitFor();
      await drop(page, "#cutFileDrop");
    }
    await choices.first().waitFor({timeout: 45000});
    assert.equal(await choices.count(), 1);
    assert.match(await page.innerText("#cutFileChoices"), /11\.84.*33\.84/);
    assert(await warns(page), "a pending local selection needs a navigation warning");
    assert.equal(await choices.first().isChecked(), false);
    await page.locator("#cutFileChoices button").first().click();
    await page.waitForFunction(() => document.querySelector("#cutFilePreview").currentTime > 12);
    assert(await confirm.isDisabled());
    await choices.first().check();
    await page.click("#cutDialog [data-close]");
    await page.click("#autoCut");
    assert(await choices.first().isChecked());
    assert.equal(registrations.length, before);
    assert(clients.every(c => c.state.clips.length === before && !c.state.cutTasks?.length));
    await confirm.click();
    await status.filter({hasText: /已加入复盘清单/}).waitFor({timeout: 45000});
    await ready(before + 1);
    assert.equal(registrations.length, before + 1);
    const clip = registrations.at(-1);
    assert.ok(Math.abs(clip.duration - 22) < 0.25, "a manual share must not include the preceding keyframe interval");
    assert.equal(clip.autoCut, undefined);
    assert.equal(clip.preferDirect, direct);
    assert.equal(await warns(page), false);
    assert.equal(admissions.length, 3);
    console.log("PASS", method, "selected range only", clip.duration, "s, 3/3 ready, 3 seats");
  }
  await host.waitForFunction(() => {
    const video = document.querySelector("#player");
    return video.readyState >= 2 && Math.abs(video.duration - 22) < 0.25;
  });
  assert.match(await page.innerText("#cutStatus"), /正在监听/);
  await page.click("#cutDialog [data-close]");
  await drop(page, "#videoStage");
  await page.locator("#cutShareWhole").waitFor();
  assert.equal(registrations.length, 2, "dropping a source onto the player needs an explicit choice");
  await page.click("#cutShareWhole");
  await ready(3);
  assert.equal(registrations.at(-1).size, original.length);
  assert.deepEqual(await readFile(file), original);
  console.log("PASS explicit whole-file sharing, original unchanged");

  const sizes = registrations.slice(0, 2).map(clip => clip.size).sort();
  assert.deepEqual((await stagedFiles(page)).sort(), sizes);
  await page.reload();
  await page.locator("#autoCut").filter({hasText: "恢复监听"}).waitFor();
  await page.click("#autoCut");
  assert.match(await page.innerText("#cutStatus"), /监听已暂停/);
  await page.click("#cutResume");
  await page.locator("#cutStatus").filter({hasText: /正在监听/}).waitFor();
  await page.click("#cutStop");
  assert.equal(await page.innerText("#autoCut"), "自动剪辑");
  assert.equal(registrations.length, 3);
  assert.equal(admissions.length, 3);
  assert.deepEqual((await stagedFiles(page)).sort(), sizes);
  console.log("PASS independent watch, same-tab reload reminder and explicit resume");

  await page.route("**/api/rooms/*/clips", route => route.fulfill({status: 507, json: {error: "存储不足"}}), {times: 1});
  await pick(page);
  await choices.first().check({timeout: 45000});
  await confirm.click();
  await status.filter({hasText: /存储不足/}).waitFor({timeout: 45000});
  assert.deepEqual((await stagedFiles(page)).sort(), sizes, "a rejected registration must release its temporary file");
  assert.equal(registrations.length, 4);
  assert(registrations.at(-1).duration < 23);
  assert(clients.every(c => c.state.clips.length === 3));
  await page.click("#cutDialog [data-close]");
  await page.click("#leave");
  await page.locator("#name").waitFor();
  assert.deepEqual(await stagedFiles(page), []);
  assert.deepEqual(errors, []);
  console.log("PASS retained only confirmed cuts across refresh and cleared them on leave");
} catch (error) {
  for (const {page} of clients) console.log(await page.locator("#cutDialog").innerText({timeout: 1000}).catch(() => ""));
  console.error(errors);
  throw error;
} finally {
  await browser.close();
}
