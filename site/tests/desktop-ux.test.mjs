import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {bindDesktopMenus} from '../desktop-menus.mjs';
import {createDesktopEntry} from '../desktop-entry.mjs';
import {connectDesktopSharing, resolveDirectUploadTarget} from '../desktop-sharing.mjs';
import {mountRecordingWorkspace, resolveWorkspaceMessage} from '../recording-workspace.mjs';

const site = 'https://review.fpslocalcut.top';
const local = 'http://127.0.0.1:18811';
const roomId = 'MZ8-7WAF_8devgRE';

test('index.html promotes upload, separates brand/helper/theme controls, and adds shared DOM hooks', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');

  // Top-level upload button inside #desktop-actions right beside save, NOT inside #desktop-room-menu
  const actionsMatch = html.match(/<div id="desktop-actions"[\s\S]*?<\/div>\s*<div class="desktop-bar-tools">/);
  assert.ok(actionsMatch, 'expected #desktop-actions followed by .desktop-bar-tools');
  const actionsHtml = actionsMatch[0];
  assert.match(
    actionsHtml,
    /<button type="button" data-action="save" disabled>保存到本机<\/button>\s*<button type="button" data-action="upload" disabled>上传到房间<\/button>/,
  );
  const roomMenuMatch = html.match(/<div class="desktop-menu" id="desktop-room-menu"[\s\S]*?<\/div>\s*<\/div>\s*<\/div>/);
  assert.ok(roomMenuMatch, 'expected #desktop-room-menu');
  assert.doesNotMatch(roomMenuMatch[0], /data-action="upload"/);
  assert.match(roomMenuMatch[0], /<button type="button" id="desktop-upload-other" hidden>上传到其他房间…<\/button>/);

  // Separate brand link, explicit helper pill button, and theme toggle in .desktop-bar
  assert.match(html, /<a id="desktop-home" class="desktop-brand" href="landing\.html" title="返回主页">/);
  assert.match(html, /<button type="button" id="desktop-manage" title="桌面助手设置与缓存" aria-label="桌面助手">/);
  assert.match(html, /<button type="button" id="desktop-ui-toggle"/);

  // Preserve recording-first-use-smoke invariant: no button in #desktop-local with accessible name containing 缓存
  const desktopLocalMatch = html.match(/<section id="desktop-local"[\s\S]*?<\/section>/);
  assert.ok(desktopLocalMatch, 'expected #desktop-local section');
  const buttonMatches = [...desktopLocalMatch[0].matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)];
  for (const [, attrs, inner] of buttonMatches) {
    const ariaLabel = attrs.match(/aria-label="([^"]*)"/)?.[1];
    const accessibleName = ariaLabel ?? inner.replace(/<[^>]+>/g, '').trim();
    assert.doesNotMatch(accessibleName, /缓存/, `unexpected button named 缓存 in #desktop-local: ${accessibleName}`);
  }

  // Target dialog divider & preserved selectors
  assert.match(html, /id="desktop-create-room"[\s\S]*?或粘贴已有房间邀请[\s\S]*?id="desktop-target-identity"/);
  for (const id of [
    'desktop-target-dialog',
    'desktop-target-title',
    'desktop-create-room',
    'desktop-target-identity',
    'desktop-target-hint',
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `expected #${id}`);
  }

  // Shared DOM hooks for sibling worker site-startup
  for (const id of [
    'local-helper-watch-section',
    'local-helper-watch-dir',
    'local-helper-pick-watch',
    'local-helper-cache-section',
    'local-helper-cache-dir',
    'local-helper-pick-cache',
    'local-helper-cache-stats',
    'local-helper-clear-cache',
    'local-helper-cache-result',
    'helper-startup-banner',
    'helper-startup-banner-text',
    'helper-startup-retry',
    'helper-startup-help',
    'helper-startup-dismiss',
    'welcome-helper-strip',
    'welcome-helper-btn',
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `expected shared DOM hook #${id}`);
  }

  // Strict CSP & no internal theme codename in player-facing HTML
  assert.doesNotMatch(html, /\sstyle="/i);
  assert.doesNotMatch(html, /<style[\s>]/i);
  assert.doesNotMatch(html, /RASTER\/27/);
});

