import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  LIBRARY_SIDEBAR_COLLAPSED_KEY,
  NARROW_WORKSPACE_BREAKPOINT_PX,
  loadSidebarCollapsed,
  saveSidebarCollapsed,
  isNarrowWorkspaceViewport,
  createWorkspaceUxController,
  isEditableShortcutTarget,
  resolveRecordingShortcutTarget,
  resolveDrawerEscape,
  canAcceptWorkspaceDrop,
  resolveReviewToolbarState,
} from '../../../site/split-workspace-controller.mjs';
import { createSelectionTimeline, syncReviewToolbarEmptyState } from '../../../site/selection-timeline.mjs';
import { projectRecordingLibrary } from '../../../site/recording-library-projection.mjs';
import { createRecordingLibraryView } from '../../../site/recording-library-view.mjs';
import { createReviewWorkspace } from '../../../site/review-workspace.mjs';
import { mountSplitWorkspacePreview } from '../../../site/split-workspace-preview.mjs';
import { translations } from '../../../site/i18n.js';

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(key) { return map.has(key) ? map.get(key) : null; },
    setItem(key, value) { map.set(key, String(value)); },
    removeItem(key) { map.delete(key); },
    _map: map,
  };
}

test('sidebar collapse preference defaults to expanded, persists across reloads, and handles unavailable storage safely', () => {
  assert.equal(LIBRARY_SIDEBAR_COLLAPSED_KEY, 'apex_local_cut_library_collapsed');
  assert.equal(NARROW_WORKSPACE_BREAKPOINT_PX, 900);

  const storage = createMemoryStorage();
  assert.equal(loadSidebarCollapsed(storage), false, 'Desktop sidebar must be expanded by default');

  assert.equal(saveSidebarCollapsed(true, storage), true);
  assert.equal(storage.getItem(LIBRARY_SIDEBAR_COLLAPSED_KEY), '1');
  assert.equal(loadSidebarCollapsed(storage), true, 'Reload must remember collapsed choice');

  assert.equal(saveSidebarCollapsed(false, storage), true);
  assert.equal(storage.getItem(LIBRARY_SIDEBAR_COLLAPSED_KEY), '0');
  assert.equal(loadSidebarCollapsed(storage), false, 'Reload must remember expanded choice');

  // Legacy/truthy string compatibility & invalid value fallback
  assert.equal(loadSidebarCollapsed(createMemoryStorage({ [LIBRARY_SIDEBAR_COLLAPSED_KEY]: 'true' })), true);
  assert.equal(loadSidebarCollapsed(createMemoryStorage({ [LIBRARY_SIDEBAR_COLLAPSED_KEY]: 'bogus' })), false);

  // Failing storage (e.g. private browsing quota/security errors) must never throw
  const brokenStorage = {
    getItem() { throw new Error('SecurityError'); },
    setItem() { throw new Error('QuotaExceededError'); },
  };
  assert.equal(loadSidebarCollapsed(brokenStorage), false);
  assert.equal(saveSidebarCollapsed(true, brokenStorage), false);
  assert.equal(loadSidebarCollapsed(null), false);

  // Breakpoint check (<= 900px is narrow drawer mode)
  assert.equal(isNarrowWorkspaceViewport(1440), false);
  assert.equal(isNarrowWorkspaceViewport(901), false);
  assert.equal(isNarrowWorkspaceViewport(900), true);
  assert.equal(isNarrowWorkspaceViewport(768), true);
  assert.equal(isNarrowWorkspaceViewport(390), true);
});

test('createWorkspaceUxController manages collapse persistence, narrow drawer auto-close, new badges, and import-without-switching rules', () => {
  const storage = createMemoryStorage();
  const changes = [];
  const ux = createWorkspaceUxController({
    storage,
    onChange(snap) { changes.push(snap); },
  });

  assert.equal(ux.snapshot().sidebarCollapsed, false);
  assert.equal(ux.snapshot().drawerOpen, false);
  assert.equal(ux.snapshot().newCount, 0);

  // Toggle collapse persists to storage and survives reload in a fresh controller
  assert.equal(ux.toggleSidebarCollapsed(), true);
  assert.equal(ux.snapshot().sidebarCollapsed, true);
  const reloaded = createWorkspaceUxController({ storage });
  assert.equal(reloaded.snapshot().sidebarCollapsed, true);

  // Narrow drawer opens, toggles, and closes on recording selection, resize > 900, or leaving split
  ux.openDrawer();
  assert.equal(ux.snapshot().drawerOpen, true);
  ux.onRecordingOpened('src-1');
  assert.equal(ux.snapshot().drawerOpen, false, 'Selecting a recording must auto-close narrow drawer');

  ux.toggleDrawer();
  assert.equal(ux.snapshot().drawerOpen, true);
  ux.handleViewportResize(768);
  assert.equal(ux.snapshot().drawerOpen, true, 'Drawer stays open on narrow viewport resize');
  ux.handleViewportResize(1024);
  assert.equal(ux.snapshot().drawerOpen, false, 'Drawer auto-closes when viewport widens past 900px');

  ux.openDrawer();
  ux.handleLayoutChange('exports');
  assert.equal(ux.snapshot().drawerOpen, false, 'Drawer auto-closes when leaving split clipping layout');

  // Empty library import: 1st recording auto-selected & NOT marked new; extra files marked new
  const emptyOutcome = ux.recordAddedRecordings({
    wasEmpty: true,
    addedIds: ['src-a', 'src-b'],
    activeSourceId: null,
  });
  assert.equal(emptyOutcome.shouldSwitch, true);
  assert.equal(emptyOutcome.nextActiveSourceId, 'src-a');
  assert.equal(ux.isRecordingNew('src-a'), false, 'Auto-selected first recording must not keep New badge');
  assert.equal(ux.isRecordingNew('src-b'), true, 'Secondary recording dropped together receives New badge');
  assert.equal(ux.snapshot().newCount, 1);

  // Non-empty library drop/import: MUST NOT switch active recording, marks newly added recordings as New
  const nonEmptyOutcome = ux.recordAddedRecordings({
    wasEmpty: false,
    addedIds: ['src-c', 'src-d'],
    activeSourceId: 'src-a',
  });
  assert.equal(nonEmptyOutcome.shouldSwitch, false);
  assert.equal(nonEmptyOutcome.nextActiveSourceId, 'src-a');
  assert.equal(ux.isRecordingNew('src-c'), true);
  assert.equal(ux.isRecordingNew('src-d'), true);
  assert.deepEqual(ux.getNewRecordingIds().sort(), ['src-b', 'src-c', 'src-d']);

  // Opening a recording clears its New badge
  ux.onRecordingOpened('src-c');
  assert.equal(ux.isRecordingNew('src-c'), false);
  assert.deepEqual(ux.getNewRecordingIds().sort(), ['src-b', 'src-d']);

  // Runtime -> source ID promotion preserves New badge for non-active, clears if active
  ux.markRecordingNew('runtime:rec-9', { activeSourceId: 'src-c' });
  assert.equal(ux.isRecordingNew('runtime:rec-9'), true);
  ux.promoteRecordingNew('runtime:rec-9', 'src-9', { activeSourceId: 'src-c' });
  assert.equal(ux.isRecordingNew('runtime:rec-9'), false);
  assert.equal(ux.isRecordingNew('src-9'), true);

  ux.markRecordingNew('runtime:rec-10', { activeSourceId: 'src-c' });
  ux.promoteRecordingNew('runtime:rec-10', 'src-c', { activeSourceId: 'src-c' });
  assert.equal(ux.isRecordingNew('src-c'), false);

  // Explicit mark/clear hooks (used by #61/#62)
  assert.equal(ux.markRecordingNew('src-c', { activeSourceId: 'src-c' }), false, 'Active recording is not marked new by default');
  assert.equal(ux.markRecordingNew('src-e', { activeSourceId: 'src-c' }), true);
  assert.equal(ux.isRecordingNew('src-e'), true);
  assert.equal(ux.clearRecordingNew('src-e'), true);
  assert.equal(ux.isRecordingNew('src-e'), false);

  // Pruning stale IDs
  ux.pruneNewIds(['src-b', 'src-9']);
  assert.deepEqual(ux.getNewRecordingIds().sort(), ['src-9', 'src-b']);
  assert.ok(changes.length > 0);
});

