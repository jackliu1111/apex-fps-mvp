// Separate Chrome processes, a real helper and an isolated room. No
// synthetic media, private credentials in logs or page-side test overrides.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdtemp, readFile, readdir, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {chromium} from "playwright-core";
import {openRoomMenu, assertSingleSidedWave, helperLab, sample, until} from "../../site/tests/desktop-helper-harness.mjs";
import {observeMedia} from "./observe-media.mjs";

const [roomURL, executable, localURL = process.env.REVIEW_LOCAL_SITE || "http://127.0.0.1:8793"] = process.argv.slice(2);
assert.equal(new URL(localURL).hostname, "127.0.0.1");
assert.notEqual(new URL(localURL).origin, new URL(roomURL).origin);
const url = new URL(roomURL);
assert.equal(url.hostname, "127.0.0.1");
assert(["/", "/review/"].includes(url.pathname));
const lab = await helperLab(executable, roomURL, ["B.mp4", "C.mp4"], {port: Number(process.env.APEX_AUTO_TEST_PORT || 0)});
const errors = [], browsers = [];
const shots = process.env.REVIEW_SMOKE_SCREENSHOTS;
async function capture(page, name) {
  if (!shots) return;
  await page.screenshot({path: join(shots, name + ".png"), animations: "disabled"});
}
const jobs = async () => (await lab.request("staging/deliveries")).jobs;
const stage = async () => (await readdir(lab.config + ".staging")).filter(name => name.endsWith(".mp4"));
const recordings = async () => (await lab.request("recordings")).jobs;
const bJob = async () => (await recordings()).find(job => job.name === "B.mp4");
const pick = "[data-action=select]";
const upload = "[data-action=upload]";
let senderProfile;

async function enter(name, invite, addr, {profile, returning = false} = {}) {
  const options = {timeout: 120_000, channel: process.env.REVIEW_BROWSER_CHANNEL || "chrome"};
  const viewport = {width: 1536, height: 938};
  const context = profile ? await chromium.launchPersistentContext(profile, {...options, viewport}) :
    await (await chromium.launch(options)).newContext({viewport});
  const browser = context.browser();
  browsers.push(browser);
  const page = context.pages()[0] || await context.newPage();
  const participant = {page, browser, claims: [], invitations: 0, reads: 0, joins:0, recoveries:0};
  const target = new URL(invite?.link || roomURL);
  if (addr) target.searchParams.set("helper", addr);
  page.on("pageerror", error => {
    errors.push(error.message);
    console.error("page error", error.message);
  });
  page.on("websocket", ws => {
    ws.on("framesent", ({payload}) => {
      const trace = participant.deletion;
      if (!trace) return;
      const frame = JSON.parse(payload.toString());
      if (frame.type !== "delete_clip" && frame.type !== "delete_clips") return;
      trace.sent.push({type: frame.type, editId: frame.editId, targetMatched: trace.target === frame.clipId});
      console.log("delete command", trace.sent.at(-1));
    });
    ws.on("framereceived", ({payload}) => {
      const frame = JSON.parse(payload.toString());
      participant.state = observeMedia(participant.state, frame);
      const trace = participant.deletion;
      if (!trace) return;
      if (["arrangement_result", "error"].includes(frame.type)) {
        trace.results.push({type: frame.type, editId: frame.editId, error: frame.error || ""});
        console.log("delete reply", trace.results.at(-1));
      }
      if (frame.members && !frame.clips.some(c => c.id === trace.target) && !trace.removed) {
        trace.removed = true;
        console.log("delete snapshot", {seat: trace.seat, count: frame.clips.length, version: frame.arrangementVersion});
      }
    });
  });
  page.on("response", response => {
    const path = new URL(response.url()).pathname;
    if (path.endsWith("/ingest/claim")) participant.claims.push(response.status());
    if (path.endsWith("/invitation")) participant.invitations++;
    if (path.endsWith("/source")) participant.reads++;
    if (path.endsWith("/join")) participant.joins++;
    if (path.endsWith("/recover") && response.request().method() === "POST" && response.status() === 201) participant.recoveries++;
    if (response.status() >= 400) console.error(path, response.status());
  });
  page.on("requestfailed", request => {
    if (request.failure()?.errorText !== "net::ERR_ABORTED") {
      console.error(new URL(request.url()).pathname, request.failure()?.errorText);
    }
  });
  page.setDefaultTimeout(60_000);
  page.setDefaultNavigationTimeout(120_000);
  await page.goto(target.href);
  if (!returning) {
    await page.locator("#directEnabled").uncheck();
    await page.fill("#name", name);
    if (invite) await page.fill("#pass", invite.pass);
    await page.click("#submit");
  }
  await page.waitForSelector("#crew");
  await page.waitForSelector("#entry", {state: "hidden"});
  if (addr) {
    const ready = "#localHelperToggle:not([data-helper-state=connecting])";
    await page.waitForSelector(ready);
    const linked = '#openMainWorkspace[href*="helper="]';
    if (!await page.locator(linked).waitFor({timeout:5000}).then(() => true, () => false)) {
      console.log("ISSUE launch pairing timed out, reconnecting through UI");
      await page.click("#localHelperToggle");
      await page.waitForSelector(ready);
      if (await page.locator("#localHelperConnect").isVisible()) await page.click("#localHelperConnect");
      await page.waitForSelector(ready);
      await page.click("#localHelperDialog [data-close]");
    }
    await page.waitForSelector(linked);
  }
  console.log(addr ? "connected room seat" : "browser-only room seat");
  const {member, room} = await page.evaluate(() => {
    const room = new URL(location).searchParams.get("room");
    return JSON.parse(sessionStorage.getItem("review-room.session." + room));
  });
  Object.assign(participant, {member, room});
  return participant;
}