test('resolveDirectUploadTarget resolves verified live seat or inviteOnly binding and falls back otherwise', () => {
  const viewerA = {origin: local, basePath: '', roomId, member: 'm1', viewerId: 'v1', name: '小林'};
  const viewerB = {origin: local, basePath: '', roomId: 'OTHER_ROOM_99999', member: 'm2', viewerId: 'v2', name: '大明'};

  // Single live seat without room-identity proof requirement
  assert.deepEqual(
    resolveDirectUploadTarget({active: false, viewers: [viewerA]}, {secure: false}),
    {origin: local, basePath: '', roomId, name: '小林', viewerId: 'v1', member: 'm1', control: undefined},
  );

  // Single live seat WITH room-identity proof requirement
  const proof = v => (v.member === 'm1' ? 'ctrl-1' : undefined);
  assert.deepEqual(
    resolveDirectUploadTarget({active: false, viewers: [viewerA]}, {secure: true, proof}),
    {origin: local, basePath: '', roomId, name: '小林', viewerId: 'v1', member: 'm1', control: 'ctrl-1'},
  );
  // Missing proof when secure -> must open dialog
  assert.equal(
    resolveDirectUploadTarget({active: false, viewers: [viewerA]}, {secure: true, proof: () => undefined}),
    null,
  );

  // Multiple live seats without pinned source/member -> must open dialog
  assert.equal(
    resolveDirectUploadTarget({active: false, viewers: [viewerA, viewerB]}, {secure: false}),
    null,
  );
  // Multiple live seats WITH pinned source + member -> direct upload
  assert.deepEqual(
    resolveDirectUploadTarget(
      {active: false, viewers: [viewerA, viewerB]},
      {source: {origin: local, basePath: '', roomId}, member: 'm1', secure: true, proof},
    ),
    {origin: local, basePath: '', roomId, name: '小林', viewerId: 'v1', member: 'm1', control: 'ctrl-1'},
  );

  // Active inviteOnly binding (non-secure or verified owner)
  const inviteBinding = {active: true, generation: 4, origin: site, basePath: '', roomId, name: '小林', viewers: []};
  assert.deepEqual(
    resolveDirectUploadTarget(inviteBinding, {secure: false}),
    {origin: site, basePath: '', roomId, name: '小林', bindingGeneration: 4, control: undefined},
  );
  assert.deepEqual(
    resolveDirectUploadTarget(inviteBinding, {secure: true, proof: () => 'ctrl-bind'}),
    {origin: site, basePath: '', roomId, name: '小林', bindingGeneration: 4, control: 'ctrl-bind'},
  );
  // Foreign inviteOnly binding under secure mode -> must open dialog
  assert.equal(
    resolveDirectUploadTarget(inviteBinding, {secure: true, proof: () => undefined}),
    null,
  );

  // Unpaired / recentRooms-only / unsafe origin -> must open dialog
  assert.equal(resolveDirectUploadTarget({active: false, viewers: []}, {secure: false}), null);
  assert.equal(
    resolveDirectUploadTarget({active: false, viewers: [], recentRooms: [{origin: site, roomId, member: 'm1', name: '小林'}]}, {secure: false}),
    null,
  );
  assert.equal(
    resolveDirectUploadTarget({active: false, viewers: [{...viewerA, origin: 'javascript:alert(1)//'}]}, {secure: false}),
    null,
  );
});

function createMenuNode(id, parent = null) {
  const listeners = new Map();
  const children = [];
  const node = {
    id,
    hidden: false,
    disabled: false,
    attrs: {},
    parentElement: parent,
    children,
    focused: false,
    addEventListener(type, fn, opts) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
      opts?.signal?.addEventListener('abort', () => listeners.get(type)?.delete(fn), {once: true});
    },
    dispatch(type, event = {}) {
      event.target ??= node;
      event.preventDefault ??= () => { event.defaultPrevented = true; };
      for (const fn of [...(listeners.get(type) || [])]) fn(event);
    },
    getAttribute(name) { return node.attrs[name] ?? null; },
    setAttribute(name, val) { node.attrs[name] = String(val); },
    contains(target) {
      if (target === node) return true;
      return children.some(child => child.contains(target));
    },
    closest(selector) {
      if (selector.includes('button') && node.tagName === 'BUTTON') return node;
      if (selector.includes('a') && node.tagName === 'A') return node;
      return node.parentElement?.closest?.(selector) ?? null;
    },
    querySelector() {
      return children.find(child => child.tagName === 'BUTTON' && !child.disabled && !child.hidden) || null;
    },
    focus() { node.focused = true; },
  };
  if (parent) parent.children.push(node);
  return node;
}