test('Alt+ArrowUp / Alt+ArrowDown navigates sidebar recordings cleanly, respects editable/dialog/layout guards, and handles Escape drawer close', () => {
  const items = [
    { id: 'rec-newest' },
    { id: 'rec-middle' },
    { id: 'rec-oldest' },
  ];

  // Alt+ArrowDown steps down (to older recording); Alt+ArrowUp steps up (to newer recording)
  assert.deepEqual(
    resolveRecordingShortcutTarget({
      event: { key: 'ArrowDown', altKey: true, ctrlKey: false, metaKey: false, shiftKey: false },
      items,
      activeSourceId: 'rec-newest',
      layout: 'split',
    }),
    { handled: true, direction: 1, targetId: 'rec-middle' },
  );
  assert.deepEqual(
    resolveRecordingShortcutTarget({
      event: { key: 'ArrowDown', altKey: true },
      items,
      activeSourceId: 'rec-middle',
      layout: 'split',
    }),
    { handled: true, direction: 1, targetId: 'rec-oldest' },
  );
  assert.deepEqual(
    resolveRecordingShortcutTarget({
      event: { key: 'ArrowUp', altKey: true },
      items,
      activeSourceId: 'rec-oldest',
      layout: 'split',
    }),
    { handled: true, direction: -1, targetId: 'rec-middle' },
  );

  // Clamps cleanly at top and bottom boundaries without wrapping
  assert.deepEqual(
    resolveRecordingShortcutTarget({
      event: { key: 'ArrowUp', altKey: true },
      items,
      activeSourceId: 'rec-newest',
      layout: 'split',
    }),
    { handled: true, direction: -1, targetId: null },
  );
  assert.deepEqual(
    resolveRecordingShortcutTarget({
      event: { key: 'ArrowDown', altKey: true },
      items,
      activeSourceId: 'rec-oldest',
      layout: 'split',
    }),
    { handled: true, direction: 1, targetId: null },
  );

  // Never conflicts with non-Alt arrows, extra modifiers, or candidate shortcuts
  for (const ev of [
    { key: 'ArrowDown', altKey: false },
    { key: 'ArrowUp', altKey: false },
    { key: 'ArrowLeft', altKey: true },
    { key: 'ArrowDown', altKey: true, ctrlKey: true },
    { key: 'ArrowDown', altKey: true, metaKey: true },
    { key: 'ArrowDown', altKey: true, shiftKey: true },
    { key: '[', altKey: false },
    { key: ']', altKey: false },
    { key: 'ArrowDown', altKey: true, defaultPrevented: true },
    { key: 'ArrowDown', altKey: true, isComposing: true },
  ]) {
    assert.equal(
      resolveRecordingShortcutTarget({ event: ev, items, activeSourceId: 'rec-middle', layout: 'split' }).handled,
      false,
    );
  }

  // Must NOT trigger when focus is inside input, textarea, select, contenteditable, or open dialog
  const makeTarget = (tagName, attrs = {}) => ({
    tagName: tagName.toUpperCase(),
    isContentEditable: Boolean(attrs.contentEditable),
    closest(selector) {
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(this.tagName) && selector.includes(this.tagName.toLowerCase())) return this;
      if (attrs.insideEditable && selector.includes('contenteditable')) return this;
      return null;
    },
  });

  assert.equal(isEditableShortcutTarget(makeTarget('input')), true);
  assert.equal(isEditableShortcutTarget(makeTarget('textarea')), true);
  assert.equal(isEditableShortcutTarget(makeTarget('select')), true);
  assert.equal(isEditableShortcutTarget(makeTarget('div', { contentEditable: true })), true);
  assert.equal(isEditableShortcutTarget(makeTarget('span', { insideEditable: true })), true);
  assert.equal(isEditableShortcutTarget(makeTarget('button'), true), true, 'Open dialog blocks shortcuts');
  assert.equal(isEditableShortcutTarget(makeTarget('button'), false), false);
  assert.equal(isEditableShortcutTarget(null, false), false);

  assert.equal(
    resolveRecordingShortcutTarget({
      event: { key: 'ArrowDown', altKey: true, target: makeTarget('input') },
      items,
      activeSourceId: 'rec-newest',
      layout: 'split',
    }).handled,
    false,
  );
  assert.equal(
    resolveRecordingShortcutTarget({
      event: { key: 'ArrowDown', altKey: true, target: makeTarget('button') },
      items,
      activeSourceId: 'rec-newest',
      layout: 'split',
      hasOpenDialog: true,
    }).handled,
    false,
  );

  // Must NOT trigger on Exports page, Live mode, or empty library
  for (const layout of ['exports', 'live', 'empty', 'standalone-library']) {
    assert.equal(
      resolveRecordingShortcutTarget({
        event: { key: 'ArrowDown', altKey: true },
        items,
        activeSourceId: 'rec-newest',
        layout,
      }).handled,
      false,
    );
  }
  assert.equal(
    resolveRecordingShortcutTarget({
      event: { key: 'ArrowDown', altKey: true },
      items: [],
      activeSourceId: null,
      layout: 'split',
    }).handled,
    false,
  );

  // Escape closes narrow drawer when open (and does not intercept when closed)
  assert.deepEqual(
    resolveDrawerEscape({ event: { key: 'Escape' }, drawerOpen: true, layout: 'split' }),
    { handled: true, shouldClose: true },
  );
  assert.deepEqual(
    resolveDrawerEscape({ event: { key: 'Escape' }, drawerOpen: false, layout: 'split' }),
    { handled: false, shouldClose: false },
  );
  assert.deepEqual(
    resolveDrawerEscape({ event: { key: 'Escape', defaultPrevented: true }, drawerOpen: true, layout: 'split' }),
    { handled: false, shouldClose: false },
  );
  assert.deepEqual(
    resolveDrawerEscape({ event: { key: 'Escape' }, drawerOpen: true, layout: 'split', hasOpenDialog: true }),
    { handled: false, shouldClose: false },
  );

  // Whole-workspace file drop guard
  assert.equal(canAcceptWorkspaceDrop({ page: 'clipping', hasFiles: true }), true);
  assert.equal(canAcceptWorkspaceDrop({ page: 'clipping', hasFiles: false }), false);
  assert.equal(canAcceptWorkspaceDrop({ page: 'exports', hasFiles: true }), false);
});

