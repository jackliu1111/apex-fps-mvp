import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { getLang, onLanguageChange, setLang, t, translations } from '../i18n.js';
import { createLocalHelperClient, helperDownload } from '../local-helper-client.mjs';
import { mountLocalHelperUI, mountHelperStartupBanner } from '../local-helper-ui.mjs';

function makeElement(initial = {}) {
  const listeners = new Map();
  return {
    hidden: false,
    disabled: false,
    open: false,
    textContent: '',
    href: '',
    title: '',
    dataset: {},
    ...initial,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    async trigger(type, event = {}) {
      for (const fn of listeners.get(type) || []) {
        await fn(event);
      }
    },
    showModal() {
      this.open = true;
    },
    close() {
      this.open = false;
    },
    closest() {
      return null;
    },
  };
}

function flushMicrotasks() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

test('v0.7 Desktop Helper dialog hides LNA guide and legacy capabilities, manages watch folder and cache stats', async (context) => {
  const initialLang = getLang();
  const previousDocument = globalThis.document;

  const download = makeElement({ dataset: { i18n: 'helper_download_link' } });
  const intro = makeElement({ dataset: { i18n: 'helper_dialog_intro' } });
  const capabilitiesList = makeElement({ hidden: false });
  const dialog = makeElement({
    querySelector: (selector) => ({
      '.helper-download-link': download,
      '.helper-intro': intro,
      '.helper-capabilities': capabilitiesList,
    })[selector],
  });

  const elements = {
    'local-helper-dialog': dialog,
    'local-helper-toggle': makeElement(),
    'local-helper-toggle-label': makeElement(),
    'local-helper-state-badge': makeElement(),
    'local-helper-feedback': makeElement({ hidden: true }),
    'local-helper-lna-guide': makeElement({ hidden: false, open: false }),
    'local-helper-connect': makeElement(),
    'local-helper-disconnect': makeElement({ hidden: true }),
    'local-helper-watch-section': makeElement({ hidden: true }),
    'local-helper-watch-dir': makeElement(),
    'local-helper-pick-watch': makeElement(),
    'local-helper-cache-section': makeElement({ hidden: true }),
    'local-helper-cache-dir': makeElement(),
    'local-helper-pick-cache': makeElement(),
    'local-helper-cache-stats': makeElement(),
    'local-helper-clear-cache': makeElement({ disabled: true }),
    'local-helper-cache-result': makeElement({ hidden: true }),
  };

  globalThis.document = {
    getElementById: (id) => elements[id] || null,
    documentElement: {},
    querySelectorAll: () => [],
  };

  let unsubLang;
  let unsubBannerLang;
  context.after(() => {
    unsubLang?.();
    unsubBannerLang?.();
    setLang(initialLang);
    if (previousDocument) globalThis.document = previousDocument;
    else delete globalThis.document;
  });

  let mode = 'fail-lna';
  let watchFolder = 'Captures';
  let cacheConfigured = false;
  let cacheDirName = '';
  let cacheUsedBytes = 0;
  let cacheActiveClips = 0;
  let recordingsListCalls = 0;
  let cacheStatsCalls = 0;
  let clearIdleCalls = 0;

  const client = createLocalHelperClient({
    storage: null,
    locationObj: { protocol: 'https:', hash: '' },
    fetchImpl: async (url, init = {}) => {
      const path = new URL(url).pathname;
      if (mode === 'fail-lna' && path === '/local-api/pair/auto') {
        throw new TypeError('Failed to fetch');
      }
      if (path === '/local-api/pair/auto') {
        if (mode === 'v06') {
          return Response.json({
            ok: true,
            authenticated: true,
            token: 'tok-v06',
            version: '0.6.1',
            capabilities: ['offline-cut'],
          });
        }
        return Response.json({
          ok: true,
          authenticated: true,
          token: 'tok-v07',
          version: '0.7.2',
          capabilities: ['recording-watch', 'room-cache', 'room-cache-lifetime'],
          scopes: {
            watch: { configured: false, name: '' },
            roomCache: { configured: cacheConfigured, name: cacheDirName },
          },
        });
      }
      if (path === '/local-api/recordings') {
        recordingsListCalls++;
        return Response.json({ enabled: Boolean(watchFolder), folder: watchFolder });
      }
      if (path === '/local-api/cache/stats') {
        cacheStatsCalls++;
        return Response.json({
          ok: true,
          configured: cacheConfigured,
          dirName: cacheDirName,
          usedBytes: cacheUsedBytes,
          activeClips: cacheActiveClips,
        });
      }
      if (path === '/local-api/pick-dir') {
        const body = JSON.parse(init.body);
        if (body.scope === 'watch') {
          watchFolder = 'OBS-Recordings';
          return Response.json({
            ok: true,
            scope: 'watch',
            name: watchFolder,
            scopes: {
              watch: { configured: true, name: watchFolder },
              roomCache: { configured: cacheConfigured, name: cacheDirName },
            },
          });
        }
        if (body.scope === 'room-cache') {
          cacheConfigured = true;
          cacheDirName = 'D-Cache';
          cacheUsedBytes = 50_000_000;
          cacheActiveClips = 1;
          return Response.json({
            ok: true,
            scope: 'room-cache',
            name: cacheDirName,
            scopes: {
              watch: { configured: Boolean(watchFolder), name: watchFolder },
              roomCache: { configured: true, name: cacheDirName },
            },
          });
        }
      }
      if (path === '/local-api/cache/idle' && init.method === 'DELETE') {
        clearIdleCalls++;
        cacheUsedBytes = 0;
        cacheActiveClips = 0;
        return Response.json({ ok: true, removed: 2, activeClips: 0 });
      }
      return Response.json({ ok: false }, { status: 404 });
    },
  });

  setLang('en');
  mountLocalHelperUI({ client, t, onLanguageChange: (fn) => { unsubLang = onLanguageChange(fn); } });

  // Disconnected: troubleshooting visible (closed), legacy capabilities visible, v0.7 sections hidden
  assert.equal(elements['local-helper-lna-guide'].hidden, false);
  assert.equal(elements['local-helper-lna-guide'].open, false);
  assert.equal(capabilitiesList.hidden, false);
  assert.equal(elements['local-helper-watch-section'].hidden, true);
  assert.equal(elements['local-helper-cache-section'].hidden, true);

  // LNA failure auto-opens troubleshooting guide
  await client.autoConnect({ candidates: ['http://127.0.0.1:18794'] });
  assert.equal(elements['local-helper-lna-guide'].hidden, false);
  assert.equal(elements['local-helper-lna-guide'].open, true);

  // v0.6 connected: LNA guide hidden, legacy capabilities stay visible, v0.7 sections hidden
  mode = 'v06';
  await client.autoConnect({ candidates: ['http://127.0.0.1:18794'] });
  assert.equal(elements['local-helper-lna-guide'].hidden, true);
  assert.equal(elements['local-helper-lna-guide'].open, false);
  assert.equal(capabilitiesList.hidden, false);
  assert.equal(elements['local-helper-watch-section'].hidden, true);
  assert.equal(elements['local-helper-cache-section'].hidden, true);

  // v0.7 connected: LNA guide hidden, legacy capabilities hidden, watch & cache shown
  mode = 'v07';
  await client.autoConnect({ candidates: ['http://127.0.0.1:18794'] });
  await flushMicrotasks();

  assert.equal(elements['local-helper-lna-guide'].hidden, true);
  assert.equal(capabilitiesList.hidden, true);
  assert.equal(elements['local-helper-watch-section'].hidden, false);
  assert.equal(elements['local-helper-cache-section'].hidden, false);
  assert.equal(elements['local-helper-watch-dir'].textContent, 'Captures');
  assert.equal(elements['local-helper-pick-watch'].textContent, t('helper_change_watch'));
  assert.equal(elements['local-helper-cache-dir'].textContent, t('helper_cache_unset'));
  assert.equal(elements['local-helper-cache-stats'].textContent, t('helper_cache_unset_hint'));
  assert.equal(elements['local-helper-clear-cache'].disabled, true);
  assert.equal(recordingsListCalls, 1);
  assert.equal(cacheStatsCalls, 1);

  // Pick watch folder updates label and refreshes watch
  await elements['local-helper-pick-watch'].trigger('click');
  assert.equal(elements['local-helper-watch-dir'].textContent, 'OBS-Recordings');
  assert.equal(recordingsListCalls, 2);

  // Pick cache folder loads stats and enables Clear button
  await elements['local-helper-pick-cache'].trigger('click');
  assert.equal(elements['local-helper-cache-dir'].textContent, 'D-Cache / ApexRoomCache');
  assert.equal(elements['local-helper-pick-cache'].textContent, t('helper_change_cache'));
  assert.equal(elements['local-helper-clear-cache'].disabled, false);
  assert.match(elements['local-helper-cache-stats'].textContent, /50\.0 MB.*1/);
  assert.equal(cacheStatsCalls, 2);

  // Clear idle cache calls clearIdleCache, shows cacheCleanupMessage, and refreshes stats
  await elements['local-helper-clear-cache'].trigger('click');
  assert.equal(clearIdleCalls, 1);
  assert.equal(elements['local-helper-cache-result'].hidden, false);
  assert.equal(elements['local-helper-cache-result'].textContent, '已清理闲置缓存。');
  assert.equal(cacheStatsCalls, 3);
  assert.match(elements['local-helper-cache-stats'].textContent, /0 B/);

  // Opening dialog via toggle button refreshes watch and cache stats
  await elements['local-helper-toggle'].trigger('click');
  await flushMicrotasks();
  assert.equal(dialog.open, true);
  assert.equal(recordingsListCalls, 3);
  assert.equal(cacheStatsCalls, 4);

  // Language switch updates watch and cache button copy
  setLang('zh');
  assert.equal(elements['local-helper-pick-watch'].textContent, '更换监听目录');
  assert.equal(elements['local-helper-pick-cache'].textContent, '更换缓存目录');
  assert.match(elements['local-helper-cache-stats'].textContent, /已用 0 B/);

  // Disconnect restores legacy view & troubleshooting guide
  client.disconnect();
  assert.equal(elements['local-helper-lna-guide'].hidden, false);
  assert.equal(capabilitiesList.hidden, false);
  assert.equal(elements['local-helper-watch-section'].hidden, true);
  assert.equal(elements['local-helper-cache-section'].hidden, true);
  assert.equal(elements['local-helper-cache-result'].hidden, true);
});