async function assertSecrets(page, values) {
  const leaked = await page.evaluate(values => {
    const text = JSON.stringify([localStorage, sessionStorage, location.href]);
    const pairingKey = "apex-local-cut.local-helper.v1";
    return [localStorage, sessionStorage].some(store => Boolean(JSON.parse(store.getItem(pairingKey))?.token))
      || values.some(value => value && text.includes(value));
  }, values);
  assert.equal(leaked, false, "room or helper credentials persisted");
}

async function invite(owner) {
  const {page} = owner;
  await page.click("#inviteButton");
  await page.waitForSelector("#inviteDialog");
  const link = await page.inputValue("#invite"), pass = await page.inputValue("#sharePass");
  await page.click("#inviteDialog [data-close]");
  assert.equal(new URL(link).searchParams.get("room"), owner.room);
  assert.equal(new URL(link).pathname, url.pathname);
  assert(pass.length > 0);
  return {link, pass};
}

async function play(recipient, delivery) {
  const {clipId, artifactId, size} = delivery;
  const {page} = recipient;
  await page.click('[data-clip-id="' + clipId + '"] .clip-select');
  await until(() => recipient.state.activeClip === clipId);
  await page.waitForFunction(() => document.querySelector("#player").readyState >= 2);
  const player = page.locator("#player");
  if (await player.evaluate(video => video.paused)) await page.click("#playToggle");
  await page.waitForFunction(() => {
    const video = document.querySelector("#player");
    return !video.paused && video.currentTime > 0.35 && video.videoWidth > 0 && !video.error;
  });
  const start = await player.evaluate(video => video.currentTime);
  await page.waitForFunction(start => document.querySelector("#player").currentTime > start + .5, start);
  const metadata = await player.evaluate(video => ({
    width: video.videoWidth, duration: video.duration, played: video.currentTime,
    decoded: video.getVideoPlaybackQuality().totalVideoFrames, audio: video.webkitAudioDecodedByteCount,
  }));
  assert(metadata.decoded > 0 && metadata.audio > 0);
  const file = (await stage()).find(name => name.endsWith(artifactId + ".mp4"));
  assert(file, "missing staged source");
  const sent = await readFile(join(lab.config + ".staging", file));
  assert.equal(sent.length, size);
  const received = await player.evaluate(async video => {
    const bytes = await (await fetch(video.currentSrc)).arrayBuffer();
    return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
      .map(b => b.toString(16).padStart(2, "0")).join("");
  });
  assert.equal(received, createHash("sha256").update(sent).digest("hex"));
  console.log("PASS recipient playback", {...metadata, size, sha256: received});
}

