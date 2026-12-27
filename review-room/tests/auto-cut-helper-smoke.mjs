import assert from "node:assert/strict";
import {execFileSync, spawn} from "node:child_process";
import {once} from "node:events";
import {chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createInterface} from "node:readline";
import {chromium} from "playwright-core";
import {DEFAULT_STORAGE_KEY} from "../../site/local-helper-client.mjs";

const url = new URL(process.argv[2]);
assert.equal(url.hostname, "127.0.0.1");
const dir = await mkdtemp(join(tmpdir(), "room-output-"));
const recordings = join(dir, "Recordings");
const output = join(recordings, "ApexLocalCut");
const sample = new URL("../../site/demo-apex-clip.mp4", import.meta.url);
let helper, browser, page;
try {
  await mkdir(recordings);
  const bin = join(dir, process.platform === "win32" ? "helper.exe" : "helper");
  execFileSync("go", ["build", "-o", bin, "./cmd/apex-local-helper"], {
    cwd: new URL("../../local-helper/", import.meta.url),
  });
  helper = spawn(bin, ["-addr", "127.0.0.1:0", "-strict-addr", "-no-tray", "-print-json",
    "-config", join(dir, "test.json"), "-room-auto-cut-dir", recordings], {stdio: ["ignore", "pipe", "inherit"]});
  const lines = createInterface({input: helper.stdout});
  const [line] = await once(lines, "line", {signal: AbortSignal.timeout(15000)});
  const origin = "http://" + JSON.parse(line).addr;

  browser = await chromium.launch({channel: "chrome"});
  page = await browser.newPage();
  let conflict;
  await page.route("**/local-api/**", async route => {
    const request = route.request();
    const endpoint = new URL(request.url());
    if (endpoint.origin !== origin) return route.abort();
    if (request.method() === "POST" && endpoint.pathname === "/local-api/pick-dir") {
      return route.fulfill({
        headers: {"access-control-allow-origin": url.origin},
        json: {ok: false, cancelled: true, scope: "room-auto-cut"},
      });
    }
    if (request.method() === "POST" && endpoint.pathname === "/local-api/writes") {
      const {relPath} = request.postDataJSON();
      if (!conflict && /^ApexLocalCut\/\d{4}-\d{2}-\d{2}\/冲突\/manifest\.json$/.test(relPath)) {
        conflict = join(recordings, relPath);
        await mkdir(conflict);
      }
    }
    await route.continue();
  });
  await page.addInitScript(({key, origin}) => {
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({origin, everConnected: true}));
  }, {key: DEFAULT_STORAGE_KEY, origin});
  const writes = [];
  let registrations = 0;
  page.on("request", request => {
    if (request.method() === "POST" && /^\/api\/rooms\/[^/]+\/clips$/.test(new URL(request.url()).pathname)) registrations++;
  });
  page.on("response", res => {
    const endpoint = new URL(res.url());
    if (endpoint.origin === origin && endpoint.pathname.startsWith("/local-api/writes")) {
      writes.push([res.request().method(), res.ok()]);
    }
  });
  await page.goto(url.href);
  await page.setChecked("#directEnabled", process.argv.includes("--direct"));
  await page.fill("#name", "本机测试");
  await page.click("#submit");
  await page.waitForSelector("#room");
  await page.waitForSelector('#localHelperToggle[data-helper-state="connected"]');
  await page.click("#autoCut");
  const cancelled = page.waitForResponse(origin + "/local-api/pick-dir");
  await page.click("#cutPick");
  await cancelled;
  await page.locator("#cutResume").waitFor();
  assert.ok(await page.isHidden("#cutDrop"));
  const notice = await page.innerText("#cutStatus");
  assert.match(notice, /未开启/);
  assert.doesNotMatch(notice, /拖入/);
  console.log("PASS cancelling the helper picker keeps the previous folder available without suggesting a hidden drop target");
  await page.click("#cutResume");
  await page.waitForFunction(() => document.querySelector("#cutStatus").textContent.includes("正在监听"));
  assert.deepEqual(writes, [["POST", true], ["PUT", true], ["DELETE", true]]);
  assert.deepEqual(await readdir(output), [".apex-local-cut-v1"]);
  if (process.platform !== "win32" && process.getuid() !== 0) {
    await page.click("#cutStop");
    const mode = (await stat(output)).mode & 0o777;
    try {
      await chmod(output, 0o555);
      await page.click("#cutResume");
      await page.waitForFunction(() => document.querySelector("#cutStatus").textContent.includes("无法写入"));
      assert.ok(await page.isVisible("#cutResume"));
    } finally {
      await chmod(output, mode);
    }
    await page.click("#cutResume");
    await page.waitForFunction(() => document.querySelector("#cutStatus").textContent.includes("正在监听"));
    console.log("PASS blocked read-only output, resumed after restoring access");
  }

  const fileName = "排位.mp4";
  const original = join(recordings, fileName);
  await copyFile(sample, original);
  await page.waitForFunction(() => document.querySelector("#cutTasks").textContent.includes("已交给复盘清单"),
    null, {timeout: 60000});
  const day = (await readdir(output)).find(name => /^\d{4}-\d{2}-\d{2}$/.test(name));
  assert.ok(day);
  const match = join(output, day, "排位");
  const manifest = JSON.parse(await readFile(join(match, "manifest.json"), "utf8"));
  assert.equal(manifest.source, fileName);
  assert.equal(manifest.clips.length, 1);
  const [clip] = manifest.clips;
  assert.equal(clip.saved, true);
  assert.equal(clip.exportMode, "copy");
  assert.equal(clip.verificationError, null);
  assert.equal((await stat(join(match, clip.name))).size, clip.bytes);
  assert.ok(clip.bytes > 0 && clip.bytes < (await stat(original)).size);
  assert.deepEqual((await readdir(match)).sort(), ["manifest.json", clip.name].sort());
  assert.ok((await readFile(original)).equals(await readFile(sample)));
  assert.equal(registrations, 1);
  console.log("PASS helper preflight discarded, original unchanged, manifest and clip saved, shared", clip.name, clip.bytes);
  await copyFile(sample, join(recordings, "冲突.mp4"));
  await page.waitForFunction(() => document.querySelector("#cutTasks").textContent.includes("成片已保存 · 剪辑记录写入失败 · 未投递"),
    null, {timeout: 60000});
  await page.click("#cutStop");
  assert.ok(conflict);
  assert.equal(registrations, 1);
  const saved = clip.name.replace(/^排位/, "冲突");
  assert.equal((await stat(join(conflict, "..", saved))).size, clip.bytes);
  assert.deepEqual((await readdir(join(conflict, ".."))).sort(), ["manifest.json", saved].sort());
  assert.deepEqual(await readdir(conflict), []);
  console.log("PASS manifest conflict retained the clip, preserved the existing directory and skipped registration");
  await page.click("#cutDialog [data-close]");
  await page.locator("#readyButton").filter({hasText: "1/1"}).waitFor();
  const reads = [];
  page.on("request", req => {
    if (req.method() !== "GET") return;
    const path = new URL(req.url()).pathname;
    if (path.includes("/chunks/")) reads.push("relay");
    if (path.startsWith("/local-api/files/")) reads.push("helper");
  });
  await page.reload();
  await page.locator("#addClips:enabled").waitFor();
  await page.locator('#localHelperToggle[data-helper-state="connected"]').waitFor({timeout: 6000});
  await page.locator("#readyButton").filter({hasText: "1/1"}).waitFor({timeout: 10000});
  await page.waitForFunction(() => !document.querySelector("#player").hidden && document.querySelector("#player").readyState >= 2);
  assert(reads.includes("helper"));
  assert(!reads.includes("relay"));
  assert.equal(registrations, 1);
  console.log("PASS reload with helper only for auto-cut and browser cache retained the local source");
  await page.click("#autoCut");
  await page.click("#cutResume");
  await page.locator("#cutStatus").filter({hasText: "正在监听"}).waitFor();
  assert.match(await page.innerText("#cutHelperNoticeText"), /助手已连接/);
  await page.click("#cutOpenHelper");
  await page.click("#localHelperDisconnect");
  await page.locator("#localHelperDialog").waitFor({state: "hidden"});
  await page.locator("#cutStatus").filter({hasText: "已停止监听"}).waitFor();
  assert.ok(await page.isVisible("#cutPick"));
  assert.ok(await page.isHidden("#cutResume"));
  assert.equal(registrations, 1);
  console.log("PASS disconnect stopped the helper watch and offered a browser directory, no stale resume");
} catch (error) {
  if (page && !page.isClosed()) console.error(await page.locator("#cutDialog").textContent({timeout: 1000}).catch(() => ""));
  throw error;
} finally {
  await browser?.close();
  if (helper?.pid && helper.exitCode === null && helper.signalCode === null) {
    const exit = once(helper, "exit");
    helper.kill();
    await exit;
  }
  await rm(dir, {recursive: true, force: true});
}
