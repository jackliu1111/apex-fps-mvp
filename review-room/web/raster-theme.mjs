import {
  initHeroParticleCanvas,
  initSmartTrailCanvas,
  observeSteppedReveals,
  playPixelWipe,
  svgBitmapText,
} from "./kinetic.mjs";

export const UI_MODE_KEY = "review-room.ui";
export const MOTION_PREF_KEY = "review-room.motion";

export function normalizeUiMode(value) {
  return value === "classic" || value === "raster" ? value : null;
}

export function resolveInitialUiMode(search = "", stored = null) {
  const params = new URLSearchParams(search);
  const fromUrl = normalizeUiMode(params.get("ui"));
  if (fromUrl) return fromUrl;
  const fromStorage = normalizeUiMode(stored);
  if (fromStorage) return fromStorage;
  return "raster";
}

export function resolveInitialMotion(stored = null, prefersReduced = false) {
  if (stored === "on") return true;
  if (stored === "off") return false;
  return !prefersReduced;
}

function readStorage(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {}
}

export function mountRasterTheme({isInRoom, isPlaying, isOverlayActive} = {}) {
  const root = document.documentElement;
  const body = document.body;
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  const themeColorMeta = document.querySelector('meta[name="theme-color"]');

  let uiMode = resolveInitialUiMode(location.search, readStorage(UI_MODE_KEY));
  let motionOn = resolveInitialMotion(readStorage(MOTION_PREF_KEY), Boolean(reduced?.matches));

  const modeToggleBtn = document.getElementById("uiModeToggle");
  const motionToggleBtn = document.getElementById("rasterMotionToggle");
  const heroCanvas = document.getElementById("hero-canvas");
  const heroCaption = document.getElementById("heroCycleCaption");
  const trailCanvas = document.getElementById("trail-canvas");
  const videoStage = document.getElementById("videoStage");
  const stageToolBanner = document.getElementById("stageToolBanner");
  const stageModeFlag = document.getElementById("stageModeFlag");

  // Mount crisp static 7x9 pixel SVG assets (hidden automatically in classic mode via CSS)
  const brandLogo = document.getElementById("rasterBrandLogo");
  if (brandLogo) {
    brandLogo.innerHTML = svgBitmapText("REVIEW/ROOM", {
      className: "brand-pixel-logo",
      cell: 3,
      gap: 1,
      ariaLabel: "REVIEW/ROOM",
    });
  }
  const kpiSpecs = [
    ["kpiFps", "60FPS"],
    ["kpiRates", "0.25-2×"],
    ["kpiP2p", "P2P"],
    ["kpiZero", "LOCAL"],
  ];
  for (const [id, label] of kpiSpecs) {
    const el = document.getElementById(id);
    if (el) el.innerHTML = svgBitmapText(label, {className: "kpi-pixel-svg", cell: 3});
  }

  const heroCtrl = initHeroParticleCanvas(heroCanvas, heroCaption, motionOn);
  const trailCtrl = initSmartTrailCanvas(
    trailCanvas,
    target => {
      if (uiMode !== "raster") return true;
      if (document.body.classList.contains("theater") || document.fullscreenElement) return true;
      if (document.querySelector("dialog[open]")) return true;
      if (isInRoom?.()) {
        if (isPlaying?.() || isOverlayActive?.()) return true;
        if (target instanceof Node && videoStage?.contains(target)) return true;
      }
      return false;
    },
    motionOn
  );

  function syncThemeColor() {
    if (!themeColorMeta) return;
    if (uiMode !== "raster") {
      themeColorMeta.setAttribute("content", "#fcfcfd");
      return;
    }
    themeColorMeta.setAttribute("content", isInRoom?.() ? "#0A0A0A" : "#F3ACF0");
  }

  function syncButtons() {
    if (modeToggleBtn) {
      const raster = uiMode === "raster";
      modeToggleBtn.setAttribute("aria-pressed", String(raster));
      modeToggleBtn.title = raster ? "切换到经典清爽界面" : "切换到新版 RASTER 界面";
      const label = modeToggleBtn.querySelector("span");
      if (label) label.textContent = raster ? "经典版" : "新版界面";
      else modeToggleBtn.textContent = raster ? "经典版" : "新版界面";
    }
    if (motionToggleBtn) {
      motionToggleBtn.hidden = uiMode !== "raster";
      motionToggleBtn.setAttribute("aria-pressed", String(motionOn));
      motionToggleBtn.textContent = motionOn ? "动效: 开" : "动效: 关";
      motionToggleBtn.title = motionOn ? "关闭像素与转场动效" : "开启像素与转场动效";
    }
  }

  function syncKinetic() {
    const raster = uiMode === "raster";
    const inRoom = Boolean(isInRoom?.());
    const entryEl = document.getElementById("entry");
    const entryVisible = Boolean(entryEl && !entryEl.hidden);
    heroCtrl.setMotion(motionOn);
    heroCtrl.setActive(raster && !inRoom && entryVisible);
    trailCtrl.setMotion(motionOn);
    trailCtrl.setEnabled(raster);
  }

  function applyMode(nextMode, {persist = false} = {}) {
    const normalized = normalizeUiMode(nextMode);
    if (!normalized) return;
    uiMode = normalized;
    if (persist) writeStorage(UI_MODE_KEY, uiMode);
    root.dataset.ui = uiMode;
    syncSurface(Boolean(isInRoom?.()));
    syncButtons();
    syncKinetic();
    window.dispatchEvent(new CustomEvent("review-ui-change", {detail: {mode: uiMode}}));
  }

  function applyMotion(nextMotion, {persist = false} = {}) {
    motionOn = Boolean(nextMotion);
    if (persist) writeStorage(MOTION_PREF_KEY, motionOn ? "on" : "off");
    root.classList.toggle("motion-on", motionOn);
    root.dataset.motion = motionOn ? "on" : "off";
    syncButtons();
    syncKinetic();
  }

  function syncSurface(inRoom) {
    if (uiMode === "raster") {
      body.dataset.surface = inRoom ? "ink" : "sodium";
    } else {
      delete body.dataset.surface;
    }
    syncThemeColor();
    syncKinetic();
  }

  if (modeToggleBtn) {
    modeToggleBtn.onclick = () => {
      applyMode(uiMode === "raster" ? "classic" : "raster", {persist: true});
    };
  }
  if (motionToggleBtn) {
    motionToggleBtn.onclick = () => {
      applyMotion(!motionOn, {persist: true});
    };
  }
  reduced?.addEventListener?.("change", () => {
    if (!readStorage(MOTION_PREF_KEY)) {
      applyMotion(!reduced.matches, {persist: false});
    }
  });

  observeSteppedReveals();
  applyMotion(motionOn, {persist: false});
  applyMode(uiMode, {persist: false});

  return {
    isRaster: () => uiMode === "raster",
    isMotionOn: () => motionOn,
    getMode: () => uiMode,
    setMode: (mode, opts) => applyMode(mode, opts),
    syncSurface,
    clearTrail: () => trailCtrl.clear(),
    wipe(onMidpoint, onDone) {
      if (uiMode !== "raster" || !motionOn) {
        onMidpoint();
        onDone?.();
        return false;
      }
      trailCtrl.clear();
      playPixelWipe(onMidpoint, motionOn, onDone);
      return true;
    },
    updateStageBanner({laserActive = false, brushActive = false} = {}) {
      if (!stageToolBanner || !stageModeFlag) return;
      if (laserActive) {
        stageModeFlag.textContent = "LASER // 激光笔已开启（移动指向 · Esc 退出）";
        stageModeFlag.className = "stage-mode-flag mono is-laser";
        stageToolBanner.hidden = false;
      } else if (brushActive) {
        stageModeFlag.textContent = "BRUSH // 暂停帧画笔已开启（拖拽圈画 · Ctrl/⌘+Z 撤销 · Esc 退出）";
        stageModeFlag.className = "stage-mode-flag mono is-brush";
        stageToolBanner.hidden = false;
      } else {
        stageToolBanner.hidden = true;
      }
    },
  };
}