async function selectOne(sender, addr) {
  const {page} = sender;
  assert.equal(sender.reads, 0, "the room must not open the source while in playback");
  const href = await page.getAttribute("#openMainWorkspace", "href");
  const workspaceUrl = new URL(href);
  assert.equal(workspaceUrl.searchParams.get("room"), sender.room);
  assert.equal(workspaceUrl.searchParams.get("helper"), addr);
  assert.equal(await page.locator("#chooseCut").innerText(), "去本地选片");
  const mainPage = await page.context().newPage();
  mainPage.on("pageerror", error => errors.push(error.message));
  mainPage.setDefaultTimeout(90_000);
  await mainPage.goto(workspaceUrl.href, {waitUntil: "domcontentloaded"});
  const history = mainPage.locator(".rw-open").filter({hasText: "B.mp4"});
  await history.waitFor();
  assert.match(await history.innerText(), /未分析/);
  await history.click();
  await mainPage.locator('.rw-phase[data-stage="scan"]').waitFor({timeout: 180_000});
  await capture(mainPage, "main-analysis");
  for (let attempt = 0; attempt < 2; attempt++) {
    await mainPage.locator(".rw-segment, .rw-task[data-stage=failed] .rw-retry").first().waitFor({timeout: 180_000});
    if (await mainPage.locator(".rw-segment").count()) break;
    if (attempt) throw Error("recording analysis failed after retry");
    console.log("ISSUE analysis failed, retrying through UI");
    await capture(mainPage, "main-retry");
    await mainPage.click(".rw-task[data-stage=failed] .rw-retry");
    await mainPage.locator('.rw-task[data-stage="scan"]').waitFor();
  }
  await mainPage.waitForSelector(".rw-play:enabled");
  await assertSingleSidedWave(mainPage);
  assert.equal((await bJob()).status, "ready");
  assert.equal((await stage()).length, 0);
  const check = mainPage.locator(pick);
  if (await check.getAttribute("aria-pressed") === "true") await check.click();
  assert.equal(await check.getAttribute("aria-pressed"), "false");
  assert.equal(await mainPage.locator(".rw-segment.ignored").count(), 0);
  const total = await mainPage.locator(".rw-segment").count();
  for (let i = 0; i < total; i++) {
    if (i) await mainPage.click("[data-action=next]");
    const on = await check.getAttribute("aria-pressed") === "true";
    if (on !== (i === 0)) await check.click();
  }
  if (total > 1) await mainPage.click("[data-action=next]");
  assert.match(await mainPage.innerText(upload), /\(1\)/);
  const end = mainPage.locator('input[data-edge="end"]');
  const originalEnd = await end.inputValue();
  const viewport = mainPage.viewportSize();
  await mainPage.setViewportSize({width: 835, height: 610});
  await end.fill("00:61");
  await end.press("Enter");
  await mainPage.getByText("请输入有效的选片时间", {exact: true}).waitFor();
  assert.equal(await end.inputValue(), originalEnd);
  await openRoomMenu(mainPage);
  const canUpload = await mainPage.locator(upload).evaluate(button => {
    const rect = button.getBoundingClientRect();
    return !button.disabled && [0.1, 0.25, 0.5, 0.75, 0.9].every(fraction =>
      button.contains(document.elementFromPoint(rect.left + rect.width * fraction, rect.top + rect.height / 2)));
  });
  await capture(mainPage, "main-notice");
  assert(canUpload, "invalid time notice blocked the upload button");
  await mainPage.setViewportSize(viewport);
  await end.press("Shift+ArrowDown");
  await end.blur();
  assert.notEqual(await end.inputValue(), originalEnd);
  await capture(mainPage, "main-select");
  console.log("PASS main workspace selection opened from room link, zero MP4", {candidates: total});
  return mainPage;
}