function createFakeDocument() {
  function makeElement(tagName) {
    const el = {
      tagName: String(tagName).toUpperCase(),
      textContent: '',
      title: '',
      hidden: false,
      disabled: false,
      dataset: {},
      attributes: {},
      children: [],
      parentNode: null,
      onclick: null,
      onkeydown: null,
      classList: {
        _set: new Set(),
        add(...names) { for (const n of names) if (n) this._set.add(n); el.className = [...this._set].join(' '); },
        remove(...names) { for (const n of names) this._set.delete(n); el.className = [...this._set].join(' '); },
        toggle(name, force) {
          const on = force === undefined ? !this._set.has(name) : Boolean(force);
          if (on) this._set.add(name); else this._set.delete(name);
          el.className = [...this._set].join(' ');
          return on;
        },
        contains(name) { return this._set.has(name); },
      },
      setAttribute(name, value) {
        this.attributes[name] = String(value);
        if (name === 'class') {
          this.classList._set = new Set(String(value).split(/\s+/).filter(Boolean));
          this.className = String(value);
        }
      },
      getAttribute(name) { return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null; },
      removeAttribute(name) { delete this.attributes[name]; },
      append(...nodes) {
        for (const node of nodes) {
          if (!node) continue;
          if (node.parentNode) node.remove();
          node.parentNode = this;
          this.children.push(node);
        }
      },
      replaceChildren(...nodes) {
        for (const child of this.children) child.parentNode = null;
        this.children = [];
        this.append(...nodes);
      },
      remove() {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
      },
      querySelectorAll(selector) {
        const matches = [];
        const matchOne = (node) => {
          if (selector.startsWith('.')) {
            const needed = selector.slice(1).split('.').filter(Boolean);
            const classes = node.className.split(/\s+/);
            return needed.every((cls) => classes.includes(cls));
          }
          return node.tagName.toLowerCase() === selector.toLowerCase();
        };
        const walk = (root) => {
          for (const child of root.children) {
            if (matchOne(child)) matches.push(child);
            walk(child);
          }
        };
        walk(this);
        return matches;
      },
      querySelector(selector) {
        return this.querySelectorAll(selector)[0] || null;
      },
    };
    let rawClassName = '';
    Object.defineProperty(el, 'className', {
      get() { return rawClassName; },
      set(val) {
        rawClassName = String(val || '');
        el.classList._set = new Set(rawClassName.split(/\s+/).filter(Boolean));
      },
    });
    el.ownerDocument = doc;
    return el;
  }
  const doc = { createElement: makeElement };
  return doc;
}

function makeTranslate(lang) {
  return (key, params = {}) => {
    let text = translations[lang]?.[key] || translations.en[key] || key;
    for (const [k, v] of Object.entries(params)) text = text.replaceAll(`{${k}}`, String(v));
    return text;
  };
}