test('v0.7 Desktop Helper cache read and clear failures report localized error messages', async (context) => {
  const initialLang = getLang();
  const previousDocument = globalThis.document;
  const dialog = makeElement({ querySelector: () => null });
  const elements = {
    'local-helper-dialog': dialog,
    'local-helper-toggle': makeElement(),
    'local-helper-cache-section': makeElement({ hidden: true }),
    'local-helper-cache-dir': makeElement(),
    'local-helper-pick-cache': makeElement(),
    'local-helper-cache-stats': makeElement(),
    'local-helper-clear-cache': makeElement({ disabled: true }),
    'local-helper-cache-result': makeElement({ hidden: true }),
  };
  globalThis.document = {
    getElementById: (id) => elements[id] || null,
    documentElement: {},
    querySelectorAll: () => [],
  };
  let unsubLang;
  context.after(() => {
    unsubLang?.();
    setLang(initialLang);
    if (previousDocument) globalThis.document = previousDocument;
    else delete globalThis.document;
  });

  let failStats = true;
  const client = createLocalHelperClient({
    storage: null,
    fetchImpl: async (url, init = {}) => {
      const path = new URL(url).pathname;
      if (path === '/local-api/pair/auto') {
        return Response.json({
          ok: true,
          authenticated: true,
          token: 'tok-err',
          version: '0.7.2',
          capabilities: ['recording-watch', 'room-cache', 'room-cache-lifetime'],
          scopes: { roomCache: { configured: true, name: 'Cache' } },
        });
      }
      if (path === '/local-api/cache/stats') {
        if (failStats) return Response.json({ ok: false, error: 'boom' }, { status: 500 });
        return Response.json({ ok: true, configured: true, dirName: 'Cache', usedBytes: 1024, activeClips: 0 });
      }
      if (path === '/local-api/cache/idle' && init.method === 'DELETE') {
        return Response.json({ ok: false, error: 'busy' }, { status: 500 });
      }
      return Response.json({ ok: false }, { status: 404 });
    },
  });

  setLang('en');
  mountLocalHelperUI({ client, t, onLanguageChange: (fn) => { unsubLang = onLanguageChange(fn); } });
  await client.autoConnect({ candidates: ['http://127.0.0.1:18794'] });
  await flushMicrotasks();

  assert.equal(elements['local-helper-cache-result'].hidden, false);
  assert.equal(elements['local-helper-cache-result'].textContent, translations.en.helper_cache_err_read);
  assert.equal(elements['local-helper-cache-result'].dataset.tone, 'error');

  failStats = false;
  await elements['local-helper-clear-cache'].trigger('click');
  assert.equal(elements['local-helper-cache-result'].hidden, false);
  assert.equal(elements['local-helper-cache-result'].textContent, translations.en.helper_cache_err_clear);
  assert.equal(elements['local-helper-cache-result'].dataset.tone, 'error');
  assert.equal(elements['local-helper-clear-cache'].disabled, false);

  setLang('zh');
  assert.equal(elements['local-helper-cache-result'].textContent, translations.zh.helper_cache_err_clear);
});