test('bindDesktopMenus is strictly click/ArrowDown driven and never opens on hover', t => {
  const prevDoc = globalThis.document;
  const docListeners = new Map();
  const folderWrap = createMenuNode('folder-wrap');
  const folderBtn = Object.assign(createMenuNode('desktop-folder', folderWrap), {tagName: 'BUTTON'});
  const folderMenu = Object.assign(createMenuNode('desktop-folder-menu', folderWrap), {hidden: true});
  const folderItem = Object.assign(createMenuNode('desktop-folder-change', folderMenu), {tagName: 'BUTTON'});

  const roomWrap = createMenuNode('room-wrap');
  const roomBtn = Object.assign(createMenuNode('desktop-room-toggle', roomWrap), {tagName: 'BUTTON'});
  const roomMenu = Object.assign(createMenuNode('desktop-room-menu', roomWrap), {hidden: true});
  const copyBtn = Object.assign(createMenuNode('desktop-room-copy', roomMenu), {tagName: 'BUTTON'});
  const otherBtn = Object.assign(createMenuNode('desktop-upload-other', roomMenu), {tagName: 'BUTTON'});

  const outsideEl = createMenuNode('outside');
  folderBtn.setAttribute('aria-controls', 'desktop-folder-menu');
  folderBtn.setAttribute('aria-expanded', 'false');
  roomBtn.setAttribute('aria-controls', 'desktop-room-menu');
  roomBtn.setAttribute('aria-expanded', 'false');

  const byId = {
    'desktop-folder-menu': folderMenu,
    'desktop-room-menu': roomMenu,
  };
  const doc = {
    activeElement: null,
    getElementById: id => byId[id] || null,
    addEventListener(type, fn, opts) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
      opts?.signal?.addEventListener('abort', () => docListeners.get(type)?.delete(fn), {once: true});
    },
    dispatch(type, event = {}) {
      event.preventDefault ??= () => { event.defaultPrevented = true; };
      for (const fn of [...(docListeners.get(type) || [])]) fn(event);
    },
  };
  globalThis.document = doc;
  t.after(() => {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  });

  const close = bindDesktopMenus(folderBtn, roomBtn);

  // Hovering must NEVER open either menu
  folderBtn.dispatch('pointerenter', {pointerType: 'mouse', buttons: 0});
  roomBtn.dispatch('pointerenter', {pointerType: 'mouse', buttons: 0});
  assert.equal(folderMenu.hidden, true);
  assert.equal(roomMenu.hidden, true);
  assert.equal(folderBtn.getAttribute('aria-expanded'), 'false');

  // Click opens, second click toggles closed
  folderBtn.dispatch('click');
  assert.equal(folderMenu.hidden, false);
  assert.equal(folderBtn.getAttribute('aria-expanded'), 'true');
  folderBtn.dispatch('click');
  assert.equal(folderMenu.hidden, true);
  assert.equal(folderBtn.getAttribute('aria-expanded'), 'false');

  // ArrowDown opens and focuses first item
  folderItem.focused = false;
  folderBtn.dispatch('keydown', {key: 'ArrowDown'});
  assert.equal(folderMenu.hidden, false);
  assert.equal(folderItem.focused, true);

  // Escape closes
  doc.activeElement = folderItem;
  folderBtn.focused = false;
  doc.dispatch('keydown', {key: 'Escape'});
  assert.equal(folderMenu.hidden, true);
  assert.equal(folderBtn.focused, true);

  // Outside click closes
  roomBtn.dispatch('click');
  assert.equal(roomMenu.hidden, false);
  doc.dispatch('pointerdown', {target: outsideEl});
  assert.equal(roomMenu.hidden, true);

  // Copy button keeps menu open; command button closes menu
  roomBtn.dispatch('click');
  roomMenu.dispatch('click', {target: copyBtn});
  assert.equal(roomMenu.hidden, false);
  roomMenu.dispatch('click', {target: otherBtn});
  assert.equal(roomMenu.hidden, true);

  close();
});

