import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {test} from "node:test";
import {
  SHORTCUT_DEFINITIONS,
  getDialogShortcuts,
  getHintShortcuts,
  isMacPlatform,
  resolveShortcut,
} from "../web/shortcuts.mjs";

test("hint bar and full shortcut dialog derive consistent entries from the single registry", () => {
  const macHints = getHintShortcuts({mac: true});
  const winHints = getHintShortcuts({mac: false});
  const dialog = getDialogShortcuts();

  // Every hint item must correspond to an entry in the full dialog list.
  const dialogById = new Map(dialog.map(entry => [entry.id, entry]));
  for (const hint of macHints) {
    assert(dialogById.has(hint.id), `hint "${hint.id}" must exist in dialog shortcuts`);
  }

  // Required high-frequency actions are exposed directly on the hint bar.
  assert.deepEqual(
    macHints.map(item => [item.id, item.label, item.keycaps]),
    [
      ["playToggle", "播放/暂停", ["空格"]],
      ["stepFrame", "逐帧", ["←", "→"]],
      ["laserToggle", "激光笔", ["P"]],
      ["brushToggle", "画笔", ["B"]],
      ["brushUndo", "撤销", ["⌘Z"]],
      ["localMute", "静音", ["M"]],
      ["theater", "影院", ["T"]],
      ["fullscreen", "全屏", ["F"]],
      ["shortcuts", "全部", ["?"]],
    ]
  );

  // Non-Apple platforms render Ctrl+Z instead of ⌘Z from the same definition.
  assert.deepEqual(
    winHints.find(item => item.id === "brushUndo")?.keycaps,
    ["Ctrl+Z"]
  );

  // Full dialog retains every shortcut (including secondary ones) with exact readable labels.
  assert.deepEqual(
    dialog.map(item => [item.label, item.text]),
    [
      ["播放 / 暂停", "空格"],
      ["暂停时逐帧", "← / →"],
      ["前后跳转 1 秒", "Shift + ← / →"],
      ["前后跳转 5 秒", "J / L"],
      ["0.25× / 0.5× / 1× / 2×", "1 / 2 / 3 / 4"],
      ["开关激光笔", "P"],
      ["暂停时开关画笔", "B"],
      ["撤销我的上一笔", "Ctrl / ⌘ + Z"],
      ["清单内移动片段或分组", "Alt + ↑ / ↓"],
      ["本地静音", "M"],
      ["影院模式", "T"],
      ["全屏", "F"],
      ["关闭激光笔 / 退出影院", "Esc"],
      ["快捷键", "?"],
    ]
  );

  // Priority tiers are assigned on every non-dialog hint item for narrow-width collapse.
  const actionHints = macHints.filter(item => item.role !== "dialog");
  assert(actionHints.every(item => Number.isInteger(item.tier) && item.tier >= 1 && item.tier <= 4));
  assert.equal(macHints.find(item => item.id === "shortcuts")?.role, "dialog");
  assert.equal(SHORTCUT_DEFINITIONS.length, dialog.length);
});

