// Exercise a native Chromium directory drop without granting access to any existing recordings.
import assert from "node:assert/strict";
import {mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {basename, join} from "node:path";
import {chromium} from "playwright-core";

const url = new URL(process.argv[2]);
assert.equal(url.hostname, "127.0.0.1");
const dir = await mkdtemp(join(tmpdir(), "room-watch-"));
const browser = await chromium.launch({channel:"chrome"});
try {
  const page = await browser.newPage();
  await page.goto(url.href);
  await page.fill("#name", "Test");
  await page.click("#submit");
  await page.click("#autoCut");
  await page.evaluate(() => {
    window.showDirectoryPicker = async () => { throw new DOMException("cancel", "AbortError"); };
  });
  await page.click("#cutPick");
  const status = page.locator("#cutStatus");
  assert.match(await status.textContent(), /拖入/);
  const session = await page.context().newCDPSession(page);
  const box = await page.locator("#cutDrop").boundingBox();
  async function drop(files) {
    for (const type of ["dragEnter", "dragOver", "drop"]) {
      await session.send("Input.dispatchDragEvent", {
        type, x:box.x + box.width/2, y:box.y + box.height/2,
        data:{items:[],files,dragOperationsMask:1},
      });
    }
  }
  const file = join(dir,"test.mp4");
  await writeFile(file, "");
  await drop([file]);
  await status.filter({hasText:"请只拖入一个录像目录"}).waitFor({timeout:3000});
  assert(await page.locator("#cutResume").isHidden());
  await drop([dir]);
  const resume = page.locator("#cutResume");
  await resume.waitFor({timeout:3000});
  assert.equal(await resume.textContent(), "开启 · " + basename(dir));
  assert(await page.locator("#cutStop").isHidden(), "dropping must wait for user confirmation");
  await page.evaluate(() => {
    FileSystemDirectoryHandle.prototype.requestPermission = async function({mode}) {
      window.permission = [this.name,mode,navigator.userActivation.isActive];
      return "denied";
    };
  });
  await resume.click();
  assert.deepEqual(await page.evaluate(() => window.permission), [basename(dir),"readwrite",true]);
  assert.match(await status.textContent(), /未获得读写权限/);
  assert(await resume.isVisible());
} finally {
  await browser.close();
  await rm(dir,{recursive:true});
}