test('connectDesktopSharing uploads directly when paired and opens dialog on forceDialog', async t => {
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  const prevOpt = globalThis.Option;

  const makeNode = (extra = {}) => {
    const listeners = new Map();
    return {
      hidden: false,
      disabled: false,
      readOnly: false,
      value: '',
      textContent: '',
      title: '',
      dataset: {},
      attributes: new Map(),
      setAttribute(k, v) { this.attributes.set(k, String(v)); },
      removeAttribute(k) { this.attributes.delete(k); if (k === 'href') delete this.href; },
      addEventListener(type, fn, opts) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
        opts?.signal?.addEventListener('abort', () => listeners.get(type)?.delete(fn), {once: true});
      },
      focus() {},
      select() {},
      setSelectionRange() {},
      ...extra,
    };
  };

  let showModalCalls = 0;
  const invite = makeNode();
  const nickname = makeNode();
  const hint = makeNode();
  const errorBox = makeNode();
  const submitBtn = makeNode();
  const createBtn = makeNode();
  const picker = makeNode({parentElement: {hidden: false}, options: [], selectedIndex: 0, replaceChildren(...a) { this.options = a; }});
  const form = makeNode({
    querySelector: sel => ({
      textarea: invite,
      input: nickname,
      '.desktop-target-hint': hint,
      '[role=alert]': errorBox,
      '[type=submit]': submitBtn,
      '#desktop-create-room': createBtn,
      '#desktop-target-identity': picker,
    }[sel]),
  });
  const dialog = makeNode({
    open: false,
    showModal() { showModalCalls += 1; this.open = true; },
    close() { this.open = false; },
    querySelector: sel => ({form, strong: makeNode(), '[type=button]': makeNode()}[sel]),
  });
  const uploadOther = makeNode({hidden: true});
  const elements = {
    'desktop-target-dialog': dialog,
    'desktop-room-toggle': makeNode(),
    'desktop-room-status': makeNode(),
    'desktop-binding-detail': makeNode(),
    'desktop-auto': makeNode(),
    'desktop-switch': makeNode(),
    'desktop-upload-other': uploadOther,
    'desktop-room': makeNode(),
    'desktop-room-copy': makeNode(),
    'desktop-identity': makeNode({options: [], selectedIndex: 0, replaceChildren(...a) { this.options = a; }}),
    'desktop-member': makeNode(),
  };

  globalThis.Option = class { constructor(text, value) { this.text = text; this.value = value; } };
  globalThis.document = {getElementById: id => elements[id] || null};
  globalThis.location = new URL('http://127.0.0.1:8793/');
  t.after(() => {
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
    if (prevLoc === undefined) delete globalThis.location; else globalThis.location = prevLoc;
    if (prevOpt === undefined) delete globalThis.Option; else globalThis.Option = prevOpt;
  });

  const viewer = {origin: local, basePath: '', roomId, member: 'm1', viewerId: 'v1', name: '小林'};
  const liveState = {active: false, viewers: [viewer]};
  const notices = [];
  const client = {
    getState: () => ({origin: 'http://127.0.0.1:18793', token: 'tok', capabilities: ['auto-upload']}),
    recordings: {
      staging: {deliveries: async () => ({jobs: [], saved: []})},
      autoUpload: {status: async () => liveState},
    },
  };
  const sharing = connectDesktopSharing({client, MB: {}, notice: msg => notices.push(msg), update() {}});
  t.after(() => sharing.dispose());
  await new Promise(r => setImmediate(r));

  // Paired to a single verified live seat -> #desktop-upload-other is visible
  assert.equal(uploadOther.hidden, false);

  // Direct upload should NOT open dialog and should emit status notice before clip validation
  await assert.rejects(
    () => sharing.upload({signal: new AbortController().signal, clips: []}),
    /请选择片段/,
  );
  assert.equal(showModalCalls, 0);
  assert.ok(notices.some(msg => msg.includes(roomId)), `expected status notice mentioning #${roomId}, got ${JSON.stringify(notices)}`);

  // Triggered via #desktop-upload-other (forceDialog: true) -> MUST open dialog
  const controller = new AbortController();
  const pending = sharing.upload({signal: controller.signal, clips: [], forceDialog: true});
  await new Promise(r => setImmediate(r));
  assert.equal(showModalCalls, 1);
  assert.equal(dialog.open, true);
  assert.equal(invite.value, '');
  controller.abort();
  await assert.rejects(() => pending, err => err?.name === 'AbortError');
});