test('sidebar library rows render collapsed rail cell (HH:MM + status dot + New dot), row basename tooltip, and live New badge updates', () => {
  const doc = createFakeDocument();
  const listContainer = doc.createElement('div');

  const view = createRecordingLibraryView({
    listContainer,
    doc,
    showActions: false,
    showSize: false,
    translate: makeTranslate('zh'),
  });

  const rawItems = [
    {
      id: 'id-1',
      filename: '/Users/player/Videos/2026-11-26_15-08_Olympus.mkv',
      recordedAtMs: new Date(2026, 10, 26, 15, 8).getTime(),
      durationSeconds: 1120,
      status: 'ready',
      candidateCount: 7,
    },
    {
      id: 'id-2',
      filename: 'C:\\OBS\\2026-11-26_14-36_WorldsEdge.mp4',
      recordedAtMs: new Date(2026, 10, 26, 14, 36).getTime(),
      durationSeconds: 855,
      status: 'conformed-coarse',
      candidateCount: 5,
    },
  ];

  view.render(projectRecordingLibrary({
    items: rawItems,
    activeSourceId: 'id-1',
    newIds: new Set(['id-2']),
  }));

  const rows = listContainer.querySelectorAll('.file.library-row');
  assert.equal(rows.length, 2);

  // Row 0: active, NOT new
  assert.equal(rows[0].title, '2026-11-26_15-08_Olympus.mkv', 'Collapsed rail hover tooltip must preserve full basename');
  assert.equal(rows[0].dataset.new, 'false');
  assert.equal(rows[0].querySelector('.library-new-badge').hidden, true);
  const rail0 = rows[0].querySelector('.library-rail-cell');
  assert.ok(rail0, 'Sidebar row must include compact rail cell');
  assert.equal(rail0.querySelector('.library-rail-time').textContent, '15:08');
  assert.equal(rail0.querySelector('.library-rail-dot').dataset.status, 'ready');
  assert.equal(rail0.querySelector('.library-rail-new-dot').hidden, true);

  // Row 1: coarse + New badge + New rail dot
  assert.equal(rows[1].title, '2026-11-26_14-36_WorldsEdge.mp4');
  assert.equal(rows[1].dataset.new, 'true');
  assert.equal(rows[1].querySelector('.library-new-badge').hidden, false);
  assert.equal(rows[1].querySelector('.library-new-badge').textContent, '新');
  const rail1 = rows[1].querySelector('.library-rail-cell');
  assert.equal(rail1.querySelector('.library-rail-time').textContent, '14:36');
  assert.equal(rail1.querySelector('.library-rail-dot').dataset.status, 'conformed-coarse');
  assert.equal(rail1.querySelector('.library-rail-new-dot').hidden, false);

  // Opening row 1 clears its New badge & New rail dot
  view.render(projectRecordingLibrary({
    items: rawItems,
    activeSourceId: 'id-2',
    newIds: new Set(),
  }));
  assert.equal(rows[1].dataset.new, 'false');
  assert.equal(rows[1].querySelector('.library-new-badge').hidden, true);
  assert.equal(rows[1].querySelector('.library-rail-new-dot').hidden, true);
});

test('index.html and i18n provide collapsible sidebar, narrow drawer, whole-workspace drop cue, and sidebar intake controls without forbidden terms', () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const siteDir = path.resolve(testDir, '../../../site');
  const html = readFileSync(path.join(siteDir, 'index.html'), 'utf8');

  assert.match(html, /id="sidebar-collapse-toggle"/);
  assert.match(html, /id="library-drawer-toggle"/);
  assert.match(html, /id="library-drawer-backdrop"/);
  assert.match(html, /id="library-drawer-close"/);
  assert.match(html, /id="workspace-drop-overlay"/);
  assert.match(html, /id="sidebar-intake-controls"/);
  assert.match(html, /id="sidebar-watch-btn"/);
  assert.match(html, /id="sidebar-intake-settings-btn"/);
  assert.match(html, /id="sidebar-intake-popover"/);
  assert.match(html, /id="sidebar-auto-analyze"/);
  assert.match(html, /id="sidebar-live-toggle"/);
  assert.match(html, /id="review-welcome"/);
  assert.match(html, /id="welcome-methods"/);
  assert.match(html, /id="welcome-watch-card"/);
  assert.match(html, /id="welcome-import-card"/);
  assert.match(html, /id="welcome-standby"/);
  assert.match(html, /id="library-topbar"/);
  assert.match(html, /id="sidebar-watch-auto-pill"/);
  assert.match(html, /id="library-row-hover-card"/);
  assert.match(html, /id="library-hover-source"/);
  assert.equal(/id="sidebar-source-device"/.test(html), false, 'Virtual audio device source switcher must be removed (ADR 0012)');
  assert.equal(/id="sidebar-device-select"/.test(html), false, 'Virtual audio device dropdown must be removed (ADR 0012)');
  assert.equal(/id="sidebar-gate-bypass"/.test(html), false, 'Virtual audio device gate bypass must be removed (ADR 0012)');
  assert.equal(/id="empty-onboarding"/.test(html), false, 'Full-page #empty-onboarding must be removed (ADR 0011)');
  assert.equal(/id="global-session-controls"/.test(html), false, 'Global topbar #global-session-controls must be removed (ADR 0011)');
  assert.equal(/class="[^"]*\bworkflow-guide\b/.test(html), false, 'Must not introduce legacy .workflow-guide class');

  // Verify bilingual copy matches ADR 0010/0011/0012 terminology
  assert.equal(translations.zh.import_files, '导入视频');
  assert.equal(translations.en.import_files, 'Import Videos');
  assert.equal(translations.zh.library_watch_label, '录像监听目录');
  assert.equal(translations.en.library_watch_label, 'Watch Folder');
  assert.equal(translations.zh.library_live_label, '实时音频分析');
  assert.equal(translations.en.library_live_label, 'Live Audio Analysis');
  assert.equal(translations.zh.auto_offline_analyze_label, '自动离线分析');
  assert.equal(translations.en.auto_offline_analyze_label, 'Auto Offline Analysis');
  assert.ok(translations.zh.review_empty_hint);
  assert.ok(translations.en.review_empty_hint);
  assert.ok(translations.zh.player_empty_hint);
  assert.ok(translations.en.player_empty_hint);
  assert.ok(translations.zh.sidebar_collapse_title);
  assert.ok(translations.en.sidebar_collapse_title);
  assert.ok(translations.zh.sidebar_expand_title);
  assert.ok(translations.en.sidebar_expand_title);
  assert.ok(translations.zh.drawer_open_label);
  assert.ok(translations.en.drawer_open_label);
  assert.ok(translations.zh.workspace_drop_hint);
  assert.ok(translations.en.workspace_drop_hint);

  for (const [lang, dict] of Object.entries(translations)) {
    for (const [key, value] of Object.entries(dict)) {
      assert.equal(
        /分析队列|analysis queue|录像库页|复核页|实时伴随模式|实时伴随代理|内置录屏器|已确认高光|击杀片段/i.test(value),
        false,
        `${lang}.${key} contains forbidden domain term: ${value}`,
      );
    }
  }
});

