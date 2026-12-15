import {observeMedia} from "./observe-media.mjs";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFile, stat} from "node:fs/promises";
import {setTimeout as sleep} from "node:timers/promises";
import {fileURLToPath} from "node:url";
import {chromium} from "playwright-core";

const [address, fixture = fileURLToPath(new URL("../../site/demo-apex-clip.mp4", import.meta.url))] = process.argv.slice(2);
if (!address) throw new Error("Usage: node review-room/tests/parallel-upload-smoke.mjs http://127.0.0.1:8080 [site/demo-apex-clip.mp4]");
const base = new URL(address).origin;
const timeoutMs = Number(process.env.REVIEW_SMOKE_TIMEOUT_MS || 45_000);
assert(Number.isSafeInteger(timeoutMs) && timeoutMs > 0, "REVIEW_SMOKE_TIMEOUT_MS must be a positive integer");
const {size} = await stat(fixture);
assert(size > 4 * 1024 * 1024 && size <= 64 * 1024 * 1024,
  "Use a short video between 4 and 64 MiB so at least two chunks upload across multiple workers");
const original = await readFile(fixture);
const expectedHash = createHash("sha256").update(original).digest("hex");
const lastChunk = Math.ceil(original.length / (4 * 1024 * 1024)) - 1;

async function until(label, check, limit = timeoutMs) {
  const deadline = Date.now() + limit;
  do {
    if (await check()) return;
    await sleep(60);
  } while (Date.now() < deadline);
  assert.fail("Timed out: " + label);
}

function observe(page) {
  const view = {
    state: null,
    puts: [],
    gets: [],
    uploadWorkers: [],
    opfsWorkers: [],
    errors: [],
  };
  page.on("pageerror", error => view.errors.push(error.message));
  page.on("worker", worker => {
    const url = worker.url();
    if (url.endsWith("/upload-worker.mjs")) view.uploadWorkers.push(url);
    if (url.endsWith("/opfs-worker.mjs")) view.opfsWorkers.push(url);
  });
  page.on("request", request => {
    const match = new URL(request.url()).pathname.match(/\/clips\/([^/]+)\/chunks\/(\d+)$/);
    if (!match) return;
    const item = {clipId: match[1], index: Number(match[2])};
    if (request.method() === "PUT") view.puts.push(item);
    if (request.method() === "GET") view.gets.push(item);
  });
  page.on("websocket", socket => {
    if (!new URL(socket.url()).pathname.endsWith("/socket")) return;
    socket.on("framereceived", ({payload}) => {
      view.state = observeMedia(view.state, JSON.parse(payload.toString()));
    });
  });
  return view;
}

async function enter(page, url, name, pass = "", direct = false) {
  await page.goto(url);
  await page.locator("#name").fill(name);
  if (direct) await page.locator("#directEnabled").check();
  else await page.locator("#directEnabled").uncheck();
  if (pass) await page.locator("#pass").fill(pass);
  else if (process.env.REVIEW_SMOKE_CREATE_KEY && await page.locator("#key").isVisible()) {
    await page.locator("#key").fill(process.env.REVIEW_SMOKE_CREATE_KEY);
  }
  const rates = await page.evaluateHandle(() => {
    const speed = document.querySelector("#transferSpeed");
    const observed = {upload: false, download: false};
    function sample() {
      const text = speed.textContent || "";
      const up = text.match(/↑\s*([\d.]+)\s*(?:K|M|G)?B\/s/);
      const down = text.match(/↓\s*([\d.]+)\s*(?:K|M|G)?B\/s/);
      if (up && Number.parseFloat(up[1]) > 0) observed.upload = true;
      if (down && Number.parseFloat(down[1]) > 0) observed.download = true;
    }
    new MutationObserver(sample).observe(speed, {subtree: true, childList: true, characterData: true});
    sample();
    return observed;
  });
  await page.locator("#submit").click();
  await page.locator("#room").waitFor({state: "visible"});
  return rates;
}

async function leave(page) {
  if (!page || page.isClosed()) return;
  try {
    if (!await page.locator("#room").isVisible()) return;
    if (await page.locator("dialog[open]").count()) await page.keyboard.press("Escape");
    await page.locator("#leave").click();
    await page.locator("#entry").waitFor();
  } finally {
    await page.close();
  }
}

async function playerSha256(page) {
  return page.locator("#player").evaluate(async video => {
    const buffer = await (await fetch(video.currentSrc)).arrayBuffer();
    return [...new Uint8Array(await crypto.subtle.digest("SHA-256", buffer))]
      .map(byte => byte.toString(16).padStart(2, "0")).join("");
  });
}