test("isMacPlatform distinguishes Apple and non-Apple platform hints", () => {
  assert.equal(isMacPlatform({userAgentData: {platform: "macOS"}}), true);
  assert.equal(isMacPlatform({platform: "MacIntel"}), true);
  assert.equal(isMacPlatform({userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X)"}), true);
  assert.equal(isMacPlatform({userAgentData: {platform: "Windows"}}), false);
  assert.equal(isMacPlatform({platform: "Win32", userAgent: "Windows NT 10.0"}), false);
  assert.equal(isMacPlatform({platform: "Linux x86_64"}), false);
  assert.equal(isMacPlatform(null), false);
});

const baseState = {
  roomHidden: false,
  modalOpen: false,
  editable: false,
  controlsHidden: false,
  playing: false,
  focusedInteractive: false,
};

function keyEvent(key, extra = {}) {
  return {
    key,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    repeat: false,
    defaultPrevented: false,
    isComposing: false,
    ...extra,
  };
}

test("resolveShortcut dispatches every declared player and room binding accurately", () => {
  assert.deepEqual(resolveShortcut(keyEvent(" "), baseState), {
    id: "playToggle", type: "click", buttonId: "playToggle", preventDefault: true, wake: true,
  });
  assert.deepEqual(resolveShortcut(keyEvent("p"), baseState), {
    id: "laserToggle", type: "click", buttonId: "laserToggle", preventDefault: true, wake: true,
  });
  assert.deepEqual(resolveShortcut(keyEvent("P"), baseState), {
    id: "laserToggle", type: "click", buttonId: "laserToggle", preventDefault: true, wake: true,
  });
  assert.deepEqual(resolveShortcut(keyEvent("b"), baseState), {
    id: "brushToggle", type: "click", buttonId: "brushToggle", preventDefault: true, wake: true,
  });
  assert.deepEqual(resolveShortcut(keyEvent("m"), baseState), {
    id: "localMute", type: "click", buttonId: "localMute", preventDefault: true, wake: true,
  });
  assert.deepEqual(resolveShortcut(keyEvent("t"), baseState), {
    id: "theater", type: "click", buttonId: "theater", preventDefault: true, wake: true,
  });
  assert.deepEqual(resolveShortcut(keyEvent("f"), baseState), {
    id: "fullscreen", type: "click", buttonId: "fullscreen", preventDefault: true, wake: true,
  });
  assert.deepEqual(resolveShortcut(keyEvent("z", {ctrlKey: true}), baseState), {
    id: "brushUndo", type: "click", buttonId: "brushUndo", preventDefault: true, wake: false,
  });
  assert.deepEqual(resolveShortcut(keyEvent("Z", {metaKey: true}), baseState), {
    id: "brushUndo", type: "click", buttonId: "brushUndo", preventDefault: true, wake: false,
  });
  assert.deepEqual(resolveShortcut(keyEvent("?", {shiftKey: true}), {...baseState, controlsHidden: true}), {
    id: "shortcuts", type: "click", buttonId: "shortcuts", preventDefault: true, wake: false,
  });
  assert.deepEqual(resolveShortcut(keyEvent("ArrowLeft"), baseState), {
    id: "stepFrame", type: "command", command: "step", payload: {direction: -1}, preventDefault: true, wake: true,
  });
  assert.deepEqual(resolveShortcut(keyEvent("ArrowRight"), baseState), {
    id: "stepFrame", type: "command", command: "step", payload: {direction: 1}, preventDefault: true, wake: true,
  });
  assert.deepEqual(resolveShortcut(keyEvent("ArrowRight", {shiftKey: true}), {...baseState, playing: true}), {
    id: "seekSmall", type: "seek", delta: 1, preventDefault: true, wake: true,
  });
  assert.deepEqual(resolveShortcut(keyEvent("j"), {...baseState, playing: true}), {
    id: "seekLarge", type: "seek", delta: -5, preventDefault: true, wake: true,
  });
  assert.deepEqual(resolveShortcut(keyEvent("l"), {...baseState, playing: true}), {
    id: "seekLarge", type: "seek", delta: 5, preventDefault: true, wake: true,
  });
  assert.deepEqual(resolveShortcut(keyEvent("1"), baseState), {
    id: "playbackRate", type: "command", command: "set_rate", payload: {playbackRate: 0.25}, preventDefault: true, wake: true,
  });
  assert.deepEqual(resolveShortcut(keyEvent("4"), baseState), {
    id: "playbackRate", type: "command", command: "set_rate", payload: {playbackRate: 2}, preventDefault: true, wake: true,
  });
});

test("resolveShortcut enforces guards, modifier isolation, and repeat suppression", () => {
  // Playing state blocks frame-step arrows, allowing browser/other handling.
  assert.equal(resolveShortcut(keyEvent("ArrowRight"), {...baseState, playing: true}), null);
  // Controls hidden blocks player shortcuts, but ? still opens the dialog.
  assert.equal(resolveShortcut(keyEvent("p"), {...baseState, controlsHidden: true}), null);
  // Room hidden, open modal, editable inputs, composing, defaultPrevented, Alt combos all bail out.
  assert.equal(resolveShortcut(keyEvent("?"), {...baseState, roomHidden: true}), null);
  assert.equal(resolveShortcut(keyEvent("p"), {...baseState, modalOpen: true}), null);
  assert.equal(resolveShortcut(keyEvent("p"), {...baseState, editable: true}), null);
  assert.equal(resolveShortcut(keyEvent("p", {isComposing: true}), baseState), null);
  assert.equal(resolveShortcut(keyEvent("p", {defaultPrevented: true}), baseState), null);
  assert.equal(resolveShortcut(keyEvent("ArrowUp", {altKey: true}), baseState), null);
  // Browser modifier chords must not be hijacked.
  assert.equal(resolveShortcut(keyEvent("t", {metaKey: true}), baseState), null);
  assert.equal(resolveShortcut(keyEvent("f", {ctrlKey: true}), baseState), null);
  assert.equal(resolveShortcut(keyEvent("z", {ctrlKey: true, shiftKey: true}), baseState), null);
  assert.equal(resolveShortcut(keyEvent("p", {shiftKey: true}), baseState), null);
  assert.equal(resolveShortcut(keyEvent(" ", {shiftKey: true}), baseState), null);
  // Focused interactive elements keep native Space activation.
  assert.equal(resolveShortcut(keyEvent(" "), {...baseState, focusedInteractive: true}), null);
  // Holding down toggle keys prevents default scroll without repeating clicks.
  assert.deepEqual(resolveShortcut(keyEvent(" ", {repeat: true}), baseState), {
    id: "playToggle", type: "noop", preventDefault: true, wake: true,
  });
  assert.deepEqual(resolveShortcut(keyEvent("p", {repeat: true}), baseState), {
    id: "laserToggle", type: "noop", preventDefault: true, wake: true,
  });
  // Repeating frame step / undo stays active.
  assert.equal(resolveShortcut(keyEvent("ArrowRight", {repeat: true}), baseState)?.type, "command");
  assert.equal(resolveShortcut(keyEvent("z", {ctrlKey: true, repeat: true}), baseState)?.type, "click");
});

test("adding one declarative definition updates bindings, hint bar, and dialog together", () => {
  const custom = [
    ...SHORTCUT_DEFINITIONS,
    {
      id: "bookmark",
      label: "添加标记",
      hintLabel: "标记",
      hintTier: 2,
      keys: [{key: "k", display: "K"}],
      scope: "player",
      allowRepeat: false,
      action: {type: "click", buttonId: "bookmarkButton"},
    },
  ];
  assert(getHintShortcuts({definitions: custom}).some(item => item.id === "bookmark" && item.keycaps[0] === "K"));
  assert(getDialogShortcuts(custom).some(item => item.id === "bookmark" && item.text === "K"));
  assert.deepEqual(resolveShortcut(keyEvent("k"), baseState, custom), {
    id: "bookmark", type: "click", buttonId: "bookmarkButton", preventDefault: true, wake: true,
  });
});

test("index.html wires every shortcut button target and mounts #shortcutHints below .playback-toolbar", async () => {
  const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
  for (const def of SHORTCUT_DEFINITIONS) {
    if (def.action?.type === "click") {
      assert(
        html.includes(`id="${def.action.buttonId}"`),
        `index.html must contain target button #${def.action.buttonId}`
      );
    }
  }
  const controlsStart = html.indexOf('id="playbackControls"');
  const toolbarStart = html.indexOf('class="playback-toolbar"');
  const hintsStart = html.indexOf('id="shortcutHints"');
  const sidebarStart = html.indexOf('id="queue"');
  assert(controlsStart > 0 && toolbarStart > controlsStart, "playback toolbar must sit inside #playbackControls");
  assert(hintsStart > toolbarStart && hintsStart < sidebarStart, "#shortcutHints must sit below .playback-toolbar inside #playbackControls");
});
