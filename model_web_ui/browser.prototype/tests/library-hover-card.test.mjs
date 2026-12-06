import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { projectRecordingLibrary } from '../../../site/recording-library-projection.mjs';
import {
  createRecordingLibraryView,
  formatRecordingDetail,
  createLibraryRowHoverCard,
} from '../../../site/recording-library-view.mjs';
import { translations } from '../../../site/i18n.js';

function makeTranslate(lang = 'zh') {
  return (key, params = {}) => {
    let text = translations[lang]?.[key] || translations.en[key] || key;
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v));
    }
    return text;
  };
}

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
      style: {},
      children: [],
      parentNode: null,
      listeners: new Map(),
      onclick: null,
      _rect: { top: 100, right: 260, bottom: 136, left: 16, width: 244, height: 36 },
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
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const list = this.listeners.get(type);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
      dispatchEvent(type, event = {}) {
        const payload = { target: this, currentTarget: this, ...event };
        for (const fn of [...(this.listeners.get(type) || [])]) {
          fn(payload);
        }
      },
      contains(target) {
        let node = target;
        while (node) {
          if (node === this) return true;
          node = node.parentNode;
        }
        return false;
      },
      matches(selector) {
        if (selector === '[data-source-id]') {
          return typeof this.dataset.sourceId === 'string' && this.dataset.sourceId.length > 0;
        }
        if (selector.startsWith('.')) {
          return selector.slice(1).split('.').every((cls) => this.classList.contains(cls));
        }
        return this.tagName.toLowerCase() === selector.toLowerCase();
      },
      closest(selector) {
        let node = this;
        while (node) {
          if (node.matches?.(selector)) return node;
          node = node.parentNode;
        }
        return null;
      },
      getBoundingClientRect() {
        return { ...this._rect };
      },
      querySelectorAll(selector) {
        const matches = [];
        const walk = (root) => {
          for (const child of root.children) {
            if (child.matches(selector)) matches.push(child);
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

function createHoverCardNodes(doc) {
  const cardNode = doc.createElement('div');
  cardNode.hidden = true;
  cardNode._rect = { top: 0, right: 240, bottom: 92, left: 0, width: 240, height: 92 };
  const titleNode = doc.createElement('strong');
  const statusNode = doc.createElement('span');
  const sourceNode = doc.createElement('span');
  sourceNode.hidden = true;
  const metaNode = doc.createElement('span');
  const summaryNode = doc.createElement('span');
  cardNode.append(titleNode, statusNode, sourceNode, metaNode, summaryNode);
  return { cardNode, titleNode, statusNode, sourceNode, metaNode, summaryNode };
}

test('hovering or focusing a recording row shows shared detail data without depending on row-internal DOM classes or text layout', () => {
  const doc = createFakeDocument();
  const listContainer = doc.createElement('div');
  const translate = makeTranslate('zh');
  const nodes = createHoverCardNodes(doc);

  const view = createRecordingLibraryView({
    listContainer,
    doc,
    showActions: false,
    showSize: false,
    translate,
  });

  const snapshot = projectRecordingLibrary({
    items: [
      {
        id: 'rec-1',
        filename: '/Users/demo/Apex/olympus_clutch.mkv',
        recordedAtMs: new Date(2026, 10, 26, 14, 48).getTime(),
        durationSeconds: 1122,
        sizeBytes: 1.8 * 1024 ** 3,
        status: 'ready',
        candidateCount: 7,
        exportedCount: 2,
        intakeSource: 'auto',
      },
    ],
  });

  view.render(snapshot);

  const hoverCard = createLibraryRowHoverCard({
    listContainer,
    ...nodes,
    getItemById: (id) => view.getItem(id),
    isVisible: () => true,
    getAnchorPanelRect: () => ({ top: 60, right: 280, bottom: 700, left: 0, width: 280, height: 640 }),
    getViewportSize: () => ({ width: 1280, height: 800 }),
    translate,
    showSize: false,
  });

  const row = listContainer.children[0];
  assert.ok(row);

  // Strip row's internal DOM children, classes, title, and status/source attributes
  // to prove hover card reads strictly from shared recording detail data.
  row.replaceChildren();
  row.className = 'custom-unstyled-row';
  row.title = '';
  delete row.dataset.status;
  delete row.dataset.intakeSource;

  const expected = formatRecordingDetail(snapshot.items[0], { translate, showSize: false });

  // Pointer hover shows complete shared detail
  listContainer.dispatchEvent('pointerover', { target: row });
  assert.equal(nodes.cardNode.hidden, false);
  assert.equal(nodes.titleNode.textContent, 'olympus_clutch.mkv');
  assert.equal(nodes.titleNode.textContent, expected.filename);
  assert.equal(nodes.statusNode.textContent, '已就绪');
  assert.equal(nodes.statusNode.dataset.status, 'ready');
  assert.equal(nodes.sourceNode.hidden, false);
  assert.equal(nodes.sourceNode.dataset.intakeSource, 'auto');
  assert.equal(nodes.sourceNode.textContent, translate('intake_source_auto'));
  assert.equal(nodes.metaNode.textContent, '14:48 · 18:42');
  assert.equal(nodes.summaryNode.textContent, '7 处候选 · 已导出 2');
  assert.equal(nodes.cardNode.style.left, '288px');
  assert.equal(nodes.cardNode.style.top, '94px');

  // Hide and verify keyboard focus shows the exact same detail
  hoverCard.hide();
  assert.equal(nodes.cardNode.hidden, true);

  listContainer.dispatchEvent('focusin', { target: row });
  assert.equal(nodes.cardNode.hidden, false);
  assert.equal(nodes.titleNode.textContent, 'olympus_clutch.mkv');
  assert.equal(nodes.statusNode.textContent, '已就绪');
  assert.equal(nodes.metaNode.textContent, '14:48 · 18:42');
  assert.equal(nodes.summaryNode.textContent, '7 处候选 · 已导出 2');

  hoverCard.dispose();
});

test('switching between recording items via hover and keyboard focus always displays the current item details and clears stale optional fields', () => {
  const doc = createFakeDocument();
  const listContainer = doc.createElement('div');
  const translate = makeTranslate('zh');
  const nodes = createHoverCardNodes(doc);

  const view = createRecordingLibraryView({
    listContainer,
    doc,
    showActions: false,
    showSize: false,
    translate,
  });

  const snapshot = projectRecordingLibrary({
    items: [
      {
        id: 'rec-ready',
        filename: 'olympus_win.mkv',
        recordedAtMs: new Date(2026, 10, 26, 15, 20).getTime(),
        durationSeconds: 900,
        status: 'ready',
        candidateCount: 5,
        exportedCount: 1,
        intakeSource: 'auto',
      },
      {
        id: 'rec-analyzing',
        filename: 'storm_point_live.mp4',
        recordedAtMs: null,
        durationSeconds: null,
        status: 'analyzing',
        progressPercent: 42,
        candidateCount: 2,
        exportedCount: 0,
        intakeSource: null,
      },
      {
        id: 'rec-coarse',
        filename: 'worlds_edge.mkv',
        recordedAtMs: new Date(2026, 10, 26, 14, 10).getTime(),
        durationSeconds: 615,
        status: 'conformed-coarse',
        candidateCount: 1,
        exportedCount: 0,
        intakeSource: 'manual',
      },
    ],
  });

  view.render(snapshot);

  const hoverCard = createLibraryRowHoverCard({
    listContainer,
    ...nodes,
    getItemById: (id) => view.getItem(id),
    isVisible: () => true,
    getAnchorPanelRect: () => ({ top: 60, right: 280, bottom: 700, left: 0, width: 280, height: 640 }),
    getViewportSize: () => ({ width: 1280, height: 800 }),
    translate,
    showSize: false,
  });

  const rowsById = new Map(listContainer.children.map((row) => [row.dataset.sourceId, row]));
  const readyRow = rowsById.get('rec-ready');
  const analyzingRow = rowsById.get('rec-analyzing');
  const coarseRow = rowsById.get('rec-coarse');
  assert.ok(readyRow && analyzingRow && coarseRow);

  // 1. Hover first recording (ready + auto + meta + exported)
  listContainer.dispatchEvent('pointerover', { target: readyRow });
  assert.equal(nodes.cardNode.hidden, false);
  assert.equal(nodes.titleNode.textContent, 'olympus_win.mkv');
  assert.equal(nodes.statusNode.textContent, '已就绪');
  assert.equal(nodes.statusNode.dataset.status, 'ready');
  assert.equal(nodes.sourceNode.hidden, false);
  assert.equal(nodes.sourceNode.dataset.intakeSource, 'auto');
  assert.equal(nodes.metaNode.textContent, '15:20 · 15:00');
  assert.equal(nodes.summaryNode.textContent, '5 处候选 · 已导出 1');

  // 2. Switch hover to second recording (analyzing + no intakeSource + empty meta)
  listContainer.dispatchEvent('pointerover', { target: analyzingRow });
  assert.equal(nodes.cardNode.hidden, false);
  assert.equal(nodes.titleNode.textContent, 'storm_point_live.mp4');
  assert.equal(nodes.statusNode.textContent, translate('library_status_analyzing', { percent: 42 }));
  assert.equal(nodes.statusNode.dataset.status, 'analyzing');
  assert.equal(nodes.sourceNode.hidden, true);
  assert.equal(nodes.sourceNode.dataset.intakeSource, '');
  assert.equal(nodes.sourceNode.textContent, '');
  assert.equal(nodes.metaNode.textContent, '');
  assert.equal(nodes.summaryNode.textContent, '2 处候选');

  // 3. Switch via keyboard focus to third recording (coarse + manual + 1 candidate)
  listContainer.dispatchEvent('focusout', { target: analyzingRow, relatedTarget: coarseRow });
  assert.equal(nodes.cardNode.hidden, false);
  listContainer.dispatchEvent('focusin', { target: coarseRow });
  assert.equal(nodes.cardNode.hidden, false);
  assert.equal(nodes.titleNode.textContent, 'worlds_edge.mkv');
  assert.equal(nodes.statusNode.textContent, translate('library_status_conformed_coarse'));
  assert.equal(nodes.statusNode.dataset.status, 'conformed-coarse');
  assert.equal(nodes.sourceNode.hidden, false);
  assert.equal(nodes.sourceNode.dataset.intakeSource, 'manual');
  assert.equal(nodes.sourceNode.textContent, translate('intake_source_manual'));
  assert.equal(nodes.metaNode.textContent, '14:10 · 10:15');
  assert.equal(nodes.summaryNode.textContent, translate('library_candidates_one'));

  // 4. Leaving container hides hover card
  listContainer.dispatchEvent('pointerleave', { target: listContainer });
  assert.equal(nodes.cardNode.hidden, true);

  // 5. Focus in then focus out outside container hides hover card
  listContainer.dispatchEvent('focusin', { target: readyRow });
  assert.equal(nodes.cardNode.hidden, false);
  const outsideBtn = doc.createElement('button');
  listContainer.dispatchEvent('focusout', { target: readyRow, relatedTarget: outsideBtn });
  assert.equal(nodes.cardNode.hidden, true);

  hoverCard.dispose();
});

test('hover card refreshes live item updates and hides when item is removed or visibility guard turns false', () => {
  const doc = createFakeDocument();
  const listContainer = doc.createElement('div');
  const translate = makeTranslate('zh');
  const nodes = createHoverCardNodes(doc);
  let visible = true;

  const view = createRecordingLibraryView({
    listContainer,
    doc,
    showActions: false,
    showSize: false,
    translate,
  });

  const makeSnapshot = (items) => projectRecordingLibrary({ items });
  view.render(makeSnapshot([
    {
      id: 'rec-live',
      filename: 'live_match.mp4',
      recordedAtMs: new Date(2026, 10, 26, 16, 0).getTime(),
      durationSeconds: 300,
      status: 'analyzing',
      progressPercent: 25,
      candidateCount: 1,
      exportedCount: 0,
      intakeSource: 'auto',
    },
  ]));

  const hoverCard = createLibraryRowHoverCard({
    listContainer,
    ...nodes,
    getItemById: (id) => view.getItem(id),
    isVisible: () => visible,
    getAnchorPanelRect: () => ({ top: 60, right: 280, bottom: 700, left: 0, width: 280, height: 640 }),
    getViewportSize: () => ({ width: 1280, height: 800 }),
    translate,
    showSize: false,
  });

  listContainer.dispatchEvent('pointerover', { target: listContainer.children[0] });
  assert.equal(nodes.statusNode.textContent, translate('library_status_analyzing', { percent: 25 }));

  // Update snapshot while hovered
  view.render(makeSnapshot([
    {
      id: 'rec-live',
      filename: 'live_match.mp4',
      recordedAtMs: new Date(2026, 10, 26, 16, 0).getTime(),
      durationSeconds: 300,
      status: 'ready',
      candidateCount: 4,
      exportedCount: 1,
      intakeSource: 'auto',
    },
  ]));
  hoverCard.refresh();
  assert.equal(nodes.cardNode.hidden, false);
  assert.equal(nodes.statusNode.textContent, '已就绪');
  assert.equal(nodes.statusNode.dataset.status, 'ready');
  assert.equal(nodes.summaryNode.textContent, '4 处候选 · 已导出 1');

  // Remove item -> refresh hides card
  view.render(makeSnapshot([]));
  hoverCard.refresh();
  assert.equal(nodes.cardNode.hidden, true);

  // Re-add item, show, then toggle visibility guard false -> refresh hides card
  view.render(makeSnapshot([
    {
      id: 'rec-live',
      filename: 'live_match.mp4',
      status: 'ready',
      candidateCount: 4,
    },
  ]));
  listContainer.dispatchEvent('focusin', { target: listContainer.children[0] });
  assert.equal(nodes.cardNode.hidden, false);
  visible = false;
  hoverCard.refresh();
  assert.equal(nodes.cardNode.hidden, true);

  hoverCard.dispose();
});

test('app.js wires hover card via createLibraryRowHoverCard and libraryView.getItem without scraping row-internal DOM classes', () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const appSource = readFileSync(path.resolve(testDir, '../../../site/app.js'), 'utf8');
  assert.match(appSource, /createLibraryRowHoverCard\(/);
  assert.match(appSource, /libraryView\.getItem\(/);
  for (const forbiddenSelector of ['.library-filename', '.library-status-badge', '.library-meta', '.library-summary-text']) {
    assert.equal(
      appSource.includes(forbiddenSelector),
      false,
      `app.js must not scrape ${forbiddenSelector} from library rows`,
    );
  }
});
