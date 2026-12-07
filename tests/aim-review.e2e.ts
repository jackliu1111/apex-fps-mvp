import assert from 'node:assert/strict';
import { basename } from 'node:path';
import { beforeEach, test, type Browser } from '@e2e-dev/web';
import { expect } from 'e2e';

const analysisTimeout = { timeout: 120_000 };

beforeEach(async ({ app, browser }) => {
  await app.open('/');
  await expect(browser.locator('#import-files')).toBeEnabled();
  await expect(browser.locator('#aim-review-modal')).toBeHidden();
  await expect(browser.locator('#aim-review-btn')).toBeDisabled();
});

async function openManualSelection(browser: Browser, path: string, start?: number) {
  await browser.locator('#files').setInputFiles(path);
  const name = basename(path);
  const row = `#queue .file[title="${name}"]`;
  await expect(browser.locator(`${row} .library-status-badge`)).toHaveAttribute('data-status', 'ready', analysisTimeout);
  await browser.locator(row).tap();
  await expect(browser.locator('#play-pause')).toBeEnabled();
  if (start !== undefined) {
    const bar = browser.locator('#player-overview-bar');
    const duration = Number(await browser.locator('#overview').getAttribute('max'));
    const rect = await bar.boundingBox();
    assert.ok(rect && duration > start + 5, 'source timeline covers the requested selection');
    await bar.tap({ position: { x: rect.width * start / duration, y: rect.height / 2 } });
  }
  await browser.locator('#quick-manual').tap();
  const trigger = browser.locator('#aim-review-btn');
  await expect(trigger).toBeEnabled();
  await trigger.tap();
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await expect(browser.locator('#aim-review-modal')).toBeVisible();
  await expect(browser.locator('[data-aim-meta]')).toContainText(name);
}

async function stepForward(browser: Browser) {
  const metric = browser.locator('[data-aim-metric-pill]');
  await expect(metric).toContainText(/f=\d+/);
  const before = await metric.textContent();
  const match = before?.match(/f=(\d+)/);
  assert.ok(before && match, 'frame counter is visible');
  await browser.locator('[data-aim-next]').tap();
  const nextFrame = String(Number(match[1]) + 1).padStart(3, '0');
  await expect(metric).toContainText(`f=${nextFrame} ·`);
  return before;
}

// Compare pixels on the same paused frame so video motion cannot satisfy the assertion.
function magnifierDigest(browser: Browser) {
  return browser.evaluate(async () => {
    const canvas = document.querySelector<HTMLCanvasElement>('[data-aim-stage-canvas]')!;
    const width = Math.ceil(canvas.width * 0.4);
    const height = Math.ceil(canvas.height * 0.6);
    const pixels = canvas.getContext('2d')!.getImageData(canvas.width - width, 0, width, height);
    const digest = await crypto.subtle.digest('SHA-256', pixels.data.buffer);
    return Array.from(new Uint8Array(digest)).join(',');
  });
}

async function checkMagnifierOnPausedFrame(browser: Browser) {
  const magnifier = browser.locator('[data-aim-opt="pip"]');
  await expect(magnifier).toBeChecked();
  const withMagnifier = await magnifierDigest(browser);
  await magnifier.uncheck();
  await expect.poll(() => magnifierDigest(browser)).not.toBe(withMagnifier);
  await magnifier.check();
  await expect.poll(() => magnifierDigest(browser)).toBe(withMagnifier);
}

// The negative control has white frame numbers on green. Sample the middle of the
// user-drawn line between the quarter-width pick and the centered crosshair.
function hasManualTether(browser: Browser) {
  return browser.evaluate(() => {
    const canvas = document.querySelector<HTMLCanvasElement>('[data-aim-stage-canvas]')!;
    const { width, height } = canvas;
    const pixels = canvas.getContext('2d')!.getImageData(
      Math.floor(width * 0.30), Math.floor(height * 0.47),
      Math.ceil(width * 0.14), Math.ceil(height * 0.06),
    ).data;
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i] > 228 && pixels[i + 1] > 160 && pixels[i + 1] < 230 && pixels[i + 2] < 75) return true;
    }
    return false;
  });
}