test('desktop-entry wires #desktop-ui-toggle and #desktop-manage cleanly', async t => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;

  const makeEl = (id) => {
    const handlers = new Map();
    const el = {
      id,
      hidden: false,
      disabled: false,
      textContent: '',
      title: '',
      dataset: {},
      attrs: {},
      addEventListener(type, fn) {
        if (!handlers.has(type)) handlers.set(type, []);
        handlers.get(type).push(fn);
      },
      async click() {
        for (const fn of handlers.get('click') || []) await fn({target: el});
      },
      getAttribute(name) { return el.attrs[name] ?? null; },
      setAttribute(name, value) { el.attrs[name] = String(value); },
      replaceChildren() {},
      close() {},
    };
    return el;
  };
  const ids = [
    'desktop-folder-name', 'desktop-folder-status', 'desktop-folder-menu', 'desktop-room-toggle', 'desktop-room-menu',
    'desktop-local', 'desktop-folder', 'desktop-folder-toggle', 'desktop-folder-change',
    'desktop-manage', 'desktop-ui-toggle', 'desktop-actions', 'desktop-notice', 'desktop-workspace',
    'desktop-error', 'desktop-error-text', 'desktop-error-retry', 'desktop-error-fallback',
    'local-helper-dialog', 'local-helper-toggle', 'ui-mode-toggle',
  ];
  const elements = Object.fromEntries(ids.map(id => [id, makeEl(id)]));
  elements['desktop-folder'].setAttribute('aria-controls', 'desktop-folder-menu');
  elements['desktop-room-toggle'].setAttribute('aria-controls', 'desktop-room-menu');
  elements['ui-mode-toggle'].textContent = '新版界面';
  elements['ui-mode-toggle'].setAttribute('aria-pressed', 'false');

  const docEl = {dataset: {ui: 'classic'}};
  const winListeners = new Map();
  globalThis.document = {
    body: {dataset: {}},
    documentElement: docEl,
    getElementById: id => elements[id] || null,
  };
  globalThis.window = {
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    dispatchEvent(event) {
      for (const fn of winListeners.get(event.type) || []) fn(event);
    },
  };
  t.after(() => {
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
  });

  let helperToggleClicks = 0;
  elements['local-helper-toggle'].addEventListener('click', () => { helperToggleClicks += 1; });
  elements['ui-mode-toggle'].addEventListener('click', () => {
    const next = docEl.dataset.ui === 'raster' ? 'classic' : 'raster';
    docEl.dataset.ui = next;
    elements['ui-mode-toggle'].textContent = next === 'raster' ? '经典版' : '新版界面';
    elements['ui-mode-toggle'].setAttribute('aria-pressed', String(next === 'raster'));
    globalThis.window.dispatchEvent({type: 'workspace-ui-change', detail: {mode: next}});
  });

  let state = {status: 'disconnected', origin: 'http://127.0.0.1:18794', token: '', capabilities: []};
  const subscribers = new Set();
  let mountOpts;
  const picked = [];
  let disconnected = 0;
  const client = {
    getState: () => state,
    subscribe: fn => { subscribers.add(fn); return () => subscribers.delete(fn); },
    isConnected: () => state.status === 'connected',
    hasPreviousConnection: () => false,
    autoConnect: async () => state,
    connect: async () => state,
    disconnect: () => { disconnected += 1; },
    pickDirectory: async scope => { picked.push(scope); },
    recordings: {pause: async () => {}, resume: async () => {}},
  };

  createDesktopEntry({
    client,
    MB: {},
    locationObj: {search: ''},
    onOpen() {},
    onClose() {},
    loadSharing: async () => null,
    loadWorkspace: async () => ({
      mountRecordingWorkspace(opts) {
        mountOpts = opts;
        return {dispose() {}, currentReview: () => null, setDeliveries() {}};
      },
    }),
  });

  assert.equal(elements['desktop-ui-toggle'].textContent, '新版界面');
  assert.equal(elements['desktop-ui-toggle'].getAttribute('aria-pressed'), 'false');

  await elements['desktop-ui-toggle'].click();
  assert.equal(docEl.dataset.ui, 'raster');
  assert.equal(elements['desktop-ui-toggle'].textContent, '经典版');
  assert.equal(elements['desktop-ui-toggle'].getAttribute('aria-pressed'), 'true');

  await elements['desktop-ui-toggle'].click();
  assert.equal(docEl.dataset.ui, 'classic');
  assert.equal(elements['desktop-ui-toggle'].textContent, '新版界面');

  await elements['desktop-manage'].click();
  assert.equal(helperToggleClicks, 1);

  state = {status: 'connected', origin: 'http://127.0.0.1:18794', token: 't1', capabilities: ['recording-watch']};
  for (const fn of subscribers) fn(state);
  await new Promise(r => setTimeout(r, 0));

  await mountOpts.onPickFolder();
  assert.deepEqual(picked, ['watch']);
  mountOpts.onDisconnect();
  assert.equal(disconnected, 1);
});

