import {icon} from "./icons.mjs";

const byId = id => document.getElementById(id);
export const shortcuts = [
  ["播放 / 暂停", "空格"], ["暂停时逐帧", "← / →"], ["前后跳转 1 秒", "Shift + ← / →"],
  ["前后跳转 5 秒", "J / L"], ["0.25× / 0.5× / 1× / 2×", "1 / 2 / 3 / 4"],
  ["开关激光笔", "P"], ["暂停时开关画笔", "B"], ["撤销我的上一笔", "Ctrl / ⌘ + Z"],
  ["清单内移动片段或分组", "Alt + ↑ / ↓"], ["本地静音", "M"], ["影院模式", "T"], ["全屏", "F"], ["快捷键", "?"],
];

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
  for (const type of ["pointermove", "pointerdown", "focusin"]) cinema.addEventListener(type, wake);
  for (const [label, key] of shortcuts) {
    const dt = document.createElement("dt"), dd = document.createElement("dd");
    dt.textContent = label;
    dd.textContent = key;
    byId("keys").append(dt, dd);
  }

  const buttons = {b: "brushToggle", p: "laserToggle", f: "fullscreen", t: "theater", m: "localMute", " ": "playToggle"};
  document.addEventListener("keydown", event => {
    if (event.defaultPrevented || event.isComposing || event.altKey || byId("room").hidden ||
        document.querySelector("dialog[open], :popover-open")) return;
    const key = event.key.toLowerCase();
    if (key === "escape") {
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
    if (event.target.closest("input, select, textarea, [contenteditable=true]")) return;
    if (key === "?" && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      byId("shortcuts").click();
      return;
    }
    if (byId("playbackControls").hidden) return;
    if (event.ctrlKey || event.metaKey) {
      if (key === "z" && !event.shiftKey) {
        event.preventDefault();
        byId("brushUndo").click();
      }
      return;
    }
    if (key === " " && event.target.closest("button,a,summary")?.matches(":focus-visible")) return;
    const direction = ["arrowleft", "j"].includes(key) ? -1 : 1;
    if (key === "arrowleft" || key === "arrowright") {
      if (event.shiftKey) command("seek", {mediaTime: position() + direction});
      else if (!playing) command("step", {direction});
      else return;
    } else if (event.shiftKey) return;
    else if (key === "j" || key === "l") command("seek", {mediaTime: position() + direction * 5});
    else if (/^[1-4]$/.test(key)) command("set_rate", {playbackRate: [0.25, 0.5, 1, 2][Number(key) - 1]});
    else if (Object.hasOwn(buttons, key)) {
      if (!event.repeat) byId(buttons[key]).click();
    } else return;
    event.preventDefault();
    wake();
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