async function roomControl(page) {
  const link = new URL(await page.getAttribute("#openMainWorkspace", "href"));
  const control = new URLSearchParams(link.hash.slice(1)).get("control");
  assert.ok(control);
  return control;
}

async function verifyRoomSwitch(guest, owner, addr) {
  const other = await enter("队长乙", null, addr);
  const toggle = "#roomAutoUpload";
  const bound = async (participant, room, foreign = false) => {
    const button = participant.page.locator(toggle + '[aria-pressed="true"]' + (foreign ? '[data-foreign=true]:disabled' : ':enabled'));
    await button.filter({hasText: "自动上传中"}).waitFor();
    assert((await button.getAttribute("title")).includes(room));
    if (!foreign) return;
    const active = await lab.request("auto-upload");
    await lab.request("auto-upload", {status:403,data:{action:"stop",generation:active.generation,control:await roomControl(participant.page)}});
    const after = await lab.request("auto-upload");
    assert(after.active && after.roomId === room && after.generation === active.generation);
  };
  const off = async participant => participant.page.waitForSelector(toggle + '[aria-pressed="false"]:enabled');
  const count = (await jobs()).length;
  await bound(other, owner.room, true);
  await bound(guest, owner.room);
  await guest.page.click(toggle);
  await off(guest);
  await off(other);
  assert.equal((await lab.request("auto-upload")).active, false);
  await other.page.click(toggle);
  await bound(other, other.room);
  await bound(guest, other.room, true);
  assert.equal((await lab.request("auto-upload")).roomId, other.room);
  await capture(guest.page, "room-switched");
  await other.page.click(toggle);
  await off(other);
  await off(guest);
  assert.equal((await lab.request("auto-upload")).active, false);
  assert.equal((await jobs()).length, count);
  assert.equal(other.state.clips.length, 0);
  assert.match(await other.page.innerText("#transferSpeed"), /^↑ 0 B\/s/);
  assert.equal(owner.state.clips.length, 1);
  assert.equal(owner.state.host, owner.member);
  assert.equal(owner.state.members.length, 2);
  console.log("PASS foreign stop denied in both rooms, authorized stop and rebind without stale delivery");
  await other.browser.close();
}

async function regroupRecordings(owner, guest, manual, automatic) {
  const {page, state} = owner;
  const row = (page, id) => page.locator('.clip-row[data-clip-id="' + id + '"]');
  for (const [job, name] of [[manual, "B"], [automatic, "B-live"]]) {
    const clip = state.clips.find(c => c.id === job.clipId);
    assert.equal(clip.sourceNumber, 1);
    assert.equal(clip.sourceGroupId, clip.groupId);
    assert.equal(state.groups.find(g => g.id === clip.groupId).name, name);
    const item = row(page, job.clipId);
    assert.equal(await item.locator(".clip-name").textContent(), "片段 01");
    assert((await item.locator(".clip-select").getAttribute("title")).includes(name + ".mp4"));
  }
  const target = state.clips.find(c => c.id === automatic.clipId).groupId;
  await row(page, manual.clipId).dragTo(row(page, automatic.clipId));
  for (const participant of [owner, guest]) {
    await until(() => participant.state.clips.every(c => c.groupId === target), 10_000);
    assert.equal(participant.state.activeClip, state.activeClip);
    assert.equal(participant.state.groups.length, 1);
    assert.equal(participant.state.groups[0].name, "B-live");
    const moved = row(participant.page, manual.clipId);
    await moved.locator(".clip-source").waitFor({state:"visible"});
    assert.match(await moved.locator(".clip-source").textContent(), /B/);
    assert.equal(await moved.locator(".clip-name").textContent(), "片段 01");
  }
  await capture(page, "room-grouped-sources");
  console.log("PASS manual and automatic source names, overlap moves only the dragged clip, both viewers retain the source");
}

