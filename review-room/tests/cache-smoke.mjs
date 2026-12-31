// Run against a local room server. The helper, its config, browser profiles
// and media all belong to this test. Never use an installed helper.
import assert from "node:assert/strict";
import {execFileSync, spawn} from "node:child_process";
import {once} from "node:events";
import {mkdtemp, readFile, readdir, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createInterface} from "node:readline";
import {chromium} from "playwright-core";
import {formatBytes} from "../web/clip-status.mjs";

const base = new URL(process.argv[2]);
assert.equal(base.hostname, "127.0.0.1");
const dir = await mkdtemp(join(tmpdir(), "apex-cache-test-"));
const bin = join(dir, process.platform === "win32" ? "helper.exe" : "helper");
const errors = [];
let helper, browser;
try {
  execFileSync("go", ["build", "-o", bin, "./cmd/apex-local-helper"], {
    cwd: new URL("../../local-helper/", import.meta.url),
  });
  helper = spawn(bin, ["-addr", "127.0.0.1:0", "-strict-addr", "-print-json", "-no-tray",
    "-config", join(dir, "test.json"), "-room-cache-dir", dir], {stdio: ["ignore", "pipe", "inherit"]});
  const lines = createInterface({input: helper.stdout});
  const [line] = await once(lines, "line", {signal: AbortSignal.timeout(10000)});
  const {addr, token} = JSON.parse(line);
  const origin = "http://" + addr;
  const readStats = async () => {
    const result = await fetch(origin + "/local-api/cache/stats", {headers: {"X-Helper-Token": token}});
    assert.ok(result.ok);
    return result.json();
  };
  const files = async () => (await readdir(join(dir, "ApexRoomCache"))).filter(path => /\.(media|meta\.json)$/.test(path));
  browser = await chromium.launch({channel: process.env.REVIEW_BROWSER_CHANNEL || "chrome"});
  async function enter(name, invite, disk = false, pairing) {
    const context = await browser.newContext();
    await context.route("**/local-api/**", async route => {
      const api = new URL(route.request().url());
      if (api.origin !== origin) return route.abort();
      if (pairing && api.pathname === "/local-api/pair/auto") await pairing.promise;
      return route.continue();
    });
    const url = new URL(invite?.url ?? base.href);
    if (disk) url.searchParams.set("helper", addr);
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(url.href);
    await page.uncheck("#directEnabled");
    await page.fill("#name", name);
    if (invite) await page.fill("#pass", invite.pass);
    await page.click("#submit");
    await page.waitForSelector("#room");
    if (disk && !pairing) await page.waitForSelector('#localHelperToggle[data-helper-state="connected"]');
    return page;
  }
  async function manager(context) {
    const page = await context.newPage();
    await page.goto(base.href);
    await page.click("#localHelperToggle");
    await page.waitForSelector("#localHelperDialog");
    return page;
  }
  async function clearIdle(page, button, result, expected = "已清理") {
    const prompts = [];
    const onPrompt = async dialog => { prompts.push(dialog.type()); await dialog.dismiss(); };
    page.on("dialog", onPrompt);
    await page.click(button);
    await page.locator(result).filter({hasText: expected}).waitFor();
    page.off("dialog", onPrompt);
    assert.deepEqual(prompts, []);
  }

  const host = await enter("房主");
  await host.click("#inviteButton");
  const invite = {url: await host.inputValue("#invite"), pass: await host.inputValue("#sharePass")};
  await host.click("#inviteDialog [data-close]");
  const receiver = await enter("磁盘甲", invite, true);
  const guest = await enter("浏览器", invite);
  const video = await readFile(new URL("../../site/demo-apex-clip.mp4", import.meta.url));
  await host.click("#network");
  await host.click("#pauseUpload");
  await host.click("#networkDialog [data-close]");
  await host.setInputFiles("#clipPicker", {name: "测试.mp4", mimeType: "video/mp4", buffer: video});
  await receiver.locator("#receiveCache").filter({hasText: "助手缓存 · 0 B"}).waitFor();
  await guest.locator("#receiveCache").filter({hasText: "浏览器缓存 · 0 B"}).waitFor();
  await host.click("#network");
  await host.click("#pauseUpload");
  await host.click("#networkDialog [data-close]");
  await receiver.waitForSelector(".clip-info.is-ready");
  await guest.waitForSelector(".clip-info.is-ready");
  const size = formatBytes(video.length);
  assert.equal(await receiver.textContent("#receiveCache"), "助手缓存 · " + size);
  assert.equal(await guest.textContent("#receiveCache"), "浏览器缓存 · " + size);
  console.log("PASS visible browser and assistant cache labels while paused, final byte counts after resume");
  const pairing = Promise.withResolvers();
  const other = await enter("磁盘乙", invite, true, pairing);
  try {
    await other.waitForSelector("#mediaStatus");
    assert.equal(await other.textContent("#receiveStage"), "正在连接桌面助手");
    assert.equal(await other.textContent("#receiveETA"), "");
  } finally {
    pairing.resolve();
  }
  await other.waitForSelector('#localHelperToggle[data-helper-state="connected"]');
  await other.waitForSelector(".clip-info.is-ready");
  console.log("PASS pending pairing shows the actual wait before trying the assistant cache");
  await other.click("#leave");
  await other.waitForSelector("#entry");
  assert.equal((await files()).length, 2);
  const requests = [];
  receiver.context().on("request", request => {
    if (new URL(request.url()).pathname.includes("/chunks/")) requests.push(request.method());
  });
  await receiver.reload();
  await receiver.waitForSelector(".clip-info.is-ready");
  await receiver.waitForSelector('#localHelperToggle[data-helper-state="connected"]');
  assert.deepEqual(requests, [], "reload must reuse the cached copy");
  const disk = await manager(receiver.context());
  await disk.waitForFunction(() => document.querySelector("#localHelperCacheStats").textContent.includes("使用中"));
  // Cache cleanup may also collect idle staging files. It must preserve
  // the active video even when another tab triggers the cleanup.
  await clearIdle(disk, "#localHelperClearCache", "#localHelperCacheResult", "正在使用");
  assert.equal((await files()).length, 2);
  assert.equal((await readStats()).activeClips, 1);
  await receiver.close();
  for (let i = 0; i < 100 && (await readStats()).activeClips; i++) {
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  assert.equal((await readStats()).activeClips, 0);
  await disk.click("#localHelperDialog [data-close]");
  await disk.click("#localHelperToggle");
  await disk.waitForSelector("#localHelperClearCache:enabled");
  await clearIdle(disk, "#localHelperClearCache", "#localHelperCacheResult");
  assert.deepEqual(await files(), []);
  await clearIdle(disk, "#localHelperClearCache", "#localHelperCacheResult", "暂无可清理的缓存");
  assert.deepEqual(await files(), []);
  console.log("PASS shared cache, one viewer leaving, reload without downloads, active protection and idle cleanup");

  const opfs = await manager(guest.context());
  await opfs.waitForFunction(() => document.querySelector("#browserCacheStats").textContent.includes("已跳过"));
  assert.ok(await opfs.isDisabled("#browserCacheClear"));
  await guest.close();
  await opfs.click("#localHelperDialog [data-close]");
  await opfs.click("#localHelperToggle");
  await opfs.waitForSelector("#browserCacheClear:enabled");
  await clearIdle(opfs, "#browserCacheClear", "#browserCacheResult");
  assert.equal(await opfs.evaluate(async () => {
    const {inspectBrowserCache} = await import("/browser-room-cache.mjs");
    return (await inspectBrowserCache()).clips;
  }), 0);
  assert.equal(await host.innerText("#queueCount"), "1");
  assert.deepEqual(errors, []);
  console.log("PASS active browser room protected, stale browser files cleared, playlist preserved");
} finally {
  await browser?.close();
  if (helper?.pid && helper.exitCode == null && helper.signalCode == null) {
    const stopped = once(helper, "exit");
    helper.kill();
    await stopped;
  }
  await rm(dir, {recursive: true, force: true});
}