test('resolveWorkspaceMessage returns actionable states for cold-start, empty, pick, analyzing, failed, and disconnected', () => {
  // No watch folder
  const noFolder = resolveWorkspaceMessage({enabled: false, folder: '', jobs: []}, null);
  assert.equal(noFolder.kind, 'no-folder');
  assert.equal(noFolder.actionLabel, '选择录像监听目录');
  assert.equal(noFolder.actionPrimary, true);
  assert.equal(noFolder.actionType, 'pick-folder');

  // Empty folder
  const empty = resolveWorkspaceMessage({enabled: true, available: true, folder: 'Captures', jobs: []}, null);
  assert.equal(empty.kind, 'empty-folder');
  assert.match(empty.title, /等待新录像/);
  assert.equal(empty.actionLabel, '更换监听目录');
  assert.equal(empty.actionType, 'pick-folder');

  // Folder has recordings, none opened
  const pick = resolveWorkspaceMessage({enabled: true, available: true, folder: 'Captures', jobs: [{id: 'j1', status: 'unanalyzed'}]}, null);
  assert.equal(pick.kind, 'pick-recording');
  assert.match(pick.desc, /左侧/);

  // Analyzing with clamped progress
  const analyzing = resolveWorkspaceMessage(
    {enabled: true, available: true, folder: 'Captures', jobs: [{id: 'j1', name: 'Match01.mp4', status: 'analyzing', percent: 47}]},
    {id: 'j1', name: 'Match01.mp4', status: 'analyzing', percent: 47},
  );
  assert.equal(analyzing.kind, 'analyzing');
  assert.equal(analyzing.title, 'Match01.mp4');
  assert.equal(analyzing.progress, 47);
  assert.equal(analyzing.progressLabel, '分析中 47%');
  assert.match(analyzing.hint, /切换/);

  // Failed
  const failed = resolveWorkspaceMessage(
    {enabled: true, available: true, folder: 'Captures', jobs: [{id: 'j1', name: 'Match01.mp4', status: 'failed', error: '解码失败'}]},
    {id: 'j1', name: 'Match01.mp4', status: 'failed', error: '解码失败'},
  );
  assert.equal(failed.kind, 'failed');
  assert.equal(failed.desc, '解码失败');
  assert.equal(failed.actionLabel, '重新分析');
  assert.equal(failed.actionType, 'retry');

  // Disconnected
  const disconnected = resolveWorkspaceMessage({enabled: true, folder: 'Captures', jobs: []}, null, {disconnected: true});
  assert.equal(disconnected.kind, 'disconnected');
  assert.equal(disconnected.actionLabel, '返回浏览器模式');
  assert.equal(disconnected.actionType, 'disconnect');
});

