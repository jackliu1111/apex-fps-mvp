import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const fixtures = resolve('tests/fixtures/recordings-v1');

test('import-corrupt-isolation: deduplicate A.mp4, isolate a broken file and remove only its row', async ({ app, browser }) => {
  await app.open('/');
  const files = browser.locator('#files');
  const rows = browser.locator('#queue .file');
  const ready = browser.locator('#queue .file[data-status="ready"]');
  const failed = browser.locator('#queue .file[data-status="failed"]');
  const recording = join(fixtures, 'A.mp4');
  await expect(browser.locator('#import-files')).toBeEnabled();
  await files.setInputFiles([recording]);
  await expect(ready).toHaveCount(1, { timeout: 60_000 });
  await expect(ready).toContainText('A.mp4');
  await expect(browser.locator('#review-source-title')).toHaveText('A.mp4');

  const directory = await mkdtemp(join(tmpdir(), 'apex-import-'));
  try {
    // A text file with an MP4 extension exercises the corrupt-container path.
    const invalid = join(directory, 'corrupt-sample.mp4');
    await copyFile(join(fixtures, 'SHA256SUMS'), invalid);
    await files.setInputFiles([recording, invalid]);
    await expect(failed).toHaveCount(1);
    await expect(failed).toContainText('corrupt-sample.mp4');
    await expect(failed).toHaveAttribute('title', 'corrupt-sample.mp4');
    const badge = browser.locator('#queue .file[data-status="failed"] .library-status-badge');
    await expect(badge).toHaveAttribute('data-status', 'failed');
    await expect(badge).toHaveAttribute('data-phase', 'failed');
    await expect(badge).toBeVisible();
    await expect(badge).toHaveAttribute('title', /\S/);
    await expect(rows).toHaveCount(2);
    await expect(browser.locator('#queue [data-phase="identifying"]')).toHaveCount(0);
    await expect(ready).toHaveCount(1);
    await expect(ready).toContainText('A.mp4');
    await expect(browser.locator('#review-source-title')).toHaveText('A.mp4');
    await app.screenshot('import-corrupt-isolation');
    await browser.locator('#queue .file[data-status="failed"] [data-action="remove"]').tap();
    await expect(rows).toHaveCount(1);
    await expect(ready).toContainText('A.mp4');
    await expect(browser.locator('#play-pause')).toBeEnabled();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('review-manual-and-edit: toggle Keep, exclude in one click, undo and add a five-second clip', async ({ app, browser }) => {
  await browser.setViewport({ width: 1280, height: 720 });
  await app.open('/');
  await expect(browser.locator('#import-files')).toBeEnabled();
  await browser.locator('#files').setInputFiles([join(fixtures, 'B.mp4')]);
  await expect(browser.locator('#queue .library-status-badge[data-status="ready"]')).toBeVisible({ timeout: 60_000 });
  const markers = browser.locator('#player-overview-markers span');
  const keep = browser.locator('#toggle-current-clip');
  const exclude = browser.locator('#exclude-selection');
  const checkToolbarRow = async () => {
    const button = await exclude.boundingBox();
    const toolbar = await browser.locator('.timeline-toolbar').boundingBox();
    expect(toolbar.height).toBeLessThan(button.height * 2);
    expect(button.x).toBeGreaterThanOrEqual(toolbar.x);
    expect(button.x + button.width).toBeLessThanOrEqual(toolbar.x + toolbar.width);
  };
  const summary = browser.locator('#selection-summary');
  const selected = (n: number) => new RegExp('^(' + n + ' clips? selected|已选 ' + n + ' 段)');
  await expect(markers).toHaveCount(1);
  await browser.locator('#overview-markers [data-clip-id]').tap();
  await expect(keep).toHaveAttribute('aria-pressed', 'true');
  await expect(summary).toContainText(selected(1));
  const original = await summary.textContent();

  await keep.tap();
  await expect(keep).toHaveAttribute('aria-pressed', 'false');
  await expect(summary).toContainText(selected(0));
  await expect(markers).toHaveCount(1);
  await expect(exclude).toBeEnabled();
  await expect(browser.locator('#export')).toBeDisabled();
  await keep.tap();
  await expect(keep).toHaveAttribute('aria-pressed', 'true');
  await expect(summary).toHaveText(original);

  await expect(exclude).toBeVisible();
  await expect(exclude).toHaveText('Exclude');
  await expect(exclude).toHaveAttribute('title', /Delete.*Backspace/);
  await expect(browser.locator('#show-excluded')).toBeHidden();
  await app.screenshot('review-primary-actions');
  await checkToolbarRow();
  await exclude.tap();
  await expect(markers).toHaveCount(0);
  await expect(summary).toContainText(selected(0));
  await expect(exclude).toBeVisible();
  await expect(exclude).toBeDisabled();
  await browser.locator('#undo-selection').tap();
  await expect(markers).toHaveCount(1);
  await expect(summary).toHaveText(original);

  const more = browser.locator('#timeline-more-menu > summary');
  await more.tap();
  for (const control of ['#quick-set-start', '#quick-set-end', '#show-excluded']) {
    await expect(browser.locator(control)).toBeVisible();
  }
  await more.tap();
  await browser.emulateMedia({ reducedMotion: 'reduce' });
  for (const width of [375, 390, 641, 768, 900, 1024, 1200]) {
    await browser.setViewport({ width, height: 844 });
    await expect(exclude).toBeVisible();
    await more.tap();
    await expect(browser.locator('#show-excluded')).toBeVisible();
    const panel = await browser.locator('#timeline-more-menu .timeline-popover-panel').boundingBox();
    await app.screenshot('review-more-' + width);
    expect(panel.x).toBeGreaterThanOrEqual(0);
    expect(panel.x + panel.width).toBeLessThanOrEqual(width);
    await more.tap();
  }
  await browser.setViewport({ width: 1280, height: 720 });

  await browser.locator('#quick-manual').tap();
  await expect(markers).toHaveCount(2);
  await expect(summary).toContainText(selected(2));
  await expect(browser.locator('#selection-readout')).toContainText('5.0s');
  await app.screenshot('review-manual-clip');

  await browser.locator('#ui-mode-toggle').tap();
  await browser.locator('#lang-toggle').tap();
  await expect(exclude).toHaveText('排除');
  await expect(exclude).toHaveAttribute('title', /排除.*Delete.*Backspace/);
  await app.screenshot('review-primary-actions-raster-zh');
  await checkToolbarRow();
  await browser.locator('#selection-player-axis').press('Delete');
  await expect(markers).toHaveCount(1);
  await browser.locator('#undo-selection').tap();
  await expect(markers).toHaveCount(2);
  await browser.locator('#redo-selection').tap();
  await expect(markers).toHaveCount(1);
  await browser.locator('#undo-selection').tap();
  await expect(markers).toHaveCount(2);
  await browser.locator('#selection-player-axis').press('Backspace');
  await expect(markers).toHaveCount(1);
});

test('empty library: keep the disabled review toolbar visible on narrow screens', async ({ app, browser }) => {
  await browser.emulateMedia({ reducedMotion: 'reduce' });
  await browser.setViewport({ width: 390, height: 844 });
  await app.open('/');
  await expect(browser.locator('#welcome-import-btn')).toBeEnabled();
  for (const [width, height] of [[390, 844], [900, 844], [375, 667]]) {
    await browser.setViewport({ width, height });
    await expect(browser.locator('#review-welcome')).toBeVisible();
    await expect(browser.locator('#library-drawer-toggle')).toBeVisible();
    for (const control of ['#play-pause', '#toggle-current-clip', '#exclude-selection', '#quick-manual', '#export']) {
      await expect(browser.locator(control)).toBeVisible();
      await expect(browser.locator(control)).toBeDisabled();
    }
    await app.screenshot('empty-library-' + width);
    expect(await browser.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    const welcome = await browser.locator('#review-welcome').boundingBox();
    const greeting = await browser.locator('#welcome-greeting').boundingBox();
    const button = await browser.locator('#welcome-import-btn').boundingBox();
    expect(greeting.y).toBeGreaterThanOrEqual(welcome.y);
    expect(button.y + button.height).toBeLessThanOrEqual(welcome.y + welcome.height);
    await browser.locator('#export').scrollIntoView();
    const toolbar = await browser.locator('#quick-manual').boundingBox();
    expect(toolbar.y).toBeGreaterThanOrEqual(0);
    expect(toolbar.y + toolbar.height).toBeLessThanOrEqual(height);
    if (width < 900) await app.screenshot('empty-toolbar-' + width);
    await browser.locator('#library-drawer-toggle').scrollIntoView();
  }
});
