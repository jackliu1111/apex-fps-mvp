import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { createWorkspaceEngineBridge } from '../workspace-engine-bridge.mjs';

function directory(name = 'Browser', options = {}) {
  return {
    name,
    scans: 0,
    files: new Map(),
    async *entries() {
      this.scans++;
      for (const [name, file] of this.files) yield [name, { kind: 'file', getFile: async () => file }];
    },
    ...options,
  };
}

function workspace(t, options = {}) {
  const bridge = createWorkspaceEngineBridge({
    queue: { records: [] },
    isSecureContext: () => true,
    storage: null,
    ...options,
  });
  t.after(() => bridge.dispose());
  return bridge;
}

test('desktop takeover stops actual polling and system audio, preserving the browser folder and offline preference', async t => {
  const browser = directory();
  let saved, captures = 0, stops = 0;
  const track = { stop() { stops++; }, addEventListener() {}, removeEventListener() {} };
  class Node {
    port = {};
    gain = {};
    connect() {}
    disconnect() {}
  }
  const bridge = workspace(t, {
    watchDirStore: {
      save(handle) { saved = handle; },
      clear() { saved = null; },
      load() { return saved; },
    },
    autoIntakeOptions: { pollIntervalMs: 10 },
    liveMonitorOptions: {
      mediaDevices: {
        async getDisplayMedia() {
          captures++;
          return { getTracks: () => [track], getAudioTracks: () => [track], getVideoTracks: () => [] };
        },
      },
      AudioContext: class {
        audioWorklet = { async addModule() {} };
        createMediaStreamSource() { return new Node(); }
        createGain() { return new Node(); }
      },
      AudioWorkletNode: Node,
    },
  });
  await bridge.setWatchDirectoryHandle(browser);
  bridge.setAutoAnalyzeUncovered(true);
  await bridge.startLiveMonitor();
  assert.equal(bridge.getState().liveMonitor.status, 'listening');
  await delay(35);
  assert.ok(browser.scans > 1);

  const before = browser.scans;
  await bridge.suspendForDesktop();
  await bridge.suspendForDesktop();
  await bridge.pollWatchDirectory();
  await delay(35);
  assert.equal(browser.scans, before);
  assert.equal(bridge.watchDirState.watching, false);
  assert.equal(bridge.getState().liveMonitor.status, 'off');
  assert.equal(stops, 1);
  assert.equal(saved, browser);

  await bridge.resumeAfterDesktop();
  await bridge.resumeAfterDesktop();
  assert.equal(bridge.getWatchDirectoryHandle(), browser);
  assert.equal(bridge.watchDirState.watching, true);
  assert.equal(bridge.watchDirState.autoAnalyzeUncovered, true);
  assert.equal(browser.scans, before + 1);
  assert.equal(captures, 1);
  assert.equal(bridge.getState().liveMonitor.status, 'off');
});

test('stopping a pending start prevents late grants and read permission requests from restarting a watcher', async t => {
  for (const permission of ['granted', 'prompt']) {
    const gate = Promise.withResolvers();
    let prompts = 0;
    const folder = directory('Pending', {
      queryPermission: () => gate.promise,
      requestPermission() { prompts++; return 'granted'; },
    });
    const { autoIntake } = workspace(t);
    const start = autoIntake.startWatching(folder, { requestPermission: true });
    autoIntake.stopWatching();
    gate.resolve(permission);
    await start;
    await autoIntake.pollNow();
    assert.equal(folder.scans, 0);
    assert.equal(prompts, 0);
    assert.equal(autoIntake.getState().watching, false);
  }
});

test('late startup restore, picker and permission replies cannot replace a resumed browser folder', async t => {
  const browser = directory();
  const initial = Promise.withResolvers();
  const picker = Promise.withResolvers();
  const grant = Promise.withResolvers();
  const old = directory('Stale', { queryPermission: () => grant.promise });
  const changes = [];
  let saved = browser;
  const bridge = workspace(t, {
    showDirectoryPicker: () => picker.promise,
    watchDirStore: {
      load: () => saved,
      save(handle) { saved = handle; },
      clear() { saved = null; },
    },
    onWatchDirectoryChange: ({ handle }) => changes.push(handle),
  });
  const restore = bridge.restorePersistedWatchDirectory({ load: () => initial.promise });
  const choose = bridge.chooseWatchDirectory();
  const start = bridge.setWatchDirectoryHandle(old);
  await bridge.suspendForDesktop();
  assert.equal(bridge.getWatchDirectoryHandle(), null);
  await bridge.resumeAfterDesktop();
  initial.resolve(old);
  picker.resolve(old);
  grant.resolve('granted');
  await Promise.all([restore, choose, start]);
  assert.equal(old.scans, 0);
  assert.equal(saved, browser);
  assert.equal(bridge.getWatchDirectoryHandle(), browser);
  assert.deepEqual(changes.filter(Boolean), [browser]);
});

test('a stale permission failure cannot clear a folder after reconnection', async t => {
  const querying = Promise.withResolvers();
  const grant = Promise.withResolvers();
  const browser = directory();
  let saved = directory('Stale', { queryPermission() { querying.resolve(); return grant.promise; } });
  const bridge = workspace(t, {
    watchDirStore: { load: () => saved, clear() { saved = null; } },
  });
  const restore = bridge.restorePersistedWatchDirectory();
  await querying.promise;
  await bridge.suspendForDesktop();
  saved = browser;
  await bridge.resumeAfterDesktop();
  grant.reject(new DOMException('Unmounted', 'NotFoundError'));
  await restore;
  assert.equal(saved, browser);
  assert.equal(bridge.getWatchDirectoryHandle(), browser);
  assert.equal(bridge.watchDirState.watching, true);
});

