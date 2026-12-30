import {icon} from "./icons.mjs";
import {getDialogShortcuts, getHintShortcuts, resolveShortcut} from "./shortcuts.mjs";

const byId = id => document.getElementById(id);
export const shortcuts = getDialogShortcuts().map(item => [item.label, item.text]);

function renderDialogShortcuts(container) {
  if (!container) return;
  const fragment = document.createDocumentFragment();
  for (const item of getDialogShortcuts()) {
    const dt = document.createElement("dt");
    const dd = document.createElement("dd");
    dt.textContent = item.label;
    for (const token of item.tokens) {
      if (token.kbd) {
        const kbd = document.createElement("kbd");
        kbd.textContent = token.kbd;
        dd.append(kbd);
      } else {
        dd.append(document.createTextNode(token.sep));
      }
    }
    fragment.append(dt, dd);
  }
  container.replaceChildren(fragment);
}

function appendKeycaps(parent, keycaps) {
  for (const cap of keycaps) {
    const kbd = document.createElement("kbd");
    kbd.textContent = cap;
    parent.append(kbd);
  }
}

function renderShortcutHints(container, onOpenDialog) {
  if (!container) return;
  const fragment = document.createDocumentFragment();
  for (const item of getHintShortcuts()) {
    if (item.role === "dialog") {
      const more = document.createElement("button");
      more.type = "button";
      more.id = "shortcutHintsMore";
      more.className = "subtle shortcut-hints-more";
      more.dataset.shortcutId = item.id;
      more.setAttribute("aria-label", "查看全部快捷键");
      more.setAttribute("aria-haspopup", "dialog");
      more.title = `查看全部快捷键 (${item.keycaps.join(" / ")})`;
      appendKeycaps(more, item.keycaps);
      const label = document.createElement("span");
      label.className = "shortcut-hint-more-label";
      label.textContent = item.label;
      more.append(label);
      more.onclick = onOpenDialog;
      fragment.append(more);
      continue;
    }

    const chip = document.createElement("span");
    chip.className = "shortcut-hint";
    chip.dataset.shortcutId = item.id;
    chip.dataset.tier = String(item.tier);
    const keys = document.createElement("span");
    keys.className = "shortcut-hint-keys";
    appendKeycaps(keys, item.keycaps);
    const label = document.createElement("span");
    label.className = "shortcut-hint-label";
    label.textContent = item.label;
    chip.append(keys, label);
    fragment.append(chip);
  }
  container.replaceChildren(fragment);
}

export function mountViewing({command, position, showNotice}) {
  const cinema = byId("cinema");
  const theater = byId("theater");
  const fullscreen = byId("fullscreen");
  let playing = false, idleTimer;
  const expanded = () => document.fullscreenElement === cinema;
  const wide = () => document.body.classList.contains("theater");

  function wake() {
    clearTimeout(idleTimer);
    cinema.classList.remove("idle");
    if (playing && (wide() || expanded())) {
      idleTimer = setTimeout(() => {
        if (!byId("playbackControls").matches(":hover") && !document.querySelector("dialog[open]")) {
          cinema.classList.add("idle");
        }
      }, 2400);
    }
  }
  function setTheater(value) {
    document.body.classList.toggle("theater", value);
    theater.setAttribute("aria-pressed", String(value));
    theater.setAttribute("aria-label", value ? "退出影院模式" : "影院模式");
    wake();
  }
  theater.onclick = () => setTheater(!wide());
  fullscreen.disabled = !document.fullscreenEnabled;
  fullscreen.onclick = async () => {
    try {
      if (expanded()) await document.exitFullscreen();
      else await cinema.requestFullscreen();
    } catch {
      showNotice("当前浏览器无法切换全屏，可使用影院模式");
    }
  };
  document.addEventListener("fullscreenchange", () => {
    icon(fullscreen, expanded() ? "shrink" : "expand");
    fullscreen.setAttribute("aria-pressed", String(expanded()));
    fullscreen.setAttribute("aria-label", expanded() ? "退出全屏" : "全屏");
    theater.disabled = expanded();
    wake();
  });
  cinema.addEventListener("pointermove", event => {
    if (event.target === byId("laserCanvas") && event.target.dataset.active === "true") return;
    wake();
  });
  for (const type of ["pointerdown", "focusin"]) cinema.addEventListener(type, wake);

  renderDialogShortcuts(byId("keys"));
  renderShortcutHints(byId("shortcutHints"), () => byId("shortcuts")?.click());

  document.addEventListener("keydown", event => {
    const roomHidden = byId("room").hidden || cinema.hidden;
    const modalOpen = Boolean(document.querySelector("dialog[open], :popover-open"));
    if (event.defaultPrevented || event.isComposing || event.altKey || roomHidden || modalOpen) return;
    const target = event.target;
    const editable = Boolean(target?.closest?.("input, select, textarea, [contenteditable=true]"));
    const key = event.key.toLowerCase();
    if (key === "escape") {
      if (editable) return;
      if (byId("laserToggle")?.getAttribute("aria-pressed") === "true") {
        event.preventDefault();
        byId("laserToggle").click();
        wake();
        return;
      }
      if (wide() && !expanded()) {
        setTheater(false);
        return;
      }
    }
    const resolved = resolveShortcut(event, {
      roomHidden,
      modalOpen,
      editable,
      controlsHidden: byId("playbackControls").hidden,
      playing,
      focusedInteractive: Boolean(target?.closest?.("button,a,summary")?.matches(":focus-visible")),
    });
    if (!resolved) return;
    if (resolved.type === "click") byId(resolved.buttonId)?.click();
    else if (resolved.type === "seek") command("seek", {mediaTime: position() + resolved.delta});
    else if (resolved.type === "command") command(resolved.command, resolved.payload);
    if (resolved.preventDefault) event.preventDefault();
    if (resolved.wake) wake();
  });

  return function updateView(active, running) {
    if (!active) {
      if (wide()) setTheater(false);
      if (expanded()) document.exitFullscreen().catch(() => {});
    }
    if (playing === running) return;
    playing = running;
    cinema.classList.toggle("running", playing);
    wake();
  };
}