test('mountRecordingWorkspace renders interactive state cards and updates analyzing progress in place', async t => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;

  class FakeElement {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.className = '';
      this.dataset = {};
      this.style = {};
      this.attrs = {};
      this.children = [];
      this.hidden = false;
      this.disabled = false;
      this._text = '';
      this.onclick = null;
      this.parentElement = null;
    }
    get textContent() {
      if (this.children.length) return this.children.map(c => c.textContent).join('');
      return this._text;
    }
    set textContent(v) {
      this._text = String(v);
      this.children = [];
    }
    get firstElementChild() { return this.children[0] || null; }
    get classList() {
      const self = this;
      return {
        contains: name => self.className.split(/\s+/).includes(name),
        toggle(name, force) {
          const set = new Set(self.className.split(/\s+/).filter(Boolean));
          if (force) set.add(name); else set.delete(name);
          self.className = [...set].join(' ');
        },
      };
    }
    setAttribute(name, val) { this.attrs[name] = String(val); }
    getAttribute(name) { return this.attrs[name] ?? null; }
    append(...nodes) {
      for (const n of nodes) {
        n.parentElement = this;
        this.children.push(n);
      }
    }
    replaceChildren(...nodes) {
      this.children = [];
      this._text = '';
      this.append(...nodes);
    }
    remove() { this.parentElement = null; }
    set innerHTML(html) {
      // Minimal parser for the shell and task row templates used by mountRecordingWorkspace
      this.children = [];
      if (html.includes('rw-sidebar')) {
        const sidebar = new FakeElement('div'); sidebar.className = 'rw-sidebar';
        const sHead = new FakeElement('div'); sHead.className = 'rw-sidebar-head';
        const sTitle = new FakeElement('strong'); sTitle.textContent = '任务栏';
        const sCount = new FakeElement('span'); sCount.textContent = '0';
        sHead.append(sTitle, sCount);
        const list = new FakeElement('div'); list.className = 'rw-list';
        const cleanup = new FakeElement('div'); cleanup.className = 'rw-cleanup'; cleanup.hidden = true;
        cleanup.append(new FakeElement('p'), new FakeElement('button'));
        sidebar.append(sHead, list, cleanup);

        const panel = new FakeElement('div'); panel.className = 'rw-panel';
        const head = new FakeElement('div'); head.className = 'rw-head'; head.hidden = true;
        const hStrong = new FakeElement('strong');
        const hPhase = new FakeElement('span'); hPhase.className = 'rw-phase';
        const hDur = new FakeElement('span'); hDur.className = 'rw-duration';
        head.append(hStrong, hPhase, hDur);
        const content = new FakeElement('div'); content.className = 'rw-content';
        const msg = new FakeElement('div'); msg.className = 'rw-message'; msg.textContent = '正在读取录像';
        panel.append(head, content, msg);
        this.append(sidebar, panel);
      } else if (html.includes('rw-open')) {
        const openBtn = new FakeElement('button'); openBtn.className = 'rw-open';
        const strong = new FakeElement('strong');
        const len = new FakeElement('span'); len.className = 'rw-length';
        const st = new FakeElement('span'); st.className = 'rw-status';
        openBtn.append(strong, len, st);
        const retry = new FakeElement('button'); retry.className = 'rw-retry'; retry.hidden = true;
        const prog = new FakeElement('div'); prog.className = 'rw-progress';
        this.append(openBtn, retry, prog);
      }
    }
    matches(sel) {
      if (sel.startsWith('#')) return this.id === sel.slice(1);
      if (sel.startsWith('.')) return this.classList.contains(sel.slice(1));
      if (sel.startsWith('[data-action="')) return this.dataset.action === sel.slice(14, -2);
      return this.tagName.toLowerCase() === sel.toLowerCase();
    }
    querySelector(selector) {
      const parts = selector.trim().split(/\s+/);
      const findOne = (node, idx) => {
        for (const child of node.children) {
          if (child.matches(parts[idx])) {
            if (idx === parts.length - 1) return child;
            const deeper = findOne(child, idx + 1);
            if (deeper) return deeper;
          }
          const nested = findOne(child, idx);
          if (nested) return nested;
        }
        return null;
      };
      return findOne(this, 0);
    }
  }

  let ws;
  globalThis.document = {createElement: tag => new FakeElement(tag)};
  globalThis.window = {addEventListener() {}, removeEventListener() {}};
  t.after(() => {
    ws?.dispose();
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
  });

  const root = new FakeElement('div');
  const actions = new FakeElement('div');
  const saveBtn = new FakeElement('button'); saveBtn.dataset.action = 'save';
  const uploadBtn = new FakeElement('button'); uploadBtn.dataset.action = 'upload';
  const uploadOtherBtn = new FakeElement('button'); uploadOtherBtn.id = 'desktop-upload-other';
  actions.append(saveBtn, uploadBtn, uploadOtherBtn);

  let emitSnapshot, emitError;
  const calls = [];
  const client = {
    getState: () => ({scopes: {}}),
    pickDirectory: async scope => { calls.push('pick:' + scope); },
    disconnect: () => { calls.push('disconnect'); },
    recordings: {
      subscribe(onSnap, onErr) { emitSnapshot = onSnap; emitError = onErr; return () => {}; },
      retry: async (id, rev) => { calls.push(`retry:${id}:${rev}`); },
      analyze: async (id, rev) => { calls.push(`analyze:${id}:${rev}`); },
      file: () => ({size: 0}),
    },
  };

  ws = mountRecordingWorkspace({root, actions, client, MB: {}, onUpload: async () => {}});

  const msg = root.querySelector('.rw-message');
  assert.equal(msg.textContent, '正在读取录像');

  // 1. Unset watch folder -> primary button triggers pickDirectory('watch')
  emitSnapshot({enabled: false, folder: '', available: true, watchRevision: 1, jobs: []});
  assert.match(msg.textContent, /选择录像监听目录/);
  const pickBtn = msg.querySelector('.rw-card-action');
  assert.equal(pickBtn.textContent, '选择录像监听目录');
  await pickBtn.onclick();
  assert.deepEqual(calls, ['pick:watch']);

  // 2. Empty folder -> 更换监听目录
  emitSnapshot({enabled: true, folder: 'OBS', available: true, watchRevision: 2, jobs: []});
  assert.equal(msg.querySelector('.rw-card').dataset.kind, 'empty-folder');
  assert.equal(msg.querySelector('.rw-card-action').textContent, '更换监听目录');

  // 3. Analyzing -> visual progress bar updated in place
  const job = {id: 'a1'.repeat(16), name: 'Rank01.mp4', status: 'analyzing', percent: 35};
  emitSnapshot({enabled: true, folder: 'OBS', available: true, watchRevision: 2, jobs: [job]});
  const card = msg.querySelector('.rw-card');
  assert.equal(card.dataset.kind, 'analyzing');
  assert.equal(card.querySelector('.rw-card-title').textContent, 'Rank01.mp4');
  assert.equal(card.querySelector('.rw-card-progress').getAttribute('aria-valuenow'), '35');
  assert.equal(card.querySelector('.rw-card-progress-fill').style.width, '35%');
  assert.equal(card.querySelector('.rw-card-progress-label').textContent, '分析中 35%');

  emitSnapshot({enabled: true, folder: 'OBS', available: true, watchRevision: 2, jobs: [{...job, percent: 72}]});
  assert.equal(msg.querySelector('.rw-card'), card, 'analyzing card should update in place');
  assert.equal(card.querySelector('.rw-card-progress-fill').style.width, '72%');
  assert.equal(card.querySelector('.rw-card-progress-label').textContent, '分析中 72%');

  // 4. Failed -> error message + 重新分析 button triggers recordings.retry
  emitSnapshot({enabled: true, folder: 'OBS', available: true, watchRevision: 2, jobs: [{...job, status: 'failed', error: '模型异常'}]});
  assert.equal(msg.querySelector('.rw-card').dataset.kind, 'failed');
  assert.equal(msg.querySelector('.rw-card-desc').textContent, '模型异常');
  const retryBtn = msg.querySelector('.rw-card-action');
  assert.equal(retryBtn.textContent, '重新分析');
  retryBtn.onclick();
  await new Promise(r => setImmediate(r));
  assert.equal(calls.at(-1), `retry:${job.id}:2`);

  // 5. Disconnected -> 返回浏览器模式 triggers client.disconnect
  emitError(new Error('closed'));
  assert.equal(msg.querySelector('.rw-card').dataset.kind, 'disconnected');
  const disconnectBtn = msg.querySelector('.rw-card-action');
  assert.equal(disconnectBtn.textContent, '返回浏览器模式');
  disconnectBtn.onclick();
  assert.equal(calls.at(-1), 'disconnect');
});

