// Limit just the guest's isolated origin. Exercise real OPFS and relay cleanup.
import assert from "node:assert/strict";
import {fileURLToPath} from "node:url";
import {chromium} from "playwright-core";

const base = new URL(process.argv[2]);
assert.equal(base.hostname, "127.0.0.1");
const browser = await chromium.launch({channel: "chrome"});
try {
  const host = await browser.newPage();
  const guest = await browser.newPage();
  await host.goto(base.href);
  await host.fill("#name", "Host");
  await host.locator("#directEnabled").uncheck();
  await host.click("#submit");
  await host.click("#inviteButton");
  await guest.goto(await host.inputValue("#invite"));
  await guest.fill("#pass", await host.inputValue("#sharePass"));
  await host.click("#inviteDialog [data-close]");
  await guest.fill("#name", "Guest");
  await guest.locator("#directEnabled").uncheck();
  await guest.click("#submit");
  await guest.locator("#room").waitFor();

  const session = await guest.context().newCDPSession(guest);
  const limit = quotaSize => session.send("Storage.overrideQuotaForOrigin", {origin: base.origin, quotaSize});
  await limit(2_000_000);
  const upload = file => host.locator("#clipPicker").setInputFiles(fileURLToPath(new URL(file, import.meta.url)));
  const rows = guest.locator(".clip-row");
  const ready = rows.filter({hasText: "2/2 就绪"});
  await upload("../../tests/fixtures/recordings-v1/B.mp4");
  await ready.first().waitFor();
  await upload("../../site/demo-apex-clip.mp4");
  await rows.nth(1).filter({hasText: "缓存空间不足"}).waitFor({timeout: 12000});
  assert.match(await rows.first().innerText(), /2\/2 就绪/);
  await limit(undefined);
  await rows.nth(1).locator(".clip-select").click();
  await ready.nth(1).waitFor({timeout: 12000});
  assert.equal(await ready.count(), 2);
  console.log("PASS OPFS quota preserves the first clip, labels the blocked download and resumes on selection");
} finally {
  await browser.close();
}