test('mountSplitWorkspacePreview marks non-active recordings as New, supports simulating new drops without switching, and wires sidebar intake slots', async () => {
  const doc = createFakeDocument();
  const main = doc.createElement('main');
  main.id = 'main';
  main.prepend = (...nodes) => {
    for (const node of [...nodes].reverse()) {
      node.parentNode = main;
      main.children.unshift(node);
    }
  };
  doc.querySelector = (sel) => (sel === '#main' ? main : null);

  let currentView = { sources: [], batches: [] };
  const workspace = createReviewWorkspace({ onChange(next) { currentView = next; } });
  const bindings = new Map();
  const ux = createWorkspaceUxController({ storage: createMemoryStorage() });
  let activeId = null;
  let intakeHandlers = null;
  let intakeState = null;

  const fakeApp = {
    workspace,
    bindings,
    async openReview(id) {
      activeId = id;
      ux.onRecordingOpened(id);
    },
    markRecordingNew(id) {
      return ux.markRecordingNew(id, { activeSourceId: activeId });
    },
    clearRecordingNew(id) {
      return ux.clearRecordingNew(id);
    },
    setSidebarCollapsed(val) {
      return ux.setSidebarCollapsed(val);
    },
    openLibraryDrawer() {
      return ux.openDrawer();
    },
    setIntakeHandlers(handlers) {
      intakeHandlers = handlers;
    },
    setIntakeState(state) {
      intakeState = state;
    },
    get activeSourceId() { return activeId; },
    render() {},
  };

  // Mixed scenario marks secondary items as New and supports simulating a new recording drop without switching
  const mixedHarness = await mountSplitWorkspacePreview(fakeApp, {
    scenario: 'mixed',
    search: '?workspacePreview=mixed&sidebar=collapsed',
    doc,
  });
  assert.equal(ux.sidebarCollapsed, true, 'URL modifier &sidebar=collapsed collapses sidebar in preview');
  assert.ok(activeId);
  assert.equal(ux.isRecordingNew(activeId), false, 'Initially opened recording must not keep New badge');
  assert.ok(ux.newCount >= 1, 'Mixed preview must showcase New badge on non-active recording(s)');

  const activeBeforeDrop = activeId;
  const countBeforeDrop = currentView.sources.length;
  const droppedId = mixedHarness.simulateNewRecording();
  assert.ok(droppedId);
  assert.equal(currentView.sources.length, countBeforeDrop + 1);
  assert.equal(activeId, activeBeforeDrop, 'Simulating a new recording drop must NOT switch active recording');
  assert.equal(ux.isRecordingNew(droppedId), true, 'Newly added recording receives New badge');
  mixedHarness.dispose();

  // Empty scenario wires interactive mock sidebar intake handlers for Watch Folder & Live Monitor
  const emptyWorkspace = createReviewWorkspace();
  intakeHandlers = null;
  intakeState = null;
  const emptyApp = {
    ...fakeApp,
    workspace: emptyWorkspace,
    bindings: new Map(),
  };
  const emptyHarness = await mountSplitWorkspacePreview(emptyApp, {
    scenario: 'empty',
    search: '?workspacePreview=empty',
    doc,
  });
  assert.equal(typeof intakeHandlers?.onChooseWatchDir, 'function');
  assert.equal(typeof intakeHandlers?.onToggleMonitoring, 'function');
  intakeHandlers.onChooseWatchDir();
  assert.equal(intakeState?.watchDirectory?.status, 'watching');
  assert.ok(intakeState?.watchDirectory?.name);
  intakeHandlers.onToggleMonitoring();
  assert.equal(intakeState?.liveMonitor?.status, 'listening');
  emptyHarness.dispose();
});

test('sidebar library empty state and row origin distinguish Watch Folder auto-intake vs manual local import (Scheme A)', () => {
  const doc = createFakeDocument();
  const listContainer = doc.createElement('div');
  const translate = (key, params = {}) => {
    let text = translations.zh[key] || translations.en[key] || key;
    for (const [k, v] of Object.entries(params)) text = text.replaceAll(`{${k}}`, String(v));
    return text;
  };
  const view = createRecordingLibraryView({
    listContainer,
    doc,
    translate,
    showActions: false,
    showSize: false,
  });

  // 1. Empty with Watch Folder unset -> manual drop/import prompt
  view.render(projectRecordingLibrary({
    items: [],
    watchDirectory: { status: 'unset', name: null },
  }));
  let emptyEl = listContainer.children[0];
  assert.equal(emptyEl.dataset.watchStatus, 'unset');
  assert.equal(emptyEl.children[0].textContent, translations.zh.empty_drop_title);

  // 2. Empty with Watch Folder actively watching -> auto-intake standby prompt
  view.render(projectRecordingLibrary({
    items: [],
    watchDirectory: { status: 'watching', name: 'OBS Captures' },
  }));
  emptyEl = listContainer.children[0];
  assert.equal(emptyEl.dataset.watchStatus, 'watching');
  assert.equal(emptyEl.children[0].textContent, translations.zh.empty_watching_title);
  assert.match(emptyEl.children[1].textContent, /OBS Captures/);
  assert.match(emptyEl.children[1].textContent, /无需手动导入/);

  // 3. Empty with Watch Folder needing restore -> restore prompt
  view.render(projectRecordingLibrary({
    items: [],
    watchDirectory: { status: 'needs-permission', name: 'OBS Captures' },
  }));
  emptyEl = listContainer.children[0];
  assert.equal(emptyEl.dataset.watchStatus, 'needs-permission');
  assert.equal(emptyEl.children[0].textContent, translations.zh.empty_restore_title);

  // 4. Populated rows carry intakeSource ('auto' vs 'manual') on dataset without mutating .library-meta
  const snapshot = projectRecordingLibrary({
    items: [
      { id: 'auto-1', filename: 'match-auto.mkv', recordedAtMs: new Date(2026, 10, 27, 15, 20).getTime(), durationSeconds: 600, status: 'ready' },
      { id: 'man-1', filename: 'match-manual.mp4', recordedAtMs: new Date(2026, 10, 27, 15, 10).getTime(), durationSeconds: 500, status: 'ready' },
    ],
    autoIngestedIds: new Set(['auto-1']),
    manualImportedIds: new Set(['man-1']),
  });
  assert.equal(snapshot.items[0].intakeSource, 'auto');
  assert.equal(snapshot.items[1].intakeSource, 'manual');
  view.render(snapshot);
  assert.equal(listContainer.children[0].dataset.intakeSource, 'auto');
  assert.equal(listContainer.children[1].dataset.intakeSource, 'manual');
});

