import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mountRoomUploadUI} from '../room-upload-ui.mjs';
import {t} from '../i18n.js';

test('a kept clip stays shareable from either button without a focused clip, including with a bound room', async context => {
  const previous = globalThis.document;
  context.after(() => {
    if (previous) globalThis.document = previous;
    else delete globalThis.document;
  });
  const primary = {querySelector: () => null}, menu = {};
  const dialog = {showModal() { this.open = true; }};
  const elements = {'upload-to-room-btn': primary, 'upload-to-room-menu-btn': menu, 'room-upload-dialog': dialog};
  globalThis.document = {getElementById: id => elements[id]};
  context.mock.method(globalThis, 'fetch', async () => Response.json({keyRequired: false}));
  const clip = {id: 'c', start: 1, end: 3, selected: true};
  let focused;
  const sent = [];
  const queue = {snapshot: () => ({}), enqueue: ({clips}) => sent.push(clips)};
  const ui = mountRoomUploadUI({
    queue, getSelectedClip: () => focused, getSource: () => ({id: 'a', clips: [clip]}),
    getRecord: () => ({file: {}, video: {displayWidth: 320, displayHeight: 180}}),
    getOutputSettings: () => ({}),
  });
  const sync = (hasFile = true, hasAnyClip = true) =>
    ui.syncToolbarState({hasFile, hasValidClip: !!focused, hasAnyClip});
  for (const target of [null, {room: 'example'}]) {
    queue.target = target;
    sync();
    assert.equal(primary.textContent, t('upload_to_room'));
    for (const button of [primary, menu]) {
      assert.equal(button.disabled, false);
      button.onclick();
      assert.equal(dialog.open, true);
      dialog.open = false;
    }
    assert.deepEqual(sent, []);
  }
  focused = clip;
  sync();
  assert.equal(primary.textContent, t('upload_to_room_quick'));
  primary.onclick();
  assert.deepEqual(sent, [[clip]]);
  assert.equal(dialog.open, false);
  focused = null;
  sync(true, false);
  assert(primary.disabled && menu.disabled);
  sync(false);
  assert(primary.disabled && menu.disabled);
});

test('renderTray handles button count changes on same-status tasks without crashing and updates click handlers', async context => {
  const previous = globalThis.document;
  context.after(() => {
    if (previous) globalThis.document = previous;
    else delete globalThis.document;
  });

  class FakeEl {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.children = [];
      this.parent = null;
      this.dataset = {};
      this.style = {};
      this.className = '';
      this.textContent = '';
    }
    append(...nodes) {
      for (const n of nodes) {
        if (typeof n === 'object') {
          n.parent = this;
          this.children.push(n);
        }
      }
    }
    insertBefore(node, ref) {
      node.parent = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx >= 0) this.children.splice(idx, 0, node);
      else this.children.push(node);
    }
    replaceWith(next) {
      if (!this.parent) return;
      const idx = this.parent.children.indexOf(this);
      if (idx >= 0) {
        next.parent = this.parent;
        this.parent.children.splice(idx, 1, next);
      }
    }
    querySelector(sel) {
      const cls = sel.startsWith('.') ? sel.slice(1) : null;
      for (const child of this.children) {
        if (cls ? child.className.split(/\s+/).includes(cls) : child.tagName === sel.toUpperCase()) return child;
        const found = child.querySelector(sel);
        if (found) return found;
      }
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      for (const child of this.children) {
        if (child.tagName === sel.toUpperCase()) out.push(child);
        out.push(...child.querySelectorAll(sel));
      }
      return out;
    }
    setAttribute() {}
  }

  const tray = new FakeEl('div');
  const trayHeaderBtn = new FakeEl('button');
  const trayTasks = new FakeEl('ul');
  const elements = {
    'room-upload-tray': tray,
    'room-upload-tray-toggle': trayHeaderBtn,
    'room-upload-tasks': trayTasks,
  };
  globalThis.document = {
    getElementById: id => elements[id],
    createElement: tag => new FakeEl(tag),
  };

  const reuploaded = [];
  const taskBase = {
    id: 'room-upload-1',
    room: 'abcdef123456',
    sourceName: 'match.mp4',
    start: 1,
    end: 5,
    status: 'completed',
    encodeProgress: 1,
    uploadProgress: 1,
    canCancel: false,
    canRetry: false,
    canReupload: false,
  };
  const queue = {
    snapshot: () => ({ target: null, rateMBps: 0, paused: false, tasks: [] }),
    reupload: id => reuploaded.push(id),
  };
  const ui = mountRoomUploadUI({
    queue,
    getSource: () => null,
    getRecord: () => null,
    getSelectedClip: () => null,
    getOutputSettings: () => ({}),
  });

  // Render completed task with 0 action buttons
  ui.renderTray({ target: null, rateMBps: 0, paused: false, tasks: [{ ...taskBase, canReupload: false }] });
  assert.equal(trayTasks.children.length, 1);
  assert.equal(trayTasks.children[0].querySelectorAll('button').length, 0);

  // Same status ('completed'), now 1 button (0 -> 1): must not throw TypeError and button must work
  ui.renderTray({
    target: { room: 'abcdef123456', nickname: 'Alice' },
    rateMBps: 0,
    paused: false,
    tasks: [{ ...taskBase, canReupload: true }],
  });
  const buttons = trayTasks.children[0].querySelectorAll('button');
  assert.equal(buttons.length, 1);
  buttons[0].onclick();
  assert.deepEqual(reuploaded, ['room-upload-1']);

  // Same status ('completed'), back to 0 buttons (1 -> 0): stale button must be removed
  ui.renderTray({ target: null, rateMBps: 0, paused: false, tasks: [{ ...taskBase, canReupload: false }] });
  assert.equal(trayTasks.children[0].querySelectorAll('button').length, 0);
});