async function automaticAndRejoin(sender, owner, invitation, addr, manualJob) {
  const {page} = sender;
  await page.click("#roomAutoUpload");
  await page.waitForSelector('#roomAutoUpload[aria-pressed="true"]:enabled');
  assert.equal(await page.innerText("#roomAutoUpload"), "自动上传中");
  assert((await page.getAttribute("#roomAutoUpload", "title")).includes("#" + sender.room));
  assert.match(await page.getAttribute("#roomAutoUpload", "title"), /点击停止/);
  assert((await page.getAttribute("#roomAutoUpload", "aria-label")).includes("#" + sender.room));
  assert.match(await page.getAttribute("#roomAutoUpload", "aria-label"), /点击停止/);
  const binding = await lab.request("auto-upload");
  assert.equal(binding.active, true);
  assert.equal(binding.roomId, owner.room);
  assert.equal(binding.member, sender.member);
  assert.equal(binding.basePath || "", url.pathname.slice(0, -1));
  const control = await roomControl(page);
  const claims = {roomId: owner.room, basePath: binding.basePath || "", member:sender.member};
  await lab.request("staging/claims", {data:claims,status:403});
  const {claimTokens} = await lab.request("staging/claims", {data:{...claims,control}});
  assert.deepEqual(claimTokens, [], "deliveries already belong to a member and require no transfer");
  await assertSecrets(page, [invitation.pass, control]);
  await capture(page, "room-bound");
  console.log("PASS helper bound to current ordinary seat without persisting password or claim tokens");
  for (const width of [1280, 1024, 780, 390]) {
    await page.setViewportSize({width, height: 900});
    const blocked = await page.evaluate(() => {
      const buttons = ["openMainWorkspace", "roomAutoUpload", "addClips", "roster", "inviteButton", "leave", "localHelperToggle"];
      return buttons.filter(id => {
        const button = document.getElementById(id), box = button.getBoundingClientRect();
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        return box.left < 0 || box.right > innerWidth || !button.contains(hit);
      });
    });
    if (blocked.length) await capture(page, "room-narrow-" + width);
    assert.deepEqual(blocked, [], "inaccessible controls at " + width + "px: " + blocked.join(","));
  }
  console.log("PASS toolbar accessible at 1280px, 1024px, 780px, 390px");
  await sender.page.context().close();
  assert.equal(sender.browser.isConnected(), false);
  const closed = Date.now();
  await delay(1100);
  await writeFile(join(lab.watch, "B-live.mp4"), await readFile(sample("B.mp4")));
  const automatic = await until(async () => {
    const result = (await jobs()).find(job => job.automatic && job.state === "complete");
    if ((await recordings()).find(job => job.name === "B-live.mp4")?.status === "failed") throw Error("analysis failed");
    return result;
  }, 180_000);
  assert.equal(automatic.roomId, owner.room);
  assert.equal(automatic.member, sender.member);
  assert.notEqual(automatic.clipId, manualJob.clipId);
  assert.notEqual(automatic.recordingId, manualJob.recordingId);
  assert(Math.abs(automatic.requestedRange.end - manualJob.requestedRange.end - 0.1) < 0.001);
  await until(() => owner.state.clips.some(c => c.id === automatic.clipId && c.progress[owner.member] === 1));
  await play(owner, automatic);
  await capture(owner.page, "room-background");
  await owner.page.click("#playToggle");
  await until(() => Date.now() - closed > 31_000 && owner.state.members.length === 1, 60_000);
  assert.equal(owner.state.host, owner.member);
  assert.equal(owner.state.members[0].id, owner.member);
  assert(owner.state.clips.every(c => c.uploader === sender.member));
  const guest = await enter(null, invitation, addr, {profile:senderProfile, returning:true});
  assert.equal(guest.member, sender.member);
  assert.equal(guest.joins, 0);
  assert.equal(guest.recoveries, 1);
  assert.equal(guest.state.clips.length, 2);
  assert(guest.state.clips.every(clip => clip.uploader === guest.member));
  const member = guest.state.members.find(m => m.id === guest.member);
  assert.equal(member.name, "阿夏");
  assert.equal(guest.state.members.length, 2);
  assert.equal(guest.state.host, owner.member);
  const back = guest.page;
  await back.waitForSelector('#roomAutoUpload[aria-pressed="true"]');
  await assertSecrets(back, [invitation.pass, control, await roomControl(back)]);
  await regroupRecordings(owner, guest, manualJob, automatic);
  const label = back.locator("#readinessMembers .ready-name").filter({hasText: "阿夏（我）"});
  await back.click("#clipReadiness summary");
  await label.waitFor({timeout: 5000});
  assert.equal(await label.getAttribute("title"), "阿夏（我）");
  assert.equal(await back.locator("#readinessMembers .ready-name").filter({hasText: "临时昵称"}).count(), 0);
  assert.equal(await back.locator("#readinessMembers .ready-name").count(), 2);
  await until(() => guest.state.clips.length === 2 && guest.state.clips.every(c => c.progress[guest.member] === 1));
  await capture(back, "room-name-recovered");
  await back.click("#roster");
  assert.match(await back.innerText("#members"), /阿夏（我）/);
  await back.click("#memberDialog [data-close]");
  await back.click('[data-filter="mine"]');
  assert.equal(await back.locator(".clip-row:visible").count(), guest.state.clips.length);
  await capture(back, "room-claimed");
  const row = back.locator('[data-clip-id="' + manualJob.clipId + '"]');
  await row.locator('[data-action="more"]').click();
  await row.locator('[data-action="delete"]').click();
  await back.locator("#arrangeConfirm").filter({hasText: "删除片段"}).waitFor();
  const before = guest.state.clips.find(clip => clip.id === manualJob.clipId);
  assert(before && before.uploader === guest.member);
  console.log("delete confirmation", {
    senderVersion: guest.state.arrangementVersion, receiverVersion: owner.state.arrangementVersion,
    authorMatched: before.uploader === guest.member, isHost: guest.member === guest.state.host,
    clips: guest.state.clips.length, claims: guest.claims,
  });
  await capture(back, "room-delete-confirm");
  const trace = seat => ({seat, target: manualJob.clipId, sent: [], results: [], removed: false});
  guest.deletion = trace("author");
  owner.deletion = trace("host");
  await back.click("#arrangeConfirm");
  await until(async () => {
    const reply = guest.deletion.results[0];
    if (reply?.error) throw Error("delete refused: " + reply.error);
    const notice = await back.textContent("#arrangeEditNotice");
    if (notice) throw Error("delete requires review: " + notice);
    return reply && owner.deletion.removed && guest.deletion.removed;
  });
  const {sent, results} = guest.deletion;
  assert.equal(sent.length, 1);
  assert(sent[0].editId > 0 && sent[0].targetMatched && sent[0].type === "delete_clip");
  assert.deepEqual(results, [{type: "arrangement_result", editId: sent[0].editId, error: ""}]);
  assert.deepEqual(owner.deletion.results, []);
  for (const participant of [guest, owner]) {
    assert.deepEqual(participant.state.clips.map(c => c.id), [automatic.clipId]);
    await participant.page.locator('[data-clip-id="' + manualJob.clipId + '"]').waitFor({state: "detached"});
    participant.deletion = null;
  }
  await back.locator("#arrangeEdit").waitFor({state: "hidden"});
  await capture(back, "room-deleted");
  assert.equal(owner.state.host, owner.member);
  assert.deepEqual(guest.claims, []);
  console.log("PASS post-grace original author, readiness names and titles, mine and delete", {
    claims: guest.claims, seats: guest.state.members.length, ownerUnchanged: owner.member === guest.state.host,
  });
  await verifyRoomSwitch(guest, owner, addr);
  console.log("PASS sender browser exit, background delivery, grace expiry, original member recovery and delete", {
    elapsed: Date.now() - closed, seats: guest.state.members.length, claims: guest.claims, ownerUnchanged: true,
  });
}