test('#70: resolveReviewToolbarState and syncReviewToolbarEmptyState disable all review toolbar controls when empty and re-enable applicable controls after first recording import', () => {
  const emptyDescriptor = resolveReviewToolbarState({ hasSource: false });
  assert.equal(emptyDescriptor.hasSource, false);
  assert.equal(emptyDescriptor.popoversDisabled, true);
  assert.equal(emptyDescriptor.enabledControlIds.length, 0);
  assert.ok(emptyDescriptor.disabledControlIds.includes('play-pause'));
  assert.ok(emptyDescriptor.disabledControlIds.includes('export'));
  assert.deepEqual(emptyDescriptor.popoverIds, ['timeline-more-menu', 'timeline-layers-menu']);

  const loadedDescriptor = resolveReviewToolbarState({ hasSource: true });
  assert.equal(loadedDescriptor.hasSource, true);
  assert.equal(loadedDescriptor.popoversDisabled, false);
  assert.equal(loadedDescriptor.disabledControlIds.length, 0);
  assert.deepEqual(loadedDescriptor.enabledControlIds, [
    'player-mute',
    'player-volume',
    'quick-manual',
    'show-excluded',
    'export-format',
  ]);

  const nodes = new Map();
  function makeControl(id, { disabled = false } = {}) {
    const node = { id, disabled, dataset: {}, attrs: new Map() };
    nodes.set(id, node);
    return node;
  }
  function makeDetails(id, { open = false } = {}) {
    const attrs = new Map();
    const summary = {
      attrs,
      tabIndex: 0,
      setAttribute(name, val) {
        attrs.set(name, String(val));
        if (name === 'tabindex') this.tabIndex = Number(val);
      },
      getAttribute(name) { return attrs.get(name) ?? null; },
      removeAttribute(name) {
        attrs.delete(name);
        if (name === 'tabindex') this.tabIndex = 0;
      },
    };
    const node = {
      id,
      open,
      dataset: {},
      querySelector(selector) { return selector === 'summary' ? summary : null; },
      _summary: summary,
    };
    nodes.set(id, node);
    return node;
  }

  const allControlIds = [
    'overview',
    'play-pause',
    'play-selection',
    'prev-candidate',
    'next-candidate',
    'player-mute',
    'player-volume',
    'player-fullscreen',
    'toggle-current-clip',
    'aim-review-btn',
    'quick-manual',
    'undo-selection',
    'redo-selection',
    'quick-set-start',
    'quick-set-end',
    'exclude-selection',
    'show-excluded',
    'prediction-zoom-out',
    'prediction-zoom',
    'quick-fit-clip',
    'source-fit',
    'export-format',
    'export',
  ];
  for (const id of allControlIds) makeControl(id, { disabled: false });
  const moreMenu = makeDetails('timeline-more-menu', { open: true });
  const layersMenu = makeDetails('timeline-layers-menu', { open: true });
  const getById = (id) => nodes.get(id) || null;

  // 1. Initial empty library: every toolbar control is disabled and popovers are closed + disabled
  syncReviewToolbarEmptyState(getById, { hasSource: false });
  for (const id of allControlIds) {
    assert.equal(nodes.get(id).disabled, true, `Expected #${id} to be disabled when library is empty`);
  }
  for (const details of [moreMenu, layersMenu]) {
    assert.equal(details.open, false, `Expected #${details.id} to be closed when library is empty`);
    assert.equal(details.dataset.disabled, 'true', `Expected #${details.id} data-disabled="true"`);
    assert.equal(details._summary.getAttribute('aria-disabled'), 'true');
    assert.equal(details._summary.getAttribute('tabindex'), '-1');
  }

  // 2. First recording imported: applicable always-ready controls become enabled
  syncReviewToolbarEmptyState(getById, { hasSource: true });
  for (const id of ['player-mute', 'player-volume', 'quick-manual', 'show-excluded', 'export-format']) {
    assert.equal(nodes.get(id).disabled, false, `Expected #${id} to be enabled once a recording is imported`);
  }
  for (const details of [moreMenu, layersMenu]) {
    assert.equal(details.dataset.disabled, 'false', `Expected #${details.id} data-disabled="false"`);
    assert.equal(details._summary.getAttribute('aria-disabled'), 'false');
    assert.equal(details._summary.getAttribute('tabindex'), null);
  }

  // 3. Returning to empty library: open popovers close and controls re-disable
  moreMenu.open = true;
  syncReviewToolbarEmptyState(getById, { hasSource: false });
  assert.equal(moreMenu.open, false);
  assert.equal(nodes.get('player-mute').disabled, true);
  assert.equal(nodes.get('player-volume').disabled, true);
  assert.equal(nodes.get('export-format').disabled, true);
  assert.equal(nodes.get('show-excluded').disabled, true);
});