test('startup failure banner supports retry, troubleshooting dialog, dismiss, and auto-hide on connect', async (context) => {
  const initialLang = getLang();
  const previousDocument = globalThis.document;

  const dialog = makeElement({ open: false, querySelector: () => null });
  const lnaGuide = makeElement({ hidden: false, open: false });
  const elements = {
    'local-helper-dialog': dialog,
    'local-helper-toggle': makeElement(),
    'local-helper-lna-guide': lnaGuide,
    'helper-startup-banner': makeElement({ hidden: true }),
    'helper-startup-banner-text': makeElement(),
    'helper-startup-retry': makeElement(),
    'helper-startup-help': makeElement(),
    'helper-startup-dismiss': makeElement(),
  };

  globalThis.document = {
    getElementById: (id) => elements[id] || null,
    documentElement: {},
    querySelectorAll: () => [],
  };

  let unsubLang;
  let unsubBannerLang;
  context.after(() => {
    unsubLang?.();
    unsubBannerLang?.();
    setLang(initialLang);
    if (previousDocument) globalThis.document = previousDocument;
    else delete globalThis.document;
  });

  let shouldSucceed = false;
  const attemptedUrls = [];
  const client = createLocalHelperClient({
    storage: null,
    locationObj: { protocol: 'http:', hash: '' },
    fetchImpl: async (url) => {
      attemptedUrls.push(url);
      if (!shouldSucceed) throw new TypeError('connection refused');
      return Response.json({
        ok: true,
        authenticated: true,
        token: 'tok-recovered',
        version: '0.7.2',
        capabilities: ['recording-watch'],
      });
    },
  });

  setLang('en');
  const helperUI = mountLocalHelperUI({ client, t, onLanguageChange: (fn) => { unsubLang = onLanguageChange(fn); } });
  const banner = mountHelperStartupBanner({
    client,
    origin: 'http://127.0.0.1:18795',
    t,
    onLanguageChange: (fn) => { unsubBannerLang = onLanguageChange(fn); },
    onHelp: () => helperUI.openDialog({ openLnaGuide: true }),
  });

  banner.show();
  assert.equal(elements['helper-startup-banner'].hidden, false);
  assert.equal(elements['helper-startup-banner-text'].textContent, t('helper_startup_failed'));

  // Language switch updates visible banner copy
  setLang('zh');
  assert.equal(elements['helper-startup-banner-text'].textContent, translations.zh.helper_startup_failed);
  setLang('en');
  assert.equal(elements['helper-startup-banner-text'].textContent, translations.en.helper_startup_failed);

  // Clicking help opens dialog with LNA guide expanded
  await elements['helper-startup-help'].trigger('click');
  assert.equal(dialog.open, true);
  assert.equal(lnaGuide.hidden, false);
  assert.equal(lnaGuide.open, true);

  // Normal dialog open resets LNA guide when error is not lna_blocked_or_not_running
  dialog.close();
  helperUI.openDialog();
  assert.equal(lnaGuide.open, false);

  // Clicking dismiss hides banner
  await elements['helper-startup-dismiss'].trigger('click');
  assert.equal(elements['helper-startup-banner'].hidden, true);

  // Show again and test retry failure -> retry success auto-hides banner
  banner.show();
  assert.equal(elements['helper-startup-banner'].hidden, false);
  await elements['helper-startup-retry'].trigger('click');
  assert.deepEqual(attemptedUrls, ['http://127.0.0.1:18795/local-api/pair/auto']);
  assert.equal(elements['helper-startup-banner'].hidden, false);

  shouldSucceed = true;
  await elements['helper-startup-retry'].trigger('click');
  assert.equal(client.isConnected(), true);
  assert.equal(elements['helper-startup-banner'].hidden, true);
});