try {
  const {addr} = await lab.start({workspaceURL:localURL, roomURL});
  // An isolated browser profile can be kept separate from helper media and logs.
  if (process.env.REVIEW_BROWSER_TMPDIR) process.env.TMPDIR = process.env.REVIEW_BROWSER_TMPDIR;
  senderProfile = await mkdtemp(join(tmpdir(), "review-room-sender-"));
  const owner = await enter("队长");
  const initial = await invite(owner);
  await assertSecrets(owner.page, [initial.pass]);
  await owner.page.reload();
  await owner.page.waitForSelector("#crew");
  const invitation = await invite(owner);
  assert.equal(owner.invitations, 1);
  assert.equal(initial.pass === invitation.pass, true);
  await assertSecrets(owner.page, [initial.pass]);
  assert.equal(await owner.page.locator("#autoCut").count(), 0);
  assert(await owner.page.locator("#openMainWorkspace").isVisible());
  console.log("PASS zero-install invite and authenticated refresh without storing password", owner.browser.version());
  const sender = await enter("阿夏", invitation, addr, {profile:senderProfile});
  await sender.page.click("#localHelperToggle");
  await sender.page.waitForSelector("#localHelperWatch");
  await capture(sender.page, "room-helper");
  await sender.page.click("#localHelperDialog [data-close]");
  const mainPage = await selectOne(sender, addr);
  assert.equal(await sender.page.locator("#cinema").isVisible(), true);
  await openRoomMenu(mainPage);
  await mainPage.click(upload);
  const manualConfirm = mainPage.locator("#desktop-target-dialog[open] button[type=submit]");
  if (await manualConfirm.waitFor({timeout: 1500}).then(() => true, () => false)) {
    await manualConfirm.click();
  }
  const manual = await until(async () => {
    const job = (await jobs()).find(job => !job.automatic);
    if (job?.state === "failed") throw Error(job.error);
    return job?.state === "complete" && job;
  }, 120_000);
  assert.equal(manual.member, sender.member);
  assert.equal(manual.roomId, owner.room);
  await until(() => owner.state.clips.some(c => c.id === manual.clipId && c.progress[owner.member] === 1));
  await play(owner, manual);
  await owner.page.click("#playToggle");
  await mainPage.close();
  await automaticAndRejoin(sender, owner, invitation, addr, manual);
  assert.deepEqual(errors, []);
  console.log("PASS recording-room manual and automatic delivery, recovery and permission checks", {chromeProcesses: browsers.length});
} catch (error) {
  for (const [index, browser] of browsers.entries()) {
    for (const [tab, page] of browser.contexts().flatMap(c => c.pages()).entries()) {
      if (page.isClosed()) continue;
      const detail = await page.evaluate(() => ["notice", "status", "recordingPhase", "openMainWorkspace", "roomAutoUpload", "arrangeEditNotice"]
        .map(id => document.getElementById(id)?.textContent)).catch(() => null);
      console.error("browser", index, detail);
      if (await page.locator("#inviteDialog").isHidden()) await capture(page, "room-error-" + index + "-" + tab);
    }
  }
  throw error;
} finally {
  await Promise.allSettled(browsers.map(browser => browser.close()));
  await lab.stop();
  if (senderProfile) await rm(senderProfile, {recursive:true, force:true, maxRetries:5});
}
