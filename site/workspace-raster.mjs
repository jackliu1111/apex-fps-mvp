// RASTER/27 Ink Theme Controller for site/index.html (Local Clipping Workspace)
// Shares UI mode & motion preferences with site/landing.html via localStorage.

import {
  MOTION_PREF_KEY,
  UI_MODE_KEY,
  normalizeUiMode,
  readThemeStorage,
  resolveInitialMotion,
  resolveInitialUiMode,
  svgBitmapText,
  writeThemeStorage,
} from "./raster-shared.mjs";
import { getLang, onLanguageChange } from "./i18n.js";

export {
  UI_MODE_KEY as WORKSPACE_UI_KEY,
  MOTION_PREF_KEY as WORKSPACE_MOTION_KEY,
  normalizeUiMode,
  resolveInitialMotion,
  resolveInitialUiMode,
  svgBitmapText,
};

export function mountWorkspaceRaster() {
  if (typeof document === "undefined") return null;
  const root = document.documentElement;
  const body = document.body;
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  const themeColorMeta = document.querySelector('meta[name="theme-color"]');

  let uiMode = resolveInitialUiMode(location.search, readThemeStorage(UI_MODE_KEY));
  let motionOn = resolveInitialMotion(readThemeStorage(MOTION_PREF_KEY), Boolean(reduced?.matches));

  const modeBtn = document.getElementById("ui-mode-toggle");
  const motionBtn = document.getElementById("raster-motion-toggle");
  const brandLogo = document.getElementById("workspace-raster-logo");

  if (brandLogo) {
    brandLogo.innerHTML = svgBitmapText("LOCAL/CUT", {
      className: "brand-pixel-logo",
      cell: 3,
      gap: 1,
      ariaLabel: "LOCAL/CUT",
    });
  }

  const isEn = () => getLang() === "en";

  function syncLabels() {
    const en = isEn();
    const raster = uiMode === "raster";
    if (modeBtn) {
      modeBtn.setAttribute("aria-pressed", String(raster));
      modeBtn.textContent = raster ? (en ? "Classic" : "经典版") : (en ? "New UI" : "新版界面");
      modeBtn.title = raster
        ? (en ? "Switch to classic light workbench" : "切换到经典清爽界面")
        : (en ? "Switch to new dark workbench" : "切换到新版界面");
      modeBtn.setAttribute("aria-label", modeBtn.title);
    }
    if (motionBtn) {
      motionBtn.hidden = !raster;
      motionBtn.setAttribute("aria-pressed", String(motionOn));
      motionBtn.textContent = en ? (motionOn ? "Motion: ON" : "Motion: OFF") : (motionOn ? "动效: 开" : "动效: 关");
      motionBtn.title = en ? "Toggle crisp UI motion effects" : "开关界面微交互动效";
      motionBtn.setAttribute("aria-label", motionBtn.title);
    }
  }

  function applyMode(nextMode, { persist = false } = {}) {
    const normalized = normalizeUiMode(nextMode);
    if (!normalized) return;
    uiMode = normalized;
    if (persist) writeThemeStorage(UI_MODE_KEY, uiMode);
    root.dataset.ui = uiMode;
    if (body) {
      if (uiMode === "raster") body.dataset.surface = "ink";
      else delete body.dataset.surface;
    }
    if (themeColorMeta) {
      themeColorMeta.setAttribute("content", uiMode === "raster" ? "#0A0A0A" : "#f8f9fa");
    }
    syncLabels();
    window.dispatchEvent(new CustomEvent("workspace-ui-change", { detail: { mode: uiMode } }));
  }

  function applyMotion(nextMotion, { persist = false } = {}) {
    motionOn = Boolean(nextMotion);
    if (persist) writeThemeStorage(MOTION_PREF_KEY, motionOn ? "on" : "off");
    root.classList.toggle("motion-on", motionOn);
    root.dataset.motion = motionOn ? "on" : "off";
    syncLabels();
  }

  if (modeBtn) {
    modeBtn.addEventListener("click", () => {
      applyMode(uiMode === "raster" ? "classic" : "raster", { persist: true });
    });
  }
  if (motionBtn) {
    motionBtn.addEventListener("click", () => {
      applyMotion(!motionOn, { persist: true });
    });
  }

  onLanguageChange(syncLabels);

  reduced?.addEventListener?.("change", () => {
    if (!readThemeStorage(MOTION_PREF_KEY)) {
      applyMotion(!reduced.matches, { persist: false });
    }
  });

  window.addEventListener("storage", (event) => {
    if (event.key === UI_MODE_KEY) {
      const next = normalizeUiMode(event.newValue);
      if (next && next !== uiMode) applyMode(next, { persist: false });
    } else if (event.key === MOTION_PREF_KEY) {
      const next = resolveInitialMotion(event.newValue, Boolean(reduced?.matches));
      if (next !== motionOn) applyMotion(next, { persist: false });
    }
  });

  applyMotion(motionOn, { persist: false });
  applyMode(uiMode, { persist: false });

  return {
    getMode: () => uiMode,
    isRaster: () => uiMode === "raster",
    isMotionOn: () => motionOn,
    setMode: (mode, opts) => applyMode(mode, opts),
  };
}

if (typeof document !== "undefined") {
  mountWorkspaceRaster();
}