test('i18n defines all required bilingual startup, helper management, and welcome keys', () => {
  const requiredKeys = [
    'helper_watch_section_title',
    'helper_pick_watch',
    'helper_change_watch',
    'helper_watch_unset',
    'helper_cache_section_title',
    'helper_pick_cache',
    'helper_change_cache',
    'helper_cache_unset',
    'helper_cache_unset_hint',
    'helper_clear_cache',
    'helper_clearing_cache',
    'helper_cache_err_read',
    'helper_cache_err_clear',
    'helper_startup_failed',
    'helper_startup_retry',
    'helper_startup_help',
    'welcome_helper_copy',
    'welcome_helper_cta',
  ];
  for (const key of requiredKeys) {
    assert.ok(translations.en[key]?.trim(), `missing en translation for ${key}`);
    assert.ok(translations.zh[key]?.trim(), `missing zh translation for ${key}`);
  }
});

test('app.js, style.css, and workspace-raster.css wire welcome cleanup, helper startup recovery, and scoped raster styles', async () => {
  const [appJs, styleCss, rasterCss] = await Promise.all([
    readFile(new URL('../app.js', import.meta.url), 'utf8'),
    readFile(new URL('../style.css', import.meta.url), 'utf8'),
    readFile(new URL('../workspace-raster.css', import.meta.url), 'utf8'),
  ]);

  assert.match(appJs, /explicitDesktopLaunch\s*=\s*Boolean\(launchLink\.origin\s*\|\|\s*launchLink\.recordingId\)/);
  assert.match(appJs, /helperStartupBanner\.show\(\)/);
  assert.match(appJs, /welcome-helper-btn/);
  assert.match(appJs, /local-helper-toggle/);

  assert.match(styleCss, /#review-page\[data-empty="true"\]\s+\.workspace\s*\{\s*display:\s*none;/);
  for (const cls of [
    '.welcome-helper-strip',
    '.helper-startup-banner',
    '.helper-manage-section',
    '.helper-manage-row',
    '.helper-manage-copy',
    '.helper-cache-result',
  ]) {
    assert.ok(styleCss.includes(cls), `style.css missing ${cls}`);
    assert.ok(rasterCss.includes(`html[data-ui="raster"] ${cls}`), `workspace-raster.css missing scoped ${cls}`);
  }
  assert.match(rasterCss, /html\[data-ui="raster"\]\s+#local-helper-dialog/);
});

test('landing.html and landing.js resolve platform-matched v0.7.2 helper installer URL and bilingual labels', async () => {
  const [landingHtml, landingJs] = await Promise.all([
    readFile(new URL('../landing.html', import.meta.url), 'utf8'),
    readFile(new URL('../landing.js', import.meta.url), 'utf8'),
  ]);

  assert.match(landingHtml, /id="landing-download-helper"[\s\S]*?data-i18n="download_helper_short"/);

  for (const platform of ['MacIntel', 'Win32']) {
    const downloadLink = {
      href: '',
      title: '',
      textContent: '下载桌面助手 ↗',
      getAttribute: (name) => (name === 'data-i18n' ? 'download_helper_short' : null),
    };
    let langClickHandler = null;
    const langToggle = {
      textContent: 'EN',
      addEventListener(type, fn) {
        if (type === 'click') langClickHandler = fn;
      },
    };
    const sandbox = {
      navigator: { platform },
      performance: { now: () => 0 },
      requestAnimationFrame: () => 0,
      CustomEvent: class CustomEvent {
        constructor(type, init) {
          this.type = type;
          this.detail = init?.detail;
        }
      },
      window: {
        scrollY: 0,
        devicePixelRatio: 1,
        addEventListener() {},
        dispatchEvent() {},
      },
      document: {
        documentElement: { lang: 'zh-CN', classList: { contains: () => false } },
        getElementById: (id) => ({
          'landing-download-helper': downloadLink,
          'lang-toggle': langToggle,
        })[id] || null,
        querySelectorAll: (selector) => (selector === '[data-i18n]' ? [downloadLink] : []),
      },
    };
    vm.runInNewContext(landingJs, sandbox);

    const expected = helperDownload(platform);
    assert.equal(downloadLink.href, expected.url);
    if (platform === 'MacIntel') {
      assert.match(downloadLink.href, /local-helper-v0\.7\.2\/Apex-Local-Helper-macOS-arm64\.zip$/);
      assert.match(downloadLink.title, /Mac/);
    } else {
      assert.match(downloadLink.href, /local-helper-v0\.7\.2\/Apex-Local-Helper-Windows-x64\.exe$/);
      assert.match(downloadLink.title, /Windows/);
    }

    // Switch zh -> en and verify text & title update
    langClickHandler();
    assert.equal(downloadLink.textContent, 'Download Desktop Helper ↗');
    assert.match(downloadLink.title, platform === 'MacIntel' ? /Download.*Mac/ : /Download.*Windows/);

    // Switch en -> zh and verify text & title update
    langClickHandler();
    assert.equal(downloadLink.textContent, '下载桌面助手 ↗');
    assert.match(downloadLink.title, platform === 'MacIntel' ? /下载.*Mac/ : /下载.*Windows/);
  }
});
