import assert from 'node:assert/strict';
import {writeFile, rename} from 'node:fs/promises';
import {join} from 'node:path';
import {chromium} from 'playwright-core';

const [site, room, out] = process.argv.slice(2);
for (const url of [site, room]) assert.equal(new URL(url).hostname, '127.0.0.1');
const sample = 'site/demo-apex-clip.mp4';
const size = {width:1440, height:900};
const browser = await chromium.launch({channel:'chrome'});
const context = await browser.newContext({locale:'zh-CN', viewport:size, recordVideo:{dir:out, size}});
const page = await context.newPage();
const video = page.video();
const errors = [];
page.on('pageerror', e => errors.push(e.message));
page.setDefaultTimeout(30000);
const pause = ms => page.waitForTimeout(ms);
const click = selector => page.locator(selector).click();
const waitText = (selector, hasText) => page.locator(selector).filter({hasText}).first().waitFor();

async function workspace() {
  await page.goto(site);
  await page.waitForFunction(() => window.reviewApp?.ready);
  assert.equal(await page.getAttribute('html', 'data-ui'), 'classic');
  await pause(1200);
  await page.setInputFiles('#files', sample);
  await waitText('#review-primary-action', /已用时 00:0[1-9]/);
  await waitText('#review-progress', /已就绪.*已用时/);
  await click('#next-candidate');
  await waitText('#export', '导出已选 1 段');
  await pause(1600);
  await click('#ui-mode-toggle');
  assert.equal(await page.getAttribute('html', 'data-ui'), 'raster');
  await pause(1600);
  await click('#ui-mode-toggle');
  await pause(900);
  await click('#export');
  await waitText('.batch-state', /已保存.*已用时/);
  await pause(2000);
}

async function autoCut() {
  await page.route(room + 'fixture.mp4', route => route.fulfill({path:sample, contentType:'video/mp4'}));
  await page.goto(room);
  await page.fill('#name', '本机测试');
  await page.locator('#directEnabled').uncheck();
  await click('#submit');
  await click('#autoCut');
  assert.equal(await page.getAttribute('html', 'data-ui'), 'classic');
  await pause(1200);
  await click('#cutPick');
  await waitText('#cutStatus', '正在监听');
  assert.equal(await page.innerText('#autoCut'), '监听中');
  await page.evaluate(async () => {
    const root = await window.showDirectoryPicker();
    const file = await root.getFileHandle('Apex-Demo.mp4', {create:true});
    const writer = await file.createWritable();
    await writer.write(await (await fetch('/fixture.mp4')).blob());
    await writer.close();
  });
  await waitText('#cutTimer', /分析中 0:0[1-9]/);
  await waitText('#cutTasks', /原画剪辑.*已交给复盘清单/);
  await waitText('#cutTasks small', /用时/);
  const manifest = await page.evaluate(async () => {
    const root = await window.showDirectoryPicker();
    const output = await root.getDirectoryHandle('ApexLocalCut');
    for await (const day of output.values()) {
      if (day.kind !== 'directory') continue;
      const dir = await day.getDirectoryHandle('Apex-Demo');
      const json = await (await dir.getFileHandle('manifest.json')).getFile();
      const data = JSON.parse(await json.text());
      const file = await (await dir.getFileHandle(data.clips[0].name)).getFile();
      window.savedClip = URL.createObjectURL(file);
      return data;
    }
  });
  assert.equal(manifest.clips.length, 1);
  const clip = manifest.clips[0];
  assert.equal(clip.exportMode, 'copy');
  assert.equal(clip.verificationError, null);
  assert(clip.startMs <= clip.requestedStartMs && clip.endMs >= clip.requestedEndMs);
  await writeFile(join(out,'manifest.json'), JSON.stringify(manifest,null,2));
  const download = page.waitForEvent('download');
  await page.evaluate(() => {
    const link = document.createElement('a');
    link.href = window.savedClip;
    link.download = 'clip.mp4';
    link.click();
  });
  await (await download).saveAs(join(out,'clip.mp4'));
  await pause(2200);
  await click('#cutDialog [data-close]');
  await page.waitForFunction(() => document.querySelector('#player').readyState >= 2);
  await click('#playToggle');
  await page.waitForFunction(() => document.querySelector('#player').currentTime > 5);
  await click('#playToggle');
  await pause(1000);
}

try {
  await page.addInitScript(async () => {
    localStorage.apex_local_cut_lang = 'zh';
    window.showDirectoryPicker = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('Apex-Test', {create:true});
  });
  await page.route('**/assets/efficientsed/model.json', async route => {
    await page.evaluate(() => {
      const label = document.createElement('div');
      label.id = 'test-delay';
      label.textContent = '测试录屏　模型请求延迟 3 秒，用于观察计时';
      Object.assign(label.style, {position:'fixed', left:'50%', bottom:'16px', transform:'translateX(-50%)',
        color:'white', background:'#142039', padding:'10px 18px', borderRadius:'8px', fontSize:'15px', zIndex:99999});
      (document.querySelector('dialog[open]') || document.body).append(label);
    });
    await pause(3000);
    await page.evaluate(() => document.getElementById('test-delay')?.remove());
    await route.continue();
  });
  await workspace();
  await autoCut();
  assert.deepEqual(errors, []);
} catch (error) {
  console.error(errors, await page.locator('body').innerText().catch(() => ''));
  throw error;
} finally {
  const recording = await video.path();
  await context.close();
  await browser.close();
  await rename(recording, join(out, 'capture.webm'));
}