test('#70: empty library keeps disabled review toolbar visible alongside welcome prompt in HTML/CSS and wires app.js + selection-timeline.mjs (ADR 0011)', () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const siteDir = path.resolve(testDir, '../../../site');
  const html = readFileSync(path.join(siteDir, 'index.html'), 'utf8');
  const css = readFileSync(path.join(siteDir, 'selection-timeline.css'), 'utf8');
  const appJs = readFileSync(path.join(siteDir, 'app.js'), 'utf8');
  const timelineJs = readFileSync(path.join(siteDir, 'selection-timeline.mjs'), 'utf8');

  // CSS must NOT hide the entire .workspace when empty (ADR 0011 requires visible disabled toolbar)
  assert.equal(
    /#review-page\[data-empty="true"\]\s*>\s*\.workspace\s*\{[^}]*display:\s*none/s.test(css),
    false,
    'ADR 0011: #review-page[data-empty="true"] > .workspace must stay visible to show disabled review toolbar',
  );
  // CSS should hide only the empty media canvas/axis stages while keeping toolbar rows visible
  assert.match(css, /#review-page\[data-empty="true"\]\s+\.player-stage/);
  assert.match(css, /\.timeline-popover\[data-disabled="true"\]\s*>\s*\.timeline-popover-trigger\s*\{[^}]*pointer-events:\s*none/s);

  // Initial empty HTML (#review-page data-empty="true") must mark all review toolbar controls disabled
  assert.match(html, /<div id="review-page" data-empty="true">/);
  const initialDisabledIds = [
    'overview',
    'play-pause',
    'play-selection',
    'prev-candidate',
    'next-candidate',
    'player-mute',
    'player-volume',
    'player-fullscreen',
    'toggle-current-clip',
    'aim-review-btn',
    'quick-manual',
    'undo-selection',
    'redo-selection',
    'quick-set-start',
    'quick-set-end',
    'exclude-selection',
    'show-excluded',
    'prediction-zoom-out',
    'prediction-zoom',
    'quick-fit-clip',
    'source-fit',
    'export-format',
    'export',
  ];
  for (const id of initialDisabledIds) {
    const tagMatch = html.match(new RegExp(`<(?:button|input|select)\\b[^>]*id="${id}"[^>]*>`));
    assert.ok(tagMatch, `Expected control #${id} in site/index.html`);
    assert.match(tagMatch[0], /\bdisabled\b/, `Expected initial empty HTML control #${id} to have disabled attribute`);
  }
  for (const id of ['timeline-more-menu', 'timeline-layers-menu']) {
    const detailsMatch = html.match(new RegExp(`<details\\b[^>]*id="${id}"[^>]*>`));
    assert.ok(detailsMatch, `Expected popover #${id} in site/index.html`);
    assert.match(detailsMatch[0], /data-disabled="true"/, `Expected #${id} to start with data-disabled="true"`);
  }

  // app.js wires syncReviewToolbarEmptyState for empty <-> loaded transitions
  assert.match(appJs, /syncReviewToolbarEmptyState\(\$,\s*\{\s*hasSource:\s*false\s*\}\)/);
  assert.match(appJs, /syncReviewToolbarEmptyState\(\$,\s*\{\s*hasSource:\s*true\s*\}\)/);

  // selection-timeline.mjs also keeps #show-excluded disabled on render(null) and re-enabled on render(source)
  assert.match(timelineJs, /if\s*\(\$\('show-excluded'\)\)\s*\$\('show-excluded'\)\.disabled\s*=\s*true/);
  assert.match(timelineJs, /if\s*\(\$\('show-excluded'\)\)\s*\$\('show-excluded'\)\.disabled\s*=\s*false/);
});

