// Single declarative source of truth for review-room keyboard shortcuts:
// drives key dispatch, the persistent bottom shortcut hint bar, and #shortcutDialog.

export const SHORTCUT_DEFINITIONS = [
  {
    id: "playToggle",
    label: "播放 / 暂停",
    hintLabel: "播放/暂停",
    hintTier: 1,
    keys: [{key: " ", display: "空格"}],
    scope: "player",
    skipFocusedInteractive: true,
    allowRepeat: false,
    action: {type: "click", buttonId: "playToggle"},
  },
  {
    id: "stepFrame",
    label: "暂停时逐帧",
    hintLabel: "逐帧",
    hintTier: 2,
    keys: [
      {key: "arrowleft", display: "←", payload: {direction: -1}},
      {key: "arrowright", display: "→", payload: {direction: 1}},
    ],
    scope: "player",
    pausedOnly: true,
    allowRepeat: true,
    action: {type: "command", command: "step"},
  },
  {
    id: "seekSmall",
    label: "前后跳转 1 秒",
    keys: [
      {key: "arrowleft", display: "←", payload: {delta: -1}},
      {key: "arrowright", display: "→", payload: {delta: 1}},
    ],
    modifiers: {shift: true},
    scope: "player",
    allowRepeat: true,
    action: {type: "seek"},
  },
  {
    id: "seekLarge",
    label: "前后跳转 5 秒",
    keys: [
      {key: "j", display: "J", payload: {delta: -5}},
      {key: "l", display: "L", payload: {delta: 5}},
    ],
    scope: "player",
    allowRepeat: true,
    action: {type: "seek"},
  },
  {
    id: "playbackRate",
    label: "0.25× / 0.5× / 1× / 2×",
    keys: [
      {key: "1", display: "1", payload: {playbackRate: 0.25}},
      {key: "2", display: "2", payload: {playbackRate: 0.5}},
      {key: "3", display: "3", payload: {playbackRate: 1}},
      {key: "4", display: "4", payload: {playbackRate: 2}},
    ],
    scope: "player",
    allowRepeat: true,
    action: {type: "command", command: "set_rate"},
  },
  {
    id: "laserToggle",
    label: "开关激光笔",
    hintLabel: "激光笔",
    hintTier: 1,
    keys: [{key: "p", display: "P"}],
    scope: "player",
    allowRepeat: false,
    action: {type: "click", buttonId: "laserToggle"},
  },
  {
    id: "brushToggle",
    label: "暂停时开关画笔",
    hintLabel: "画笔",
    hintTier: 1,
    keys: [{key: "b", display: "B"}],
    scope: "player",
    allowRepeat: false,
    action: {type: "click", buttonId: "brushToggle"},
  },
  {
    id: "brushUndo",
    label: "撤销我的上一笔",
    hintLabel: "撤销",
    hintTier: 3,
    keys: [{key: "z", display: "Z"}],
    modifiers: {primary: true},
    scope: "player",
    allowRepeat: true,
    action: {type: "click", buttonId: "brushUndo"},
  },
  {
    id: "queueMove",
    label: "清单内移动片段或分组",
    keys: [
      {key: "arrowup", display: "↑"},
      {key: "arrowdown", display: "↓"},
    ],
    modifiers: {alt: true},
    scope: "queue",
    action: null,
  },
  {
    id: "localMute",
    label: "本地静音",
    hintLabel: "静音",
    hintTier: 3,
    keys: [{key: "m", display: "M"}],
    scope: "player",
    allowRepeat: false,
    action: {type: "click", buttonId: "localMute"},
  },
  {
    id: "theater",
    label: "影院模式",
    hintLabel: "影院",
    hintTier: 4,
    keys: [{key: "t", display: "T"}],
    scope: "player",
    allowRepeat: false,
    action: {type: "click", buttonId: "theater"},
  },
  {
    id: "fullscreen",
    label: "全屏",
    hintLabel: "全屏",
    hintTier: 4,
    keys: [{key: "f", display: "F"}],
    scope: "player",
    allowRepeat: false,
    action: {type: "click", buttonId: "fullscreen"},
  },
  {
    id: "escape",
    label: "关闭激光笔 / 退出影院",
    keys: [{key: "escape", display: "Esc"}],
    scope: "room",
    action: null,
  },
  {
    id: "shortcuts",
    label: "快捷键",
    hintLabel: "全部",
    hintRole: "dialog",
    keys: [{key: "?", display: "?"}],
    modifiers: {shift: "optional"},
    scope: "room",
    allowRepeat: false,
    action: {type: "click", buttonId: "shortcuts"},
  },
];

