import assert from "node:assert/strict";
import {execFileSync, spawn} from "node:child_process";
import {once} from "node:events";
import {chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes} from "node:fs/promises";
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

async function checkClipReads(commits, fileReads, relPath, bytes) {
  const outputs = await Promise.all(commits.map(response => response.json()));
  const clip = outputs.find(output => output.scope === "room-auto-cut" && output.relPath === relPath);
  assert.ok(clip?.token, "missing committed clip token");
  const path = "/local-api/files/" + encodeURIComponent(clip.token);
  let fullReads = 0, ranges = 0, rangeBytes = 0;
  for (const response of fileReads) {
    if (new URL(response.url()).pathname !== path) continue;
    const request = response.request();
    const range = request.headers().range;
    const {responseBodySize} = await request.sizes();
    if (range === undefined) {
      assert.equal(response.status(), 200);
      assert.equal(responseBodySize, bytes);
      fullReads++;
      continue;
    }
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    assert.ok(match, range);
    const start = Number(match[1]), end = Number(match[2]);
    assert.ok(start <= end && end < bytes, range);
    assert.equal(response.status(), 206);
    assert.equal(response.headers()["content-range"], `bytes ${start}-${end}/${bytes}`);
    assert.equal(responseBodySize, end - start + 1);
    ranges++;
    rangeBytes += responseBodySize;
  }
  assert.equal(fullReads, 1, "only sharing should read the entire committed clip");
  assert.ok(ranges > 0 && rangeBytes < bytes, `duration check read ${rangeBytes}/${bytes} bytes in ${ranges} ranges`);
  console.log("PASS committed clip duration and sharing reads", {ranges, rangeBytes, fullReads, bytes});
}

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
  let conflict, changed, reading, changeFolderOnShare = false, holdRead;
  const savedDirs = new Map();
  await page.route("**/local-api/**", async route => {
    const request = route.request();
    const endpoint = new URL(request.url());
    if (endpoint.origin !== origin) return route.abort();
    const wholeFile = request.method() === "GET" && endpoint.pathname.startsWith("/local-api/files/") &&
      !request.headers().range;
    if (holdRead && wholeFile) {
      holdRead.resolve(route);
      return;
    }
    if (!reading && wholeFile) {
      reading = await page.innerText("#cutTasks");
    }
    if (changeFolderOnShare && wholeFile) {
      changeFolderOnShare = false;
      return route.fulfill({
        status: 409, headers: {"access-control-allow-origin": url.origin},
        json: {code: "room_folder_changed"},
      });
    }
    if (request.method() === "POST" && endpoint.pathname === "/local-api/pick-dir") {
      return route.fulfill({
        headers: {"access-control-allow-origin": url.origin},
        json: {ok: false, cancelled: true, scope: "room-auto-cut"},
      });
    }
    if (request.method() === "POST" && endpoint.pathname === "/local-api/writes") {
      const {relPath} = request.postDataJSON();
      const manifest = /^ApexLocalCut\/(\d{4}-\d{2}-\d{2}\/[^/]+)\/manifest\.json$/.exec(relPath);
      if (manifest) savedDirs.set(manifest[1].split("/")[1], manifest[1]);
      if (!conflict && /^ApexLocalCut\/\d{4}-\d{2}-\d{2}\/冲突\/manifest\.json$/.test(relPath)) {
        conflict = join(recordings, relPath);
        await mkdir(conflict);
      }
      if (!changed && /^ApexLocalCut\/\d{4}-\d{2}-\d{2}\/变动\/manifest\.json$/.test(relPath)) {
        const match = join(recordings, relPath, "..");
        const [name] = (await readdir(match)).filter(name => name.endsWith(".mp4"));
        changed = join(match, name);
        const saved = await stat(changed);
        await utimes(changed, saved.atime, new Date(saved.mtimeMs - 60000));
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

  holdRead = Promise.withResolvers();
  await copyFile(sample, join(recordings, "停止.mp4"));
  await page.locator("#cutTasks li").filter({hasText: "停止__F01"}).waitFor({timeout: 60000});
  const timeout = setTimeout(() => holdRead.reject(Error("missing full read")), 15000);
  const held = await holdRead.promise.finally(() => clearTimeout(timeout));
  holdRead = null;
  assert.match(await page.innerText("#cutTimer"), /准备分享/);
  await page.click("#cutStop");
  await held.continue();
  assert.equal((await held.request().response())?.status(), undefined, "stopping should cancel the pending full read");
  assert.match(await page.innerText("#cutTasks"), /已停止/);
  assert.doesNotMatch(await page.innerText("#cutTasks"), /正在读取|校验成片|正在加入|已交给/);
  assert.equal(registrations, 0);
  const savedDir = join(output, savedDirs.get("停止"));
  const savedClip = JSON.parse(await readFile(join(savedDir, "manifest.json"), "utf8")).clips[0];
  assert(savedClip.saved && savedClip.bytes > 0);
  assert.equal((await stat(join(savedDir, savedClip.name))).size, savedClip.bytes);
  console.log("PASS stopping while reading a saved clip cancelled the full read and skipped registration");
  await page.click("#cutResume");
  await page.locator("#cutStatus").filter({hasText: "正在监听"}).waitFor();

  const fileName = "排位.mp4";
  const original = join(recordings, fileName);
  const commits = [], fileReads = [];
  function observeCut(response) {
    const endpoint = new URL(response.url());
    if (endpoint.origin !== origin) return;
    const method = response.request().method();
    if (method === "POST" && /^\/local-api\/writes\/[^/]+\/commit$/.test(endpoint.pathname) && response.ok()) commits.push(response);
    if (method === "GET" && endpoint.pathname.startsWith("/local-api/files/") &&
        endpoint.searchParams.get("scope") === "room-auto-cut") fileReads.push(response);
  }
  page.on("response", observeCut);
  const stages = await page.locator("#cutTasks").evaluateHandle(list => {
    const labels = new Set();
    const observer = new MutationObserver(() => {
      for (const label of list.querySelectorAll("span")) labels.add(label.textContent);
    });
    observer.observe(list, {subtree: true, childList: true, characterData: true});
    return {labels, observer};
  });
  await copyFile(sample, original);
  await page.waitForFunction(() => document.querySelector("#cutTasks").textContent.includes("已交给复盘清单"),
    null, {timeout: 60000});
  page.off("response", observeCut);
  const labels = await stages.evaluate(({labels, observer}) => {
    observer.disconnect();
    return [...labels];
  });
  await stages.dispose();
  assert.match(reading, /读取成片.*[0-9.]+ MB/);
  assert.match(reading, /第 1\/1 段已保存/);
  assert.doesNotMatch(reading, /100%|已交给复盘清单/);
  const readIndex = labels.findIndex(text => text.startsWith("正在读取成片"));
  const checkIndex = labels.findIndex(text => /^校验成片 · [1-9]\d?(?:\.\d+)?%$/.test(text));
  const addIndex = labels.indexOf("正在加入复盘清单");
  assert(readIndex >= 0 && readIndex < checkIndex && checkIndex < addIndex, labels.join("\n"));
  console.log("PASS saved output shows reading, verification progress and registration in order");
  const match = join(output, savedDirs.get("排位"));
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
  await checkClipReads(commits, fileReads, `ApexLocalCut/${savedDirs.get("排位")}/${clip.name}`, clip.bytes);
  console.log("PASS helper preflight discarded, original unchanged, manifest and clip saved, shared", clip.name, clip.bytes);
  await copyFile(sample, join(recordings, "变动.mp4"));
  const stopped = page.locator("#cutTasks li").filter({hasText: "变动__F01"}).filter({hasText: "成片已更改"});
  await stopped.waitFor({timeout: 60000});
  assert.equal(await stopped.locator("button").count(), 0);
  assert.equal((await stat(changed)).size, clip.bytes);
  assert.equal(registrations, 1);
  console.log("PASS changed clip retained on disk without sharing or a stale retry action");
  await copyFile(sample, join(recordings, "冲突.mp4"));
  await page.waitForFunction(() => document.querySelector("#cutTasks").textContent.includes("成片已保存 · 剪辑记录写入失败 · 未投递"),
    null, {timeout: 60000});
  assert.ok(conflict);
  assert.equal(registrations, 1);
  const saved = clip.name.replace(/^排位/, "冲突");
  assert.equal((await stat(join(conflict, "..", saved))).size, clip.bytes);
  assert.deepEqual((await readdir(join(conflict, ".."))).sort(), ["manifest.json", saved].sort());
  assert.deepEqual(await readdir(conflict), []);
  console.log("PASS manifest conflict retained the clip, preserved the existing directory and skipped registration");
  changeFolderOnShare = true;
  await copyFile(sample, join(recordings, "重选.mp4"));
  const reselect = page.locator("#cutStatus").filter({hasText: "目录已更改"});
  await reselect.or(page.locator("#cutTasks button")).first().waitFor({timeout: 60000});
  assert(await reselect.isVisible(), "an old directory handle cannot be retried");
  assert.equal(changeFolderOnShare, false);
  assert.equal(await page.locator("#cutTasks button").count(), 0);
  assert(await page.isHidden("#cutResume"));
  assert(await page.isVisible("#cutPick"));
  assert.equal(registrations, 1);
  console.log("PASS folder-change response during sharing stops the watcher and asks for a new selection");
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