async function checkThreeMemberParallelRelay(browser) {
  const contexts = await Promise.all([0, 1, 2].map(() => browser.newContext({viewport: {width: 1280, height: 800}})));
  const pages = await Promise.all(contexts.map(ctx => ctx.newPage()));
  const [alice, bob, carol] = pages;
  for (const page of pages) page.setDefaultTimeout(timeoutMs);
  const views = pages.map(observe);
  const [a, b, c] = views;
  let releaseAlice = () => {};
  const holdAliceLast = new Promise(resolve => { releaseAlice = resolve; });

  try {
    const rateHandles = [];
    rateHandles.push(await enter(alice, base, "Alice", "", false));
    await alice.locator("#inviteButton").click();
    const invite = await alice.locator("#invite").inputValue();
    const pass = await alice.locator("#sharePass").inputValue();
    await alice.locator("#inviteDialog [data-close]").click();

    rateHandles.push(await enter(bob, invite, "Bob", pass, false));
    rateHandles.push(await enter(carol, invite, "Carol", pass, false));
    await until("all three relay members online", () =>
      a.state?.members.filter(m => m.online).length === 3);

    const idByName = name => a.state.members.find(m => m.name === name).id;
    const aliceId = idByName("Alice");

    // Hold Alice's tail chunk so Alice remains mid-upload while Bob and Carol upload and Alice cross-downloads.
    await alice.route("**/chunks/*", async route => {
      if (route.request().method() === "PUT" && route.request().url().endsWith("/" + lastChunk)) {
        await holdAliceLast;
      }
      await route.continue().catch(() => {});
    });

    await alice.locator("#clipPicker").setInputFiles({name: "alice-clip.mp4", mimeType: "video/mp4", buffer: original});
    await until("Alice clip registered", () => a.state?.clips.some(clip => clip.name === "alice-clip.mp4"));

    await Promise.all([
      bob.locator("#clipPicker").setInputFiles({name: "bob-clip.mp4", mimeType: "video/mp4", buffer: original}),
      carol.locator("#clipPicker").setInputFiles({name: "carol-clip.mp4", mimeType: "video/mp4", buffer: original}),
    ]);

    const clipByName = (view, name) => view.state?.clips.find(clip => clip.name === name);

    // Proves parallel uploaders do not serially wait for Alice AND Alice asynchronously downloads Bob & Carol while uploading.
    await until("Bob and Carol finish uploading and Alice finishes downloading both while Alice upload is still open", () => {
      const aliceClip = clipByName(a, "alice-clip.mp4");
      const bobClip = clipByName(a, "bob-clip.mp4");
      const carolClip = clipByName(a, "carol-clip.mp4");
      return aliceClip && bobClip && carolClip &&
        !aliceClip.ready[lastChunk] &&
        bobClip.ready.every(Boolean) &&
        carolClip.ready.every(Boolean) &&
        bobClip.progress[aliceId] === 1 &&
        carolClip.progress[aliceId] === 1;
    });

    // Verify each uploader spawned multiple dedicated upload Web Workers separate from OPFS download Worker.
    for (const [name, view] of [["Alice", a], ["Bob", b], ["Carol", c]]) {
      assert(view.uploadWorkers.length >= 2, `${name} expected >= 2 upload-worker.mjs workers, got ${view.uploadWorkers.length}`);
      assert.equal(view.opfsWorkers.length, 1, `${name} expected 1 dedicated opfs-worker.mjs worker`);
    }

    releaseAlice();
    await until("all three clips fully uploaded and 3/3 media ready", () =>
      a.state?.clips.length === 3 &&
      a.state.clips.every(clip =>
        clip.ready.every(Boolean) &&
        Object.values(clip.progress).filter(p => p === 1).length === 3
      )
    );

    // Verify uploaders never downloaded their own clip and OPFS bytes match SHA-256 on teammates.
    for (const [name, page, view] of [["Alice", alice, a], ["Bob", bob, b], ["Carol", carol, c]]) {
      const ownId = clipByName(a, `${name.toLowerCase()}-clip.mp4`).id;
      assert.equal(view.gets.filter(g => g.clipId === ownId).length, 0, `${name} should not GET its own clip`);
      assert.equal(view.errors.length, 0, `${name} page errors: ${view.errors.join("; ")}`);
    }

    // Select Bob's clip and verify Alice's OPFS cached copy matches exact SHA-256.
    const bobClipId = clipByName(a, "bob-clip.mp4").id;
    await alice.locator(`.clip-row[data-clip-id="${bobClipId}"] .clip-select`).click();
    await until("Alice player loads Bob's cached clip", async () =>
      a.state.activeClip === bobClipId &&
      await alice.locator("#player").evaluate(v => v.readyState >= 2 && v.videoWidth > 0));
    assert.equal(await playerSha256(alice), expectedHash);

    const rateResults = await Promise.all(rateHandles.map(handle => handle.jsonValue()));
    for (const [i, name] of ["Alice", "Bob", "Carol"].entries()) {
      assert(rateResults[i].upload, `${name} missing nonzero upload speed telemetry`);
      assert(rateResults[i].download, `${name} missing nonzero download speed telemetry`);
    }
    console.log("PASS 3-member parallel multi-worker relay upload + async cross-download", {
      uploadWorkers: views.map(v => v.uploadWorkers.length),
      rates: rateResults,
    });
  } finally {
    releaseAlice();
    await Promise.allSettled(pages.map(leave));
    await Promise.allSettled(contexts.map(ctx => ctx.close()));
  }
}

