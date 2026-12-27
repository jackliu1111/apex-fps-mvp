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