export function isMacPlatform(nav = globalThis.navigator) {
  const platform = nav?.userAgentData?.platform || nav?.platform || nav?.userAgent || "";
  return /mac|iphone|ipad|ipod/i.test(platform);
}

function buildDialogTokens(def) {
  const tokens = [];
  const mods = def.modifiers || {};
  if (mods.primary) tokens.push({kbd: "Ctrl"}, {sep: " / "}, {kbd: "⌘"}, {sep: " + "});
  if (mods.alt) tokens.push({kbd: "Alt"}, {sep: " + "});
  if (mods.shift === true) tokens.push({kbd: "Shift"}, {sep: " + "});
  def.keys.forEach((entry, index) => {
    if (index > 0) tokens.push({sep: " / "});
    tokens.push({kbd: entry.display});
  });
  return tokens;
}

export function getDialogShortcuts(definitions = SHORTCUT_DEFINITIONS) {
  return definitions.map(def => {
    const tokens = buildDialogTokens(def);
    const text = tokens.map(token => token.kbd ?? token.sep).join("");
    return {
      id: def.id,
      label: def.label,
      tokens,
      text,
    };
  });
}

export function getHintShortcuts({mac = isMacPlatform(), definitions = SHORTCUT_DEFINITIONS} = {}) {
  const items = [];
  for (const def of definitions) {
    if (def.hintTier == null && def.hintRole !== "dialog") continue;
    const keycaps = def.modifiers?.primary
      ? def.keys.map(entry => (mac ? `⌘${entry.display}` : `Ctrl+${entry.display}`))
      : def.keys.map(entry => entry.display);
    items.push({
      id: def.id,
      label: def.hintLabel || def.label,
      keycaps,
      tier: def.hintTier ?? null,
      role: def.hintRole || "hint",
    });
  }
  return items;
}

function matchesModifiers(event, modifiers = {}) {
  const hasPrimary = Boolean(event.ctrlKey || event.metaKey);
  if (Boolean(modifiers.primary) !== hasPrimary) return false;
  if (Boolean(modifiers.alt) !== Boolean(event.altKey)) return false;
  if (modifiers.shift === true) return Boolean(event.shiftKey);
  if (modifiers.shift === "optional") return true;
  return !event.shiftKey;
}

export function resolveShortcut(event, state, definitions = SHORTCUT_DEFINITIONS) {
  if (
    !event ||
    event.defaultPrevented ||
    event.isComposing ||
    event.altKey ||
    state.roomHidden ||
    state.modalOpen ||
    state.editable
  ) {
    return null;
  }

  const key = String(event.key || "").toLowerCase();
  for (const def of definitions) {
    if (!def.action) continue;
    if (def.scope === "player" && state.controlsHidden) continue;
    if (def.pausedOnly && state.playing) continue;
    if (def.skipFocusedInteractive && state.focusedInteractive) continue;
    if (!matchesModifiers(event, def.modifiers)) continue;
    const match = def.keys.find(entry => entry.key === key);
    if (!match) continue;

    const wake = def.scope === "player" && !def.modifiers?.primary;
    if (event.repeat && def.allowRepeat === false) {
      return {id: def.id, type: "noop", preventDefault: true, wake};
    }
    if (def.action.type === "click") {
      return {id: def.id, type: "click", buttonId: def.action.buttonId, preventDefault: true, wake};
    }
    if (def.action.type === "seek") {
      return {id: def.id, type: "seek", delta: match.payload.delta, preventDefault: true, wake};
    }
    if (def.action.type === "command") {
      return {
        id: def.id,
        type: "command",
        command: def.action.command,
        payload: match.payload,
        preventDefault: true,
        wake,
      };
    }
  }
  return null;
}