test('desktop-entry.css and recording-workspace.css fix dialog hierarchy and provide complete raster dark theme', async () => {
  const entryCss = await readFile(new URL('../desktop-entry.css', import.meta.url), 'utf8');
  const workspaceCss = await readFile(new URL('../recording-workspace.css', import.meta.url), 'utf8');

  // Top-level upload button styled as primary blue action
  assert.match(entryCss, /#desktop-actions\s*>\s*\[data-action="upload"\]:enabled[\s\S]*?--rw-blue/);

  // Neutral target hint surface & explicit blue focus ring
  assert.match(entryCss, /\.desktop-target-hint\s*\{[\s\S]*?background:\s*var\(--surface-low\)/);
  assert.match(entryCss, /\.desktop-target-hint\s*\{[\s\S]*?border:\s*1px solid var\(--border\)/);
  assert.match(entryCss, /\.desktop-target-hint\s*\{[\s\S]*?color:\s*var\(--muted\)/);
  assert.match(entryCss, /#desktop-target-dialog\s*:is\(input,\s*textarea,\s*select\):focus[\s\S]*?outline:\s*2px solid var\(--rw-blue/);

  // Unified dialog submit radius (not 20px pill)
  assert.doesNotMatch(workspaceCss, /#desktop-target-dialog\s+button\[type="submit"\][^{]*\{[^}]*border-radius:\s*20px/);

  // Complete html[data-ui="raster"] coverage in desktop-entry.css
  for (const selector of ['#desktop-local', '.desktop-bar', '.desktop-menu', '#desktop-target-dialog']) {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(entryCss, new RegExp(`html\\[data-ui="raster"\\][^{]*${escaped}`), `missing raster rule for ${selector}`);
  }

  // Complete html[data-ui="raster"] coverage in recording-workspace.css
  for (const selector of [
    '.recording-workspace',
    '.rw-sidebar',
    '.rw-task',
    '.rw-task strong',
    '.rw-panel',
    '.rw-head',
    '.rw-axis',
    '.rw-toolbar',
    '.rw-zoom button',
    '.rw-rail',
    '.rw-cleanup',
    '.rw-message',
  ]) {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(workspaceCss, new RegExp(`html\\[data-ui="raster"\\][^{]*${escaped}`), `missing raster rule for ${selector}`);
  }
});