async function checkMixedDirectAndRelayParallel(browser) {
  const contexts = await Promise.all([0, 1, 2].map(() => browser.newContext({viewport: {width: 1280, height: 800}})));
  const pages = await Promise.all(contexts.map(ctx => ctx.newPage()));
  const [directA, directB, relayC] = pages;
  for (const page of pages) page.setDefaultTimeout(timeoutMs);
  const views = pages.map(observe);
  const [a, b, c] = views;

  try {
    await enter(directA, base, "DirectA", "", true);
    await directA.locator("#inviteButton").click();
    const invite = await directA.locator("#invite").inputValue();
    const pass = await directA.locator("#sharePass").inputValue();
    await directA.locator("#inviteDialog [data-close]").click();

    await enter(directB, invite, "DirectB", pass, true);
    await until("DirectA and DirectB establish P2P direct", async () =>
      (await directA.locator("#networkMode").textContent()).includes("P2P 直连") &&
      (await directB.locator("#networkMode").textContent()).includes("P2P 直连"));

    await enter(relayC, invite, "RelayC", pass, false);
    await until("DirectA shows mixed direct + relay", async () =>
      (await directA.locator("#networkMode").textContent()).includes("直连 + 中转"));

    await Promise.all([
      directA.locator("#clipPicker").setInputFiles({name: "direct-a.mp4", mimeType: "video/mp4", buffer: original}),
      directB.locator("#clipPicker").setInputFiles({name: "direct-b.mp4", mimeType: "video/mp4", buffer: original}),
      relayC.locator("#clipPicker").setInputFiles({name: "relay-c.mp4", mimeType: "video/mp4", buffer: original}),
    ]);

    await until("all three mixed-mode clips reach 3/3 media ready", () =>
      a.state?.clips.length === 3 &&
      a.state.clips.every(clip => Object.values(clip.progress).filter(p => p === 1).length === 3)
    );

    const clipA = a.state.clips.find(clip => clip.name === "direct-a.mp4");
    const clipB = a.state.clips.find(clip => clip.name === "direct-b.mp4");
    const clipC = a.state.clips.find(clip => clip.name === "relay-c.mp4");

    // P2P direct peers exchange each other's clips with zero relay GETs while also relaying for RelayC.
    assert.equal(b.gets.filter(g => g.clipId === clipA.id).length, 0, "DirectB should receive DirectA via P2P without relay GET");
    assert.equal(a.gets.filter(g => g.clipId === clipB.id).length, 0, "DirectA should receive DirectB via P2P without relay GET");
    assert(c.gets.filter(g => g.clipId === clipA.id).length > 0, "RelayC should receive DirectA via relay fallback");
    assert(c.gets.filter(g => g.clipId === clipB.id).length > 0, "RelayC should receive DirectB via relay fallback");
    assert(a.gets.filter(g => g.clipId === clipC.id).length > 0, "DirectA should receive RelayC via relay");
    assert(a.uploadWorkers.length >= 2 && b.uploadWorkers.length >= 2 && c.uploadWorkers.length >= 2,
      "All three uploaders should use multi-worker relay upload pools");

    for (const [name, view] of [["DirectA", a], ["DirectB", b], ["RelayC", c]]) {
      assert.deepEqual(view.errors, [], `${name} page errors`);
    }
    console.log("PASS 3-member mixed P2P direct + relay fallback parallel upload and cross-download", {
      uploadWorkers: views.map(v => v.uploadWorkers.length),
    });
  } finally {
    await Promise.allSettled(pages.map(leave));
    await Promise.allSettled(contexts.map(ctx => ctx.close()));
  }
}

const browser = await chromium.launch({channel: "chrome"});
try {
  await checkThreeMemberParallelRelay(browser);
  await checkMixedDirectAndRelayParallel(browser);
} finally {
  await browser.close();
}