test('Aim Review opens with the magnifier enabled and keeps the selected frame on a forward/back step', { timeout: 300_000 }, async ({ browser }) => {
  // The demo shows shots at spiders at 5–7 seconds. A manual selection isolates
  // the vision/UI contract from changes to audio candidate boundaries.
  await openManualSelection(browser, 'site/demo-apex-clip.mp4', 4);
  const dialog = browser.locator('#aim-review-modal');
  await expect(dialog).toHaveAttribute('data-size', 'compact');
  await expect(browser.locator('[data-aim-workspace]')).toBeVisible(analysisTimeout);
  const meta = browser.locator('[data-aim-meta]');
  await expect(meta).toContainText(/AI Target|AI 识敌/);
  const range = (await meta.textContent())?.match(/([\d.]+)s\s*–\s*([\d.]+)s/);
  assert.ok(range && Math.abs(Number(range[1]) - 4) < 0.1 && Math.abs(Number(range[2]) - 9) < 0.1, 'review analyzes the selected 4–9s interval');
  const stage = browser.locator('[data-aim-stage-canvas]');
  const trajectory = browser.locator('[data-aim-trajectory]');
  const scrub = browser.locator('[data-aim-scrub]');
  await expect(browser.locator('[data-aim-mode="assisted"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(stage).toHaveAttribute('data-frame', '0');
  await expect(trajectory).toBeVisible();
  await expect(browser.locator('[data-aim-spatial="3d"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(browser.locator('[data-aim-kpis]')).toBeHidden();
  await expect(browser.locator('[data-aim-timeline-canvas]')).toBeVisible();
  await scrub.press('ArrowRight');
  await expect(stage).toHaveAttribute('data-frame', '1');
  await browser.locator('[data-aim-spatial="2d"]').tap();
  await expect(browser.locator('[data-aim-radar-canvas]')).toBeVisible();
  await expect(trajectory).toBeHidden();
  await browser.locator('[data-aim-spatial="3d"]').tap();
  await expect(trajectory).toBeVisible();

  await browser.locator('[data-aim-speed="0.5"]').tap();
  await browser.locator('[data-aim-mode="clean"]').tap();
  await expect(browser.locator('[data-aim-metric-pill]')).toHaveText(/^f=001 · [\d.]+s$/);
  for (const selector of ['[data-aim-trajectory]', '[data-aim-timeline-canvas]', '[data-aim-pick]', '[data-aim-state-pill]', '[data-aim-diagnosis]']) {
    await expect(browser.locator(selector)).toBeHidden();
  }
  await expect(browser.locator('[data-aim-speed="0.5"].active')).toBeVisible();
  await scrub.press('ArrowRight');
  await expect(stage).toHaveAttribute('data-frame', '2');
  await browser.locator('[data-aim-mode="assisted"]').tap();
  await expect(trajectory).toBeVisible();
  await expect(stage).toHaveAttribute('data-frame', '2');
  await expect(browser.locator('[data-aim-speed="0.5"].active')).toBeVisible();
  await browser.locator('[data-aim-diagnosis] summary').tap();

  // These shots can lack a supported enemy-character track even while the
  // detector is available. An abstention must not produce a purported miss.
  const coverage = browser.locator('[data-aim-kpis] .aim-kpi-v[data-tone="info"]');
  await expect(coverage).toHaveText(/^\d+\/[1-9]\d*$/);
  const [scored, eligible] = (await coverage.textContent())!.split('/').map(Number);
  assert.ok(scored <= eligible);
  if (!scored) {
    await expect(browser.locator('[data-aim-miss-strip]')).toContainText(/Insufficient evidence|证据不足/);
    await expect(browser.locator('[data-aim-miss-strip] button')).toHaveCount(0);
  }
  const before = await stepForward(browser);
  await browser.locator('[data-aim-prev]').tap();
  await expect(browser.locator('[data-aim-metric-pill]')).toHaveText(before);

  await checkMagnifierOnPausedFrame(browser);

  const compact = await dialog.boundingBox();
  await browser.locator('[data-aim-expand]').tap();
  await expect(dialog).toHaveAttribute('data-size', 'expanded');
  const expanded = await dialog.boundingBox();
  assert.ok(expanded && compact && expanded.width > compact.width, 'the size control changes the visible window width');
  await browser.locator('[data-aim-expand]').tap();
  await browser.locator('[data-aim-close]').press('Escape');
  await expect(dialog).toBeHidden();
  await expect(browser.locator('#aim-review-btn')).toHaveAttribute('aria-expanded', 'false');
  await browser.locator('#aim-review-btn').tap();
  await expect(dialog).toHaveAttribute('data-size', 'compact');
  await browser.locator('[data-aim-cancel]').tap();
  await expect(dialog).toBeHidden();
});

test('Aim Review keeps numbered footage reviewable without scoring a target or reporting a miss', { timeout: 300_000 }, async ({ browser }) => {
  // B has gameplay audio but only a recording letter and frame numbers on screen.
  await openManualSelection(browser, 'tests/fixtures/recordings-v1/B.mp4');
  await expect(browser.locator('[data-aim-workspace]')).toBeVisible(analysisTimeout);
  await expect(browser.locator('[data-aim-opt="firingOnly"]')).toBeChecked();
  const noTrajectory = browser.locator('[data-aim-trajectory-empty]');
  await expect(noTrajectory).toContainText(/No confirmed target trajectory|没有可确认的目标轨迹/);
  await expect(noTrajectory).toBeVisible();
  for (const selector of ['[data-aim-trajectory] svg', '.aim-trajectory-tools', '.aim-trajectory-caption']) {
    await expect(browser.locator(selector)).toBeHidden();
  }
  await expect(browser.locator('[data-aim-kpis]')).toBeHidden();
  await browser.locator('[data-aim-diagnosis] summary').tap();
  const scores = browser.locator('[data-aim-kpis] .aim-kpi-v');
  const strip = browser.locator('[data-aim-miss-strip]');
  await expect(scores).toHaveText(['—', '—', '0', /^0\/\d+$/]);
  await expect(strip).toContainText(/Insufficient evidence|证据不足/);
  await expect(browser.locator('[data-aim-miss-strip] button')).toHaveCount(0);
  await browser.locator('label.aim-firing-toggle').tap();
  await expect(browser.locator('[data-aim-opt="firingOnly"]')).not.toBeChecked();
  await expect(browser.locator('[data-aim-kpis]')).toContainText(/Scored \/ all frames|可评分 \/ 全片帧/);
  await expect(scores).toHaveText(['—', '—', '0', /^0\/[1-9]\d*$/]);
  const pick = browser.locator('[data-aim-pick]');
  const pickStatus = browser.locator('[data-aim-pick-status]');
  await pick.tap();
  await expect(pick).toHaveAttribute('aria-pressed', 'true');
  const stage = browser.locator('[data-aim-stage-canvas]');
  const rect = await stage.boundingBox();
  assert.ok(rect);
  await stage.tap({ position: { x: rect.width * 0.25, y: rect.height * 0.5 } });
  await expect(pickStatus).toContainText(/frame only|已标记此帧/);
  await expect.poll(() => hasManualTether(browser)).toBe(true);
  const tether = browser.locator('[data-aim-opt="tether"]');
  await tether.uncheck();
  await expect.poll(() => hasManualTether(browser)).toBe(false);
  await tether.check();
  await expect.poll(() => hasManualTether(browser)).toBe(true);
  await stepForward(browser);
  await expect.poll(() => hasManualTether(browser)).toBe(false);
  await expect(noTrajectory).toBeVisible();
  await expect(pickStatus).toContainText(/unconfirmed|无法确认/);
  await expect(scores).toHaveText(['—', '—', '0', /^0\/[1-9]\d*$/]);
  await browser.locator('[data-aim-prev]').tap();
  await expect.poll(() => hasManualTether(browser)).toBe(true);
  await browser.locator('[data-aim-pick-clear]').tap();
  await expect.poll(() => hasManualTether(browser)).toBe(false);
  await expect(pickStatus).toHaveText('');
  await checkMagnifierOnPausedFrame(browser);
  await browser.locator('[data-aim-close]').tap();
  await expect(browser.locator('#aim-review-modal')).toBeHidden();
});

test('A manually selected firing-range dummy stays associated across neighboring frames', { timeout: 300_000 }, async ({ browser }) => {
  const clip = process.env.APEX_AIM_RANGE_CLIP;
  test.skip(!clip, 'Set APEX_AIM_RANGE_CLIP to the local clip01_range_mid_strafe.mp4 positive control.');
  await openManualSelection(browser, clip!);
  await expect(browser.locator('[data-aim-workspace]')).toBeVisible(analysisTimeout);
  const trajectory = browser.locator('[data-aim-trajectory] svg');
  // An untracked opening frame is a gap within a selection that has later observations.
  await expect(trajectory).toBeVisible();
  await expect(trajectory).toHaveAttribute('data-frame', '0');
  await expect(browser.locator('[data-aim-trajectory-empty]')).toBeHidden();
  await expect(browser.locator('.aim-trajectory-readout')).toContainText(/Insufficient target evidence|此帧目标证据不足/);
  for (const view of ['side', 'front']) {
    const button = browser.locator(`[data-aim-3d-view="${view}"]`);
    await button.tap();
    await expect(button).toHaveAttribute('aria-pressed', 'true');
    await expect(trajectory).toHaveAttribute('data-frame', '0');
  }
  const scrub = browser.locator('[data-aim-scrub]');
  const stage = browser.locator('[data-aim-stage-canvas]');
  // The 5s selection begins at the first frame of the 30fps excerpt. The
  // hand-marked dummy at source time 05:52.667 is at 3.667s in the excerpt.
  const finalFrame = Number(await scrub.getAttribute('max'));
  const mark = Math.round((finalFrame + 1) * (3.667 / 5));
  const slider = await scrub.boundingBox();
  assert.ok(slider && finalFrame > 0);
  await scrub.tap({ position: { x: slider.width * mark / finalFrame, y: slider.height / 2 } });
  const at = Number(await scrub.inputValue());
  for (let i = 0; i < Math.abs(mark - at); i++) {
    await scrub.press(mark > at ? 'ArrowRight' : 'ArrowLeft');
  }
  await expect(stage).toHaveAttribute('data-frame', String(mark));
  const rect = await stage.boundingBox();
  assert.ok(rect);
  const status = browser.locator('[data-aim-pick-status]');
  const observations = browser.locator('.aim-trajectory-points');
  const originalObservations = await observations.getAttribute('d');
  assert.ok(originalObservations, 'the unmodified range replay contains confirmed observations');
  await browser.locator('[data-aim-diagnosis] summary').tap();
  const automaticScores = browser.locator('[data-aim-kpis]');
  const originalScores = await automaticScores.textContent();
  assert.ok(originalScores);
  await browser.locator('[data-aim-pick]').tap();
  await stage.tap({ position: { x: rect.width * 0.12, y: rect.height * 0.38 } });
  await expect(status).toContainText(/frame only|已标记此帧/);
  await expect(observations).toHaveAttribute('d', originalObservations);
  await expect(automaticScores).toHaveText(originalScores);
  await browser.locator('[data-aim-pick-clear]').tap();
  await expect(status).toHaveText('');
  await browser.locator('[data-aim-pick]').tap();
  await stage.tap({ position: { x: rect.width * 632 / 1280, y: rect.height * 368 / 720 } });
  await expect(status).toContainText(/tracked at this frame|此帧已确认所选目标/);
  await expect(browser.locator('[data-aim-kpis] .aim-kpi-v[data-tone="info"]'))
    .toHaveText(/^[1-9]\d*\/[1-9]\d*$/);
  await browser.locator('[data-aim-next]').tap();
  await expect(status).toContainText(/Tracking your selected target|正在跟踪所选目标/);
  await expect(browser.locator('[data-aim-trajectory] svg')).toHaveAttribute('data-frame', String(mark + 1));
  await expect(browser.locator('.aim-trajectory-marker')).toHaveAttribute('visibility', 'visible');
  await browser.locator('[data-aim-pick-clear]').tap();
  await expect(status).toHaveText('');
});
