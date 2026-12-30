// Supply three distinct local one-minute 30 fps gameplay recordings named A/B/C.mp4.
const {readDisplayedFrame} = require('./recording-frame.cjs');
const assert = require('node:assert/strict');
const { verifyExport } = require('./recording-export-readback.cjs');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');

const { installLiveFixture, exerciseWatch } = require('./watch-recording-scenario.cjs');

async function run(directory, mode) {
  const manual = mode === '--watch-manual';
  const watch = manual || mode === '--watch';
  const gameplay = watch && !manual && process.env.APEX_REAL_ONLY === '1';
  assert.ok(directory, 'Supply a directory containing A.mp4, B.mp4, C.mp4');
  const endpoint = process.env.REVIEW_NATIVE_CDP_URL;
  const browser = endpoint ? await chromium.connectOverCDP(endpoint, { noDefaults: true }) : await chromium.launch({ executablePath: process.env.CHROME_EXECUTABLE });
  try {
    const page = endpoint ? await browser.contexts()[0].newPage() : await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.on('pageerror', error => console.error('Page error:', error));
    page.on('requestfailed', request => console.error('Request failed:', request.url(), request.failure()?.errorText));
    page.on('console', message => { if (message.type() === 'error') console.error('Page console:', message.text()); });
    const source = () => page.evaluate(() => reviewApp.workspace.getSource(reviewApp.activeSourceId));
    const row = name => page.locator(`#queue .file[title="${name}.mp4"]`);
    if (watch && !gameplay) await installLiveFixture(page);
    if (!gameplay) await page.route('**/analysis-queue.mjs', route => route.fulfill({
      contentType: 'text/javascript',
      body: `import { createAnalysisQueue as create } from './analysis-queue.mjs?original';
        export function createAnalysisQueue(options) {
          const bStarted = Promise.withResolvers();
          window.offlineStarts = [];
          return create({ ...options,
            async prepare(record, context) {
              const media = await options.prepare(record, context);
              if (record.file.name !== 'B.mp4') await bStarted.promise;
              return media;
            },
            async analyze(record, context) {
              if (record.file.name === 'B.mp4') {
                bStarted.resolve();
                context.publish([{id:'first',start:2,end:6},{id:'second',start:8,end:10}], {frontier:Infinity});
                return;
              }
              offlineStarts.push({name:record.file.name, id:record.sourceId});
              await options.analyze(record, context);
              if (!${watch} && record.file.name === 'A.mp4') {
                window.aCompletion = Promise.withResolvers();
                await aCompletion.promise;
              }
            }
          });
        }`,
    }));
    await page.goto(process.env.REVIEW_URL || 'http://127.0.0.1:8793/');
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.locator('#import-files').click()]);
    await chooser.setFiles((watch ? ['B'] : ['A', 'B', 'C']).map(id => path.join(directory, id + '.mp4')));
    await row('B').locator('.library-status-badge[data-status="ready"]').waitFor();
    await row('B').click();
    let first = {id: 'auto:first', start: 2, end: 6}, second = {id: 'auto:second', start: 8};
    if (gameplay) {
      const detected = (await source()).clips;
      assert.equal(detected.length, 1);
      [second] = detected;
      assert(!second.manual && second.start > 5);
      await page.locator('#source-head').press('Home');
      await checkPausedB(0);
      await page.locator('#quick-manual').click();
      first = (await source()).clips.find(clip => clip.manual);
      assert.equal(first.start, 0);
      assert.equal(first.end, 5);
      console.log('Actual B candidate', second.start, second.end, 'manual range', first.start, first.end);
    }
    await page.locator(`#overview-markers [data-clip-id="${second.id}"]`).click();
    await page.locator('#toggle-current-clip').click();
    const b = await source();
    assert.equal(b.identity.name, 'B.mp4');
    assert.equal(b.clips.find(c => c.id === second.id).selected, false);
    async function checkPausedB(time) {
      await page.waitForFunction(target => {
        const { status, actual } = reviewApp.player.state;
        return status === 'paused' && Math.abs(actual - target) <= 1/30 + 0.000001;
      }, time);
      const frame = await readDisplayedFrame(page, 'B.mp4');
      console.log('Displayed B', JSON.stringify(frame));
      assert.ok(frame.error < 1, JSON.stringify(frame));
    }
    if (watch) await page.locator('#source-head').press('Shift+ArrowRight');
    await checkPausedB(second.start + (watch ? 1 : 0));
    console.log('Paused review', JSON.stringify({row:await page.locator('#queue .file[data-selected="true"]').getAttribute('title'),
      clip:(await source()).review.selectedClipId, selected:b.clips.map(({id,start,end,selected}) => ({id,start,end,selected}))}));
    await page.evaluate(gameplay => {
      const canvas = document.querySelector('#source-canvas');
      window.frameSnapshot = () => canvas.toDataURL();
      window.beforeReturn = frameSnapshot();
      if (gameplay) return;
      window.sourceLoads = [];
      const load = reviewApp.player.load.bind(reviewApp.player);
      reviewApp.player.load = params => {
        sourceLoads.push(params.file.name);
        return load(params);
      };
    }, gameplay);
    if (watch) {
      await exerciseWatch(page, directory, row, manual, gameplay);
    } else {
      await page.waitForFunction(() => window.aCompletion, null, { timeout: 120000 });
      if (endpoint) {
        const other = await page.context().newPage();
        await other.bringToFront();
        await page.waitForFunction(() => document.hidden, null, { polling: 50 });
      }
      await page.evaluate(() => aCompletion.resolve());
      await row('A').locator('.library-status-badge[data-status="ready"]').waitFor();
      if (endpoint) {
        await page.bringToFront();
        await page.waitForFunction(() => !document.hidden);
      }
    }
    const returned = await page.evaluate(() => ({
      selected: document.querySelector('#queue .file[data-selected="true"]')?.title,
      sameFrame: frameSnapshot() === beforeReturn,
    }));
    if (!gameplay) assert.deepEqual(await page.evaluate(() => sourceLoads), []);
    assert.deepEqual(returned, { selected: 'B.mp4', sameFrame: true }, 'Returning to paused B');
    assert.equal(await page.locator('#player-frame').getAttribute('data-playing'), 'false');
    assert.equal(await row('B').getAttribute('data-selected'), 'true');
    assert.equal((await source()).review.selectedClipId, second.id);
    assert.equal(await page.locator('#toggle-current-clip').getAttribute('aria-pressed'), 'false');
    await page.locator('#prev-candidate').click();
    await page.waitForFunction(firstId => !document.querySelector('#selection-player-axis').dataset.transitioning &&
      reviewApp.workspace.getSource(reviewApp.activeSourceId).review.selectedClipId === firstId, first.id);
    assert.equal(await page.locator(`#overview-markers [data-clip-id="${first.id}"]`).getAttribute('aria-pressed'), 'true');
    await checkPausedB(first.start);
    if (manual) return;
    const box = await page.locator('#selection-left').boundingBox();
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 55, y, { steps: 8 });
    await page.mouse.up();
    const trimmed = (await source()).clips.find(c => c.manual && c.selected);
    assert.ok(trimmed?.start > first.start && trimmed.end === first.end);
    const decoded = await verifyExport(page, source, b, trimmed, ['A', 'C']);
    await page.locator('.batch-review').click();
    await row('C').locator('.library-status-badge[data-status="ready"]').waitFor();
    const durations = await page.evaluate(() => reviewApp.queue.records.map(record => record.duration));
    assert.equal(durations.length, 3);
    for (const duration of durations) assert.ok(Math.abs(duration - 60) <= 1/30 + 0.000001, JSON.stringify(durations));
    await row('A').click();
    await page.waitForFunction(() => reviewApp.player.state.status === 'paused' &&
      reviewApp.workspace.getSource(reviewApp.activeSourceId).identity.name === 'A.mp4');
    if (!gameplay) assert.equal(await page.evaluate(() => sourceLoads.at(-1)), 'A.mp4');
    else assert.ok((await readDisplayedFrame(page, 'A.mp4')).error < 1);
    assert.equal((await source()).identity.name, 'A.mp4');
    console.log('PASS real recording chain', browser.version(), { nativeTab: Boolean(endpoint), durations, returned, start: trimmed.start, end: trimmed.end, decoded: JSON.stringify(decoded) });
  } finally {
    await browser.close();
  }
}
run(process.argv[2], process.argv[3]).catch(error => { console.error(error); process.exitCode = 1; });
