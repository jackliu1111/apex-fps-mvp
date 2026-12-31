import test from 'node:test';
import assert from 'node:assert/strict';
import { getLang, onLanguageChange, setLang, t } from '../i18n.js';
import { createLocalHelperClient, helperDownload } from '../local-helper-client.mjs';
import { mountLocalHelperUI } from '../local-helper-ui.mjs';

test('a 0.6 user can see the 0.7 update in either language without reconnecting', async context => {
  const initialLanguage = getLang();
  const previousDocument = globalThis.document;
  const download = {dataset: {i18n: 'helper_download_link'}};
  const intro = {dataset: {i18n: 'helper_dialog_intro'}};
  const dialog = {
    addEventListener() {},
    querySelector: selector => ({'.helper-download-link': download, '.helper-intro': intro})[selector],
  };
  const elements = {
    'local-helper-dialog': dialog,
    'local-helper-toggle': {dataset: {}, addEventListener() {}},
    'local-helper-state-badge': {dataset: {}},
  };
  globalThis.document = {
    getElementById: id => elements[id],
    documentElement: {},
    querySelectorAll: selector => selector === '[data-i18n]' ? [download, intro] : [],
  };
  let unsubscribe;
  context.after(() => {
    unsubscribe?.();
    setLang(initialLanguage);
    if (previousDocument) globalThis.document = previousDocument;
    else delete globalThis.document;
  });

  let version = '0.6.0';
  let attempts = 0;
  const client = createLocalHelperClient({
    storage: null,
    fetchImpl: async () => {
      attempts++;
      return Response.json({ok: true, authenticated: true, token: 'paired', version, capabilities: ['offline-cut']});
    },
  });
  setLang('en');
  mountLocalHelperUI({client, t, onLanguageChange(fn) { unsubscribe = onLanguageChange(fn); }});
  assert.equal(attempts, 0);
  assert.equal(download.href, helperDownload().url);
  assert.match(download.href, /local-helper-v0\.7\.2\//);
  await client.autoConnect();
  assert.equal(download.hidden, false);
  assert.match(download.textContent, /Download.*0\.7\.2/);
  assert.equal(intro.hidden, false);
  assert.match(intro.textContent, /choose clips.*save or upload/i);
  setLang('zh');
  assert.match(download.textContent, /下载.*0\.7\.2/);
  assert.match(intro.textContent, /停录.*选片.*保存或上传/);
  assert.match(elements['local-helper-state-badge'].textContent, /已连接.*0\.6\.0/);
  setLang('en');
  assert.match(download.textContent, /Download.*0\.7\.2/);
  assert.match(intro.textContent, /choose clips.*save or upload/i);
  assert.equal(attempts, 1);

  client.disconnect();
  assert.equal(download.textContent, t(download.dataset.i18n));
  assert.equal(intro.textContent, t(intro.dataset.i18n));
  for (version of ['0.6.1', '0.6.10']) {
    await client.autoConnect();
    assert.equal(download.hidden, false);
    assert.equal(intro.hidden, false);
  }
  for (version of ['0.7.0', '0.7.1', '0.7.2', '', 'dev']) {
    await client.autoConnect();
    assert.equal(download.hidden, true);
    assert.equal(intro.hidden, true);
  }
});