test('#70: empty library first open transitions cleanly on first recording import via selectionTimeline.render(null) -> render(source) and enables applicable review operations', () => {
  const workspace = createReviewWorkspace();
  const nodes = new Map();
  const makeEl = (id, { disabled = false } = {}) => {
    const attrs = new Map();
    const summary = {
      attrs: new Map(),
      setAttribute(name, val) { this.attrs.set(name, String(val)); },
      getAttribute(name) { return this.attrs.get(name) ?? null; },
      removeAttribute(name) { this.attrs.delete(name); },
    };
    const classSet = new Set();
    const el = {
      id,
      disabled,
      hidden: false,
      open: false,
      value: 0,
      max: 1,
      textContent: '',
      style: {},
      dataset: {},
      children: [],
      classList: {
        add(...names) { for (const n of names) if (n) classSet.add(n); },
        remove(...names) { for (const n of names) classSet.delete(n); },
        toggle(name, force) {
          const on = force === undefined ? !classSet.has(name) : Boolean(force);
          if (on) classSet.add(name); else classSet.delete(name);
          return on;
        },
        contains(name) { return classSet.has(name); },
      },
      setAttribute(name, val) { attrs.set(name, String(val)); },
      getAttribute(name) { return attrs.get(name) ?? null; },
      removeAttribute(name) { attrs.delete(name); },
      replaceChildren(...items) {
        this.children = items;
        this.textContent = items.map((item) => item?.textContent || '').join('');
      },
      insertBefore(node, ref) {
        const existing = this.children.indexOf(node);
        if (existing >= 0) this.children.splice(existing, 1);
        const index = ref ? this.children.indexOf(ref) : -1;
        if (index >= 0) this.children.splice(index, 0, node);
        else this.children.push(node);
        node.nextElementSibling = this.children[this.children.indexOf(node) + 1] || null;
      },
      append(...items) { this.children.push(...items); },
      getBoundingClientRect() { return { x: 0, left: 0, top: 0, width: 800, height: 48 }; },
      getContext() { return { clearRect() {}, fillRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, save() {}, restore() {}, scale() {}, setTransform() {} }; },
      addEventListener() {},
      removeEventListener() {},
      focus() {},
      querySelector(sel) { return sel === 'summary' ? summary : null; },
      _summary: summary,
    };
    nodes.set(id, el);
    return el;
  };
  const getById = (id) => {
    if (!nodes.has(id)) makeEl(id);
    return nodes.get(id);
  };
  for (const id of [
    'overview', 'play-pause', 'play-selection', 'prev-candidate', 'next-candidate',
    'player-mute', 'player-volume', 'player-fullscreen', 'toggle-current-clip',
    'aim-review-btn', 'quick-manual', 'undo-selection', 'redo-selection',
    'quick-set-start', 'quick-set-end', 'exclude-selection', 'show-excluded',
    'prediction-zoom-out', 'prediction-zoom', 'quick-fit-clip', 'source-fit',
    'export-format', 'export', 'timeline-more-menu', 'timeline-layers-menu',
  ]) {
    makeEl(id);
  }

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;
  globalThis.document = {
    getElementById: getById,
    createElement: (tag) => makeEl(`__${tag}_${nodes.size}`),
    querySelector: () => null,
    activeElement: null,
  };
  globalThis.window = {
    devicePixelRatio: 1,
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};

  let activeSourceId = null;
  try {
    const selectionTimeline = createSelectionTimeline({
      MB: null,
      workspace,
      getSource: () => (activeSourceId ? workspace.getSource(activeSourceId) : null),
      getRecord: () => null,
      selectRange: () => {},
      seek: () => {},
      pause: () => {},
      isPlayerBusy: () => false,
      report: (err) => { throw err; },
    });

    // Step 1: Empty library first open (syncReviewToolbarEmptyState + selectionTimeline.render(null))
    const emptySnapshot = projectRecordingLibrary({ items: [] });
    assert.equal(emptySnapshot.items.length, 0);
    syncReviewToolbarEmptyState(getById, { hasSource: false });
    selectionTimeline.render(null);
    for (const id of [
      'overview', 'play-pause', 'quick-manual', 'show-excluded', 'export-format', 'export',
      'source-fit', 'prediction-zoom-out', 'prediction-zoom', 'exclude-selection',
      'undo-selection', 'redo-selection',
    ]) {
      assert.equal(nodes.get(id).disabled, true, `Expected #${id} disabled on empty render(null)`);
    }
    assert.equal(nodes.get('timeline-more-menu').dataset.disabled, 'true');
    assert.equal(nodes.get('timeline-layers-menu').dataset.disabled, 'true');

    // Step 2: First recording imported into workspace with candidate clips
    const sourceId = 'first-match';
    workspace.addSource({
      id: sourceId,
      name: 'first-match.mp4',
      size: 1024,
      lastModified: 1700000000000,
      fingerprint: 'fp-first-match',
      fingerprintVersion: 1,
      duration: 120,
    });
    workspace.publishCandidates(sourceId, [
      { start: 10, end: 18 },
      { start: 45, end: 52 },
    ]);
    activeSourceId = sourceId;
    const loadedSource = workspace.getSource(sourceId);
    const firstClip = loadedSource.clips[0];
    workspace.setReview(sourceId, { selectedClipId: firstClip.id });
    const activeLoadedSource = workspace.getSource(sourceId);

    const populatedSnapshot = projectRecordingLibrary({
      items: [{
        id: sourceId,
        filename: 'first-match.mp4',
        recordedAtMs: 1700000000000,
        durationSeconds: 120,
        status: 'ready',
        candidateCount: activeLoadedSource.clips.length,
      }],
      activeSourceId: sourceId,
    });
    assert.equal(populatedSnapshot.items.length, 1);
    assert.equal(populatedSnapshot.items[0].id, sourceId);

    syncReviewToolbarEmptyState(getById, { hasSource: true });
    selectionTimeline.render(activeLoadedSource);

    // Always-ready toolbar controls and popovers become enabled
    for (const id of ['player-mute', 'player-volume', 'quick-manual', 'show-excluded', 'export-format']) {
      assert.equal(nodes.get(id).disabled, false, `Expected #${id} enabled after first recording import`);
    }
    assert.equal(nodes.get('timeline-more-menu').dataset.disabled, 'false');
    assert.equal(nodes.get('timeline-layers-menu').dataset.disabled, 'false');

    // Timeline-gated controls become enabled once render(source) runs
    assert.equal(nodes.get('overview').disabled, false, 'Expected #overview enabled after render(source)');
    assert.equal(nodes.get('prediction-zoom').disabled, false, 'Expected #prediction-zoom enabled after render(source)');
    assert.equal(nodes.get('exclude-selection').disabled, false, 'Expected #exclude-selection enabled with active clip');
    assert.equal(nodes.get('source-fit').disabled, true, 'Full-view #source-fit stays disabled until zoomed');

    // Zooming in enables #source-fit and #prediction-zoom-out; review edits enable #undo-selection
    workspace.setReview(sourceId, { zoomStart: 5, zoomEnd: 25 });
    workspace.choose(sourceId, firstClip.id, !firstClip.selected);
    assert.equal(workspace.getSource(sourceId).clips[0].selected, !firstClip.selected);
    workspace.addManual(sourceId, { start: 60, end: 65 });
    const editedSource = workspace.getSource(sourceId);
    assert.equal(editedSource.clips.length, 3);
    assert.equal(editedSource.canUndo, true);
    selectionTimeline.render(editedSource);
    assert.equal(nodes.get('source-fit').disabled, false, 'Expected #source-fit enabled when zoomed');
    assert.equal(nodes.get('prediction-zoom-out').disabled, false, 'Expected #prediction-zoom-out enabled when zoomed');
    assert.equal(nodes.get('undo-selection').disabled, false, 'Expected #undo-selection enabled after edit');

    // Step 3: Transitioning back to empty disables timeline & toolbar controls cleanly
    activeSourceId = null;
    syncReviewToolbarEmptyState(getById, { hasSource: false });
    selectionTimeline.render(null);
    assert.equal(nodes.get('overview').disabled, true);
    assert.equal(nodes.get('prediction-zoom').disabled, true);
    assert.equal(nodes.get('exclude-selection').disabled, true);
    assert.equal(nodes.get('undo-selection').disabled, true);
    assert.equal(nodes.get('show-excluded').disabled, true);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf;
  }
});