test('startup in desktop mode waits for disconnect and offers reauthorization without prompting', async t => {
  let prompts = 0, loads = 0;
  const browser = directory('OBS', {
    queryPermission: () => 'prompt',
    requestPermission() { prompts++; return 'granted'; },
  });
  const bridge = workspace(t, {
    watchDirStore: { load() { loads++; return browser; } },
  });
  await bridge.suspendForDesktop();
  await bridge.restorePersistedWatchDirectory();
  assert.equal(loads, 0);
  assert.equal(bridge.watchDirState.status, 'unset');
  await bridge.resumeAfterDesktop();
  assert.equal(bridge.watchDirState.status, 'needs-permission');
  assert.equal(bridge.watchDirState.name, 'OBS');
  assert.equal(prompts, 0);
  await bridge.restoreWatchDirectory();
  assert.equal(prompts, 1);
  assert.equal(bridge.watchDirState.watching, true);
});

test('legacy helper directory is detached and never restored as a browser directory', async t => {
  const legacy = directory('Helper', { __isLocalHelper: true });
  const bridge = workspace(t, { watchDirStore: { load: () => legacy } });
  await bridge.setWatchDirectoryHandle(legacy, { persist: false });
  await bridge.suspendForDesktop();
  await bridge.resumeAfterDesktop();
  await bridge.pollWatchDirectory();
  assert.equal(legacy.scans, 1);
  assert.equal(bridge.getWatchDirectoryHandle(), null);
  assert.equal(bridge.watchDirState.status, 'unset');
});

test('an intake waiting to import is dropped at takeover and the resumed baseline skips existing recordings', async t => {
  const ready = Promise.withResolvers();
  const release = Promise.withResolvers();
  const browser = directory();
  const imports = [];
  const clip = readFileSync(new URL('../../tests/fixtures/recordings-v1/B.mp4', import.meta.url));
  const bridge = workspace(t, {
    queue: {
      records: [],
      async importFiles([file]) { imports.push(file.name); return [{ id: file.name, status: 'unanalyzed' }]; },
    },
    identify: async file => ({ id: file.name }),
    autoIntakeOptions: {
      stablePollsRequired: 1,
      probeFile: async () => ({ duration: 60 }),
      beforeImport() { ready.resolve(); return release.promise; },
    },
  });
  await bridge.setWatchDirectoryHandle(browser);
  browser.files.set('B.mp4', new File([clip], 'B.mp4', { lastModified: 1 }));
  await bridge.pollWatchDirectory();
  const pending = bridge.pollWatchDirectory();
  await ready.promise;
  await bridge.suspendForDesktop();
  release.resolve();
  await pending;
  assert.deepEqual(bridge.getPendingIntakeIds(), []);
  await bridge.resumeAfterDesktop();
  browser.files.set('next.mp4', new File([clip], 'next.mp4', { lastModified: 2 }));
  for (let i = 0; i < 4; i++) await bridge.pollWatchDirectory();
  assert.deepEqual(imports, ['next.mp4']);
});

test('simultaneous disconnect and startup restoration share one baseline', async t => {
  const browser = directory();
  const loaded = Promise.withResolvers();
  const bridge = workspace(t, { watchDirStore: { load: () => loaded.promise } });
  await bridge.suspendForDesktop();
  const first = bridge.resumeAfterDesktop();
  const second = bridge.resumeAfterDesktop();
  const startup = bridge.restorePersistedWatchDirectory();
  loaded.resolve(browser);
  assert.equal((await first).status, 'watching');
  assert.equal((await second).status, 'watching');
  assert.equal((await startup).outcome, 'restored');
  assert.equal(browser.scans, 1);
});

test('a manual selection wins over a still-pending disconnect restoration', async t => {
  const pending = Promise.withResolvers();
  const grant = Promise.withResolvers();
  let saved = directory('Old', {
    queryPermission() { pending.resolve(); return grant.promise; },
  });
  const selected = directory('Chosen');
  const bridge = workspace(t, {
    watchDirStore: { load: () => saved, save(handle) { saved = handle; } },
  });
  await bridge.suspendForDesktop();
  const resume = bridge.resumeAfterDesktop();
  await pending.promise;
  await bridge.setWatchDirectoryHandle(selected);
  grant.resolve('granted');
  await resume;
  assert.equal(saved, selected);
  assert.equal(bridge.getWatchDirectoryHandle(), selected);
  assert.equal(bridge.watchDirState.name, 'Chosen');
});

test('a delayed permission grant cannot start polling an older folder after another selection', async t => {
  const grant = Promise.withResolvers();
  const old = directory('Old', { queryPermission: () => grant.promise });
  const selected = directory('Selected');
  const bridge = workspace(t);
  const initial = bridge.setWatchDirectoryHandle(old);
  await bridge.setWatchDirectoryHandle(selected);
  grant.resolve('granted');
  await initial;
  await bridge.pollWatchDirectory();
  assert.equal(old.scans, 0);
  assert.equal(selected.scans, 2);
  assert.equal(bridge.watchDirState.name, 'Selected');
});
