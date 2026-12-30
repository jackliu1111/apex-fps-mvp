import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, mkdir, copyFile, readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';
import assert from 'node:assert/strict';

export const sample = name => new URL('../../tests/fixtures/recordings-v1/' + name, import.meta.url);

// A separate recording needs its own pre-change reference. Keep CI's original bounds by default.
export async function referenceFight() {
  const path = process.env.APEX_B_REFERENCE;
  if (!path) return {start: 11.84, end: 33.84};
  const reference = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(reference.duration, 60);
  assert.equal(reference.rawCandidates.length, 1);
  assert.deepEqual(reference.roomCandidates, reference.rawCandidates);
  return reference.rawCandidates[0];
}

export async function assertSingleSidedWave(page) {
  const bars = await page.locator('[data-wave-canvas]').evaluate(canvas => {
    const {width, height} = canvas;
    const pixels = canvas.getContext('2d').getImageData(0, 0, width, height).data;
    const tops = new Set(), baseColors = new Map();
    let visible = 0, grounded = 0;
    for (let x = 0; x < width; x++) {
      const opaque = y => pixels[(y * width + x) * 4 + 3] >= 180;
      let y = 0;
      while (y < height && !opaque(y)) y++;
      if (y === height) continue;
      visible++;
      tops.add(y);
      if (opaque(height - 1)) {
        grounded++;
        const offset = ((height - 1) * width + x) * 4;
        const color = pixels.subarray(offset, offset + 3).join(',');
        baseColors.set(color, (baseColors.get(color) || 0) + 1);
      }
    }
    const baseColor = [...baseColors].sort((a, b) => b[1] - a[1])[0]?.[0];
    return {visible, grounded, levels: tops.size, baseColor};
  });
  assert(bars.visible > 40 && bars.levels > 3, 'Expected visible peaks from the recording');
  assert.equal(bars.grounded, bars.visible, 'Each waveform bar must grow upwards from the bottom');
  console.log('PASS single-sided waveform', bars);
  return bars;
}

export async function until(check, timeout = 60_000, interval = 100) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    last = await check();
    if (last) return last;
    await delay(interval);
  }
  throw new Error('Timed out waiting for ' + String(check).slice(0, 115));
}

export async function helperLab(executable, site, files = [], { port = 0 } = {}) {
  const {origin, hostname} = new URL(site);
  assert.equal(hostname, '127.0.0.1');
  const dir = await mkdtemp(join(tmpdir(), 'apex-helper-'));
  const watch = join(dir, 'Recordings'), output = join(dir, 'Exports'), cache = join(dir, 'Cache');
  const config = join(dir, 'helper.json');
  const add = (name, as = name) => copyFile(sample(name), join(watch, as));
  await Promise.all([watch, output, cache].map(path => mkdir(path)));
  for (const file of files) await add(file);

  let child, boot;
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode) return;
    const done = once(child, 'exit');
    child.kill();
    await done;
  }

  async function start({listenPort = port, env = process.env, workspaceURL, roomURL} = {}) {
    await stop();
    child = spawn(executable, ['--no-tray',
      ...(workspaceURL ? ['--workspace-url', workspaceURL] : []),
      ...(roomURL ? ['--room-url', roomURL] : []), '--config', config, '--watch-dir', watch,
      '--export-dir', output, '--room-cache-dir', cache, '--addr', `127.0.0.1:${listenPort}`, '--strict-addr', '--print-json'],
    {env, stdio: ['ignore', 'pipe', 'inherit']});
    const lines = createInterface({input: child.stdout});
    const [line] = await Promise.race([once(lines, 'line'), once(child, 'exit').then(([code]) => {
      throw new Error('Helper exited before ready (' + code + ')');
    })]);
    lines.close();
    boot = JSON.parse(line);
    assert.match(boot.addr, /^127\.0\.0\.1:\d+$/);
    return {addr: boot.addr, token: boot.token};
  }

  async function request(path, {method, data, status = 200, as = origin, headers} = {}) {
    const res = await fetch('http://' + boot.addr + '/local-api/' + path, {
      method: method ?? (data === undefined ? 'GET' : 'POST'),
      headers: {Origin: as, 'X-Helper-Token': boot.token, 'Content-Type': 'application/json', ...headers},
      body: JSON.stringify(data), redirect: 'error',
    });
    if (res.status !== status) throw new Error(path + ' returned ' + res.status + ' ' + (await res.text()).slice(0, 180));
    return status >= 400 || status === 204 ? null : res.json();
  }
  return {dir, config, watch, output, cache, add, start, stop, request};
}

// Open the same disclosure a user would, including when a tab is revisited.
export async function openRoomMenu(page) {
  const trigger = page.locator('#desktop-room-toggle');
  const menu = page.locator('#desktop-room-menu');
  if (!await menu.isVisible()) await trigger.click();
  await menu.waitFor();
}
