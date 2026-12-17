// RASTER/27 Kinetic Engine + Gray-Release Theme Toggle for site/landing.html
// Self-contained zero-dependency native ESM for Cloudflare Pages static hosting.

export const LANDING_UI_KEY = "apex-landing.ui";
export const LANDING_MOTION_KEY = "apex-landing.motion";

export const TRACK_COLORS = ["#D873B3", "#2BA676", "#A98BF7", "#2370E8"];
export const TRAIL_COLORS = ["#2370E8", "#D873B3", "#2BA676", "#A98BF7", "#FF5A5A"];

const GLYPHS = {
  "0": [".#####.", "#.....#", "#....##", "#...#.#", "#..#..#", "#.#...#", "##....#", "#.....#", ".#####."],
  "1": ["...#...", "..##...", ".#.#...", "...#...", "...#...", "...#...", "...#...", "...#...", ".#####."],
  "2": [".#####.", "#.....#", "......#", ".....#.", "...##..", "..#....", ".#.....", "#......", "#######"],
  "3": [".#####.", "#.....#", "......#", "......#", "..####.", "......#", "......#", "#.....#", ".#####."],
  "4": ["....##.", "...#.#.", "..#..#.", ".#...#.", "#....#.", "#######", ".....#.", ".....#.", ".....#."],
  "5": ["#######", "#......", "#......", "######.", "......#", "......#", "......#", "#.....#", ".#####."],
  "6": ["..####.", ".#.....", "#......", "#......", "######.", "#.....#", "#.....#", "#.....#", ".#####."],
  "7": ["#######", "......#", ".....#.", "....#..", "...#...", "...#...", "..#....", "..#....", "..#...."],
  "8": [".#####.", "#.....#", "#.....#", "#.....#", ".#####.", "#.....#", "#.....#", "#.....#", ".#####."],
  "9": [".#####.", "#.....#", "#.....#", "#.....#", ".######", "......#", "......#", ".....#.", ".####.."],
  "/": ["....##", "....#.", "....#.", "...#..", "...#..", "..#...", "..#...", ".#....", "##...."],
  "-": [".....", ".....", ".....", ".....", "#####", ".....", ".....", ".....", "....."],
  ".": [".", ".", ".", ".", ".", ".", ".", ".", "#"],
  " ": ["...", "...", "...", "...", "...", "...", "...", "...", "..."],
  "A": ["..###..", ".#...#.", "#.....#", "#.....#", "#.....#", "#######", "#.....#", "#.....#", "#.....#"],
  "B": ["######.", "#.....#", "#.....#", "#.....#", "######.", "#.....#", "#.....#", "#.....#", "######."],
  "C": [".#####.", "#.....#", "#......", "#......", "#......", "#......", "#......", "#.....#", ".#####."],
  "D": ["#####..", "#....#.", "#.....#", "#.....#", "#.....#", "#.....#", "#.....#", "#....#.", "#####.."],
  "E": ["#######", "#......", "#......", "#......", "######.", "#......", "#......", "#......", "#######"],
  "F": ["#######", "#......", "#......", "#......", "######.", "#......", "#......", "#......", "#......"],
  "G": [".#####.", "#.....#", "#......", "#......", "#..####", "#.....#", "#.....#", "#.....#", ".#####."],
  "H": ["#.....#", "#.....#", "#.....#", "#.....#", "#######", "#.....#", "#.....#", "#.....#", "#.....#"],
  "I": [".#####.", "...#...", "...#...", "...#...", "...#...", "...#...", "...#...", "...#...", ".#####."],
  "K": ["#.....#", "#....#.", "#...#..", "#..#...", "###....", "#..#...", "#...#..", "#....#.", "#.....#"],
  "L": ["#......", "#......", "#......", "#......", "#......", "#......", "#......", "#......", "#######"],
  "M": ["#.....#", "##...##", "#.#.#.#", "#..#..#", "#.....#", "#.....#", "#.....#", "#.....#", "#.....#"],
  "N": ["#.....#", "##....#", "#.#...#", "#..#..#", "#...#.#", "#....##", "#.....#", "#.....#", "#.....#"],
  "O": [".#####.", "#.....#", "#.....#", "#.....#", "#.....#", "#.....#", "#.....#", "#.....#", ".#####."],
  "P": ["######.", "#.....#", "#.....#", "#.....#", "######.", "#......", "#......", "#......", "#......"],
  "R": ["######.", "#.....#", "#.....#", "#.....#", "######.", "#...#..", "#....#.", "#.....#", "#.....#"],
  "S": [".#####.", "#.....#", "#......", "#......", ".#####.", "......#", "......#", "#.....#", ".#####."],
  "T": ["#######", "...#...", "...#...", "...#...", "...#...", "...#...", "...#...", "...#...", "...#..."],
  "U": ["#.....#", "#.....#", "#.....#", "#.....#", "#.....#", "#.....#", "#.....#", "#.....#", ".#####."],
  "V": ["#.....#", "#.....#", "#.....#", "#.....#", "#.....#", ".#...#.", ".#...#.", "..#.#..", "...#..."],
  "W": ["#.....#", "#.....#", "#.....#", "#.....#", "#..#..#", "#..#..#", "#.#.#.#", "##...##", "#.....#"],
  "X": ["#.....#", ".#...#.", "..#.#..", "...#...", "...#...", "...#...", "..#.#..", ".#...#.", "#.....#"],
  "Y": ["#.....#", "#.....#", ".#...#.", "..#.#..", "...#...", "...#...", "...#...", "...#...", "...#..."],
  "Z": ["#######", "......#", ".....#.", "....#..", "...#...", "..#....", ".#.....", "#......", "#######"],
};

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

export function layoutGlyphLines(lines, gap = 1) {
  const cells = [];
  let maxCols = 0;
  let rowOffset = 0;

  for (let l = 0; l < lines.length; l++) {
    const str = String(lines[l]).toUpperCase();
    let colOffset = 0;
    for (let i = 0; i < str.length; i++) {
      const glyph = GLYPHS[str[i]] || GLYPHS[" "];
      const w = glyph[0].length;
      for (let r = 0; r < glyph.length; r++) {
        const line = glyph[r];
        for (let c = 0; c < w; c++) {
          if (line[c] === "#") cells.push({c: colOffset + c, r: rowOffset + r});
        }
      }
      colOffset += w + gap;
    }
    const lineWidth = Math.max(0, colOffset - gap);
    if (lineWidth > maxCols) maxCols = lineWidth;
    rowOffset += 11;
  }

  return {
    cols: Math.max(1, maxCols),
    rows: Math.max(9, lines.length * 9 + Math.max(0, lines.length - 1) * 2),
    cells,
  };
}

export function svgBitmapText(text, opts = {}) {
  const cell = opts.cell ?? 3;
  const gap = opts.gap ?? 1;
  const color = opts.color ?? "currentColor";
  const layout = layoutGlyphLines([text], gap);
  const vbW = layout.cols * cell;
  const vbH = layout.rows * cell;

  const byRow = new Map();
  for (const pt of layout.cells) {
    let arr = byRow.get(pt.r);
    if (!arr) {
      arr = [];
      byRow.set(pt.r, arr);
    }
    arr.push(pt.c);
  }

  const rects = [];
  for (const [r, cols] of byRow.entries()) {
    cols.sort((a, b) => a - b);
    let i = 0;
    while (i < cols.length) {
      const start = cols[i];
      let span = 1;
      while (i + span < cols.length && cols[i + span] === start + span) span++;
      rects.push(`<rect x="${start * cell}" y="${r * cell}" width="${span * cell}" height="${cell}"/>`);
      i += span;
    }
  }

  const clsAttr = opts.className ? ` class="${opts.className}"` : "";
  const ariaAttr = opts.ariaLabel
    ? ` role="img" aria-label="${opts.ariaLabel}"`
    : ` aria-hidden="true"`;

  return `<svg${clsAttr} viewBox="0 0 ${vbW} ${vbH}" fill="${color}" shape-rendering="crispEdges"${ariaAttr}>${rects.join("")}</svg>`;
}

const HERO_CYCLES = [
  {
    desktop: "LOCAL/CUT",
    mobile: ["LOCAL/", "CUT"],
    captionZh: "01 / LOCAL/CUT — 浏览器本地枪声选片与快剪工作区",
    captionEn: "01 / LOCAL/CUT — Local Browser Gunfire Clipping Workspace",
  },
  {
    desktop: "ZERO/UPLOAD",
    mobile: ["ZERO/", "UPLOAD"],
    captionZh: "02 / ZERO/UPLOAD — 几十 GB 游戏原盘 0 字节上传直读",
    captionEn: "02 / ZERO/UPLOAD — Stream Multi-GB Raw Captures with Zero Upload",
  },
  {
    desktop: "AUTO/FIRE",
    mobile: ["AUTO/", "FIRE"],
    captionZh: "03 / AUTO/FIRE — 4 组声音图层可视化 · 0.1 秒级微调切点",
    captionEn: "03 / AUTO/FIRE — 4 Audio Prediction Layers · 0.1s Precision Trim",
  },
  {
    desktop: "TEAM/SYNC",
    mobile: ["TEAM/", "SYNC"],
    captionZh: "04 / TEAM/SYNC — 联机复盘房同步慢放、激光笔与暂停标注",
    captionEn: "04 / TEAM/SYNC — Online Synced Review Room, Laser & Pause Brush",
  },
];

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

function initHeroCanvas(canvas, captionEl, initialMotion, getLang) {
  if (!canvas) {
    return {setActive() {}, setMotion() {}, syncCaption() {}};
  }
  const ctx = canvas.getContext("2d");
  let motionOn = Boolean(initialMotion);
  let active = false;
  let cycleIdx = 0;
  let particles = [];
  let cssW = 0;
  let cssH = 0;
  let dpr = 1;
  let cellSize = 10;
  let morphStart = performance.now();
  let pointerX = -9999;
  let pointerY = -9999;
  let rafId = 0;
  let autoTimer = 0;

  const isMobile = () => window.innerWidth < 768;

  function syncCaption() {
    if (!captionEl) return;
    const item = HERO_CYCLES[cycleIdx];
    captionEl.textContent = getLang() === "en" ? item.captionEn : item.captionZh;
  }

  function sizeCanvas() {
    const rect = canvas.getBoundingClientRect();
    cssW = rect.width;
    cssH = rect.height;
    if (cssW <= 0 || cssH <= 0) return false;
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    const targetW = Math.round(cssW * dpr);
    const targetH = Math.round(cssH * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return true;
  }

  function stopFrame() {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  }

  function scheduleFrame() {
    if (!active || rafId || document.hidden) return;
    rafId = requestAnimationFrame(drawFrame);
  }

  function buildTarget(idx, scatterFromRandom) {
    syncCaption();
    if (cssW <= 0 || cssH <= 0) return;
    const item = HERO_CYCLES[idx];
    const lines = isMobile() ? item.mobile : [item.desktop];
    const layout = layoutGlyphLines(lines, 1);

    const padX = 4;
    const padY = 4;
    const availW = Math.max(10, cssW - padX * 2);
    const availH = Math.max(10, cssH - padY * 2);
    cellSize = Math.max(3, Math.floor(Math.min(availW / layout.cols, availH / layout.rows)));
    const gridW = layout.cols * cellSize;
    const gridH = layout.rows * cellSize;
    const offsetX = Math.floor((cssW - gridW) / 2);
    const offsetY = Math.floor((cssH - gridH) / 2);

    const next = [];
    for (let i = 0; i < layout.cells.length; i++) {
      const cell = layout.cells[i];
      const tx = offsetX + cell.c * cellSize;
      const ty = offsetY + cell.r * cellSize;
      const prev = particles[i % Math.max(1, particles.length)];
      const sx = scatterFromRandom || !prev ? Math.random() * cssW : prev.x;
      const sy = scatterFromRandom || !prev ? Math.random() * cssH : prev.y;
      const isAccent = ((cell.c * 13 + cell.r * 7 + idx * 5) % 41) === 0;
      const color = isAccent ? TRACK_COLORS[(cell.c + idx) % TRACK_COLORS.length] : "#0A0A0A";
      next.push({
        x: motionOn ? sx : tx,
        y: motionOn ? sy : ty,
        sx,
        sy,
        tx,
        ty,
        ox: 0,
        oy: 0,
        delay: (cell.c / Math.max(1, layout.cols)) * 220,
        color,
      });
    }
    particles = next;
    morphStart = performance.now();
    scheduleFrame();
  }

  function drawFrame(now) {
    rafId = 0;
    if (!active || !ctx || canvas.offsetParent === null) return;
    if (cssW <= 0 || cssH <= 0) {
      if (!sizeCanvas()) return;
      buildTarget(cycleIdx, false);
    }

    ctx.clearRect(0, 0, cssW, cssH);
    const elapsed = now - morphStart;
    const dur = 760;
    let needsMore = false;

    for (let i = 0; i < particles.length; i++) {
      const p = particles[i];
      if (!motionOn) {
        p.x = p.tx;
        p.y = p.ty;
        p.ox = 0;
        p.oy = 0;
      } else {
        const raw = Math.max(0, Math.min(1, (elapsed - p.delay) / dur));
        if (raw < 1) needsMore = true;
        const stepped = Math.round(raw * 12) / 12;
        const ease = 1 - Math.pow(1 - stepped, 3);
        const bx = p.sx + (p.tx - p.sx) * ease;
        const by = p.sy + (p.ty - p.sy) * ease;

        const dx = bx - pointerX;
        const dy = by - pointerY;
        const dist = Math.hypot(dx, dy);
        const radius = cellSize * 8;
        if (dist < radius && dist > 0.1) {
          const force = (1 - dist / radius) * cellSize * 2.4;
          p.ox += ((dx / dist) * force - p.ox) * 0.25;
          p.oy += ((dy / dist) * force - p.oy) * 0.25;
          needsMore = true;
        } else if (Math.abs(p.ox) > 0.15 || Math.abs(p.oy) > 0.15) {
          p.ox *= 0.82;
          p.oy *= 0.82;
          needsMore = true;
        } else {
          p.ox = 0;
          p.oy = 0;
        }

        p.x = bx + p.ox;
        p.y = by + p.oy;
      }

      ctx.fillStyle = p.color;
      ctx.fillRect(Math.round(p.x), Math.round(p.y), Math.max(2, cellSize - 1), Math.max(2, cellSize - 1));
    }

    if (motionOn && (needsMore || pointerX > -1000)) {
      scheduleFrame();
    }
  }

  function cycleNext() {
    cycleIdx = (cycleIdx + 1) % HERO_CYCLES.length;
    if (sizeCanvas()) buildTarget(cycleIdx, false);
  }

  function startAutoCycle() {
    window.clearInterval(autoTimer);
    if (!active || !motionOn) return;
    autoTimer = window.setInterval(() => {
      if (active && canvas.offsetParent !== null && !document.hidden) cycleNext();
    }, 5200);
  }

  canvas.addEventListener("pointermove", e => {
    if (!active || !motionOn) return;
    const rect = canvas.getBoundingClientRect();
    pointerX = e.clientX - rect.left;
    pointerY = e.clientY - rect.top;
    scheduleFrame();
  });
  canvas.addEventListener("pointerleave", () => {
    pointerX = -9999;
    pointerY = -9999;
    if (active && motionOn) scheduleFrame();
  });
  canvas.addEventListener("click", () => {
    if (!active) return;
    cycleNext();
    startAutoCycle();
  });
  window.addEventListener("resize", () => {
    if (active && sizeCanvas()) buildTarget(cycleIdx, false);
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopFrame();
    else if (active) scheduleFrame();
  });

  return {
    setActive(nextActive) {
      const wasActive = active;
      active = Boolean(nextActive);
      if (!active) {
        stopFrame();
        window.clearInterval(autoTimer);
        pointerX = -9999;
        pointerY = -9999;
        if (canvas.width) canvas.width = 0;
        if (canvas.height) canvas.height = 0;
        cssW = cssH = 0;
        return;
      }
      requestAnimationFrame(() => {
        if (!active) return;
        if (sizeCanvas()) {
          buildTarget(cycleIdx, !wasActive && particles.length === 0);
          startAutoCycle();
        }
      });
    },
    setMotion(on) {
      motionOn = Boolean(on);
      if (active && sizeCanvas()) {
        buildTarget(cycleIdx, false);
        startAutoCycle();
      } else {
        window.clearInterval(autoTimer);
      }
    },
    syncCaption,
  };
}

function initSmartTrail(canvas, shouldSuppress, initialMotion) {
  if (!canvas) return {clear() {}, setMotion() {}, setEnabled() {}};
  const ctx = canvas.getContext("2d");
  let motionOn = Boolean(initialMotion);
  let enabled = false;
  let cells = [];
  let colorIdx = 0;
  let lastKey = "";
  let rafId = 0;

  function ensureSized() {
    const w = window.innerWidth;
    const h = window.innerHeight;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const targetW = Math.max(1, Math.round(w * dpr));
    const targetH = Math.max(1, Math.round(h * dpr));
    if (canvas.hidden) canvas.hidden = false;
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function release() {
    cells = [];
    lastKey = "";
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (!canvas.hidden) canvas.hidden = true;
    if (canvas.width) canvas.width = 0;
    if (canvas.height) canvas.height = 0;
  }

  function tick(now) {
    rafId = 0;
    if (!ctx || !enabled || !motionOn || shouldSuppress(null)) {
      release();
      return;
    }
    ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
    const alive = [];
    for (let i = 0; i < cells.length; i++) {
      const c = cells[i];
      const age = now - c.born;
      if (age >= 420) continue;
      alive.push(c);
      ctx.fillStyle = c.color;
      if (age < 140) ctx.fillRect(c.gx * 16, c.gy * 16, 16, 16);
      else if (age < 280) ctx.fillRect(c.gx * 16 + 4, c.gy * 16 + 4, 8, 8);
      else ctx.fillRect(c.gx * 16 + 6, c.gy * 16 + 6, 4, 4);
    }
    cells = alive;
    if (cells.length > 0) rafId = requestAnimationFrame(tick);
    else release();
  }

  window.addEventListener("pointermove", e => {
    if (!enabled || !motionOn || e.pointerType !== "mouse") return;
    if (shouldSuppress(e.target)) {
      if (cells.length > 0 || !canvas.hidden) release();
      return;
    }
    const gx = Math.floor(e.clientX / 16);
    const gy = Math.floor(e.clientY / 16);
    const key = `${gx}:${gy}`;
    if (key === lastKey) return;
    lastKey = key;
    ensureSized();
    cells.push({gx, gy, born: performance.now(), color: TRAIL_COLORS[colorIdx++ % TRAIL_COLORS.length]});
    if (cells.length > 26) cells.shift();
    if (!rafId) rafId = requestAnimationFrame(tick);
  }, {passive: true});

  window.addEventListener("resize", () => {
    if (cells.length > 0) ensureSized();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) release();
  });

  release();
  return {
    clear: release,
    setMotion(on) {
      motionOn = Boolean(on);
      if (!motionOn) release();
    },
    setEnabled(on) {
      enabled = Boolean(on);
      if (!enabled) release();
    },
  };
}

export function mountLandingRaster() {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  const themeColorMeta = document.querySelector('meta[name="theme-color"]');

  let uiMode = resolveInitialUiMode(location.search, readStorage(LANDING_UI_KEY));
  let motionOn = resolveInitialMotion(readStorage(LANDING_MOTION_KEY), Boolean(reduced?.matches));

  const modeBtn = document.getElementById("ui-mode-toggle");
  const motionBtn = document.getElementById("raster-motion-toggle");
  const heroCanvas = document.getElementById("landing-hero-canvas");
  const heroCaption = document.getElementById("landing-hero-caption");
  const trailCanvas = document.getElementById("trail-canvas");
  const showcaseShell = document.querySelector(".workbench-shell");
  const walkMedia = document.querySelector(".walkthrough-media");

  const getLang = () => (root.lang === "en" ? "en" : "zh");

  // Mount static 7x9 pixel SVGs
  const brandLogo = document.getElementById("landing-raster-logo");
  if (brandLogo) {
    brandLogo.innerHTML = svgBitmapText("LOCAL/CUT", {
      className: "brand-pixel-logo",
      cell: 3,
      gap: 1,
      ariaLabel: "LOCAL/CUT",
    });
  }
  const kpiSpecs = [
    ["landing-kpi-upload", "0 BYTE"],
    ["landing-kpi-codec", "WEBCODECS"],
    ["landing-kpi-layers", "4 LAYERS"],
    ["landing-kpi-disk", "LOCAL FS"],
  ];
  for (const [id, text] of kpiSpecs) {
    const el = document.getElementById(id);
    if (el) el.innerHTML = svgBitmapText(text, {className: "kpi-pixel-svg", cell: 3});
  }

  const heroCtrl = initHeroCanvas(heroCanvas, heroCaption, motionOn, getLang);
  const trailCtrl = initSmartTrail(
    trailCanvas,
    target => {
      if (uiMode !== "raster") return true;
      if (target instanceof Node) {
        if (showcaseShell?.contains(target) || walkMedia?.contains(target)) return true;
      }
      return false;
    },
    motionOn
  );

  function syncLabels() {
    const en = getLang() === "en";
    const raster = uiMode === "raster";
    if (modeBtn) {
      modeBtn.setAttribute("aria-pressed", String(raster));
      modeBtn.textContent = raster ? (en ? "Classic" : "经典版") : (en ? "RASTER" : "新版界面");
      modeBtn.title = raster
        ? (en ? "Switch to classic pixel-anime theme" : "切换到经典像素动漫界面")
        : (en ? "Switch to new RASTER theme" : "切换到新版 RASTER 界面");
    }
    if (motionBtn) {
      motionBtn.hidden = !raster;
      motionBtn.setAttribute("aria-pressed", String(motionOn));
      motionBtn.textContent = en ? (motionOn ? "Motion: ON" : "Motion: OFF") : (motionOn ? "动效: 开" : "动效: 关");
      motionBtn.title = en ? "Toggle pixel motion effects" : "开关像素与微交互动效";
    }
    heroCtrl.syncCaption();
  }

  function applyMode(nextMode, {persist = false} = {}) {
    const normalized = normalizeUiMode(nextMode);
    if (!normalized) return;
    uiMode = normalized;
    if (persist) writeStorage(LANDING_UI_KEY, uiMode);
    root.dataset.ui = uiMode;
    if (themeColorMeta) {
      themeColorMeta.setAttribute("content", uiMode === "raster" ? "#F3ACF0" : "#f6f8ff");
    }
    heroCtrl.setActive(uiMode === "raster");
    trailCtrl.setEnabled(uiMode === "raster");
    syncLabels();
    // Rebuild timeline widths cleanly after surface switch
    window.dispatchEvent(new Event("resize"));
  }

  function applyMotion(nextMotion, {persist = false} = {}) {
    motionOn = Boolean(nextMotion);
    if (persist) writeStorage(LANDING_MOTION_KEY, motionOn ? "on" : "off");
    root.classList.toggle("motion-on", motionOn);
    root.dataset.motion = motionOn ? "on" : "off";
    heroCtrl.setMotion(motionOn);
    trailCtrl.setMotion(motionOn);
    syncLabels();
  }

  if (modeBtn) {
    modeBtn.addEventListener("click", () => {
      applyMode(uiMode === "raster" ? "classic" : "raster", {persist: true});
    });
  }
  if (motionBtn) {
    motionBtn.addEventListener("click", () => {
      applyMotion(!motionOn, {persist: true});
    });
  }
  window.addEventListener("landing-lang-change", syncLabels);
  reduced?.addEventListener?.("change", () => {
    if (!readStorage(LANDING_MOTION_KEY)) applyMotion(!reduced.matches, {persist: false});
  });

  // Stepped reveals
  const reveals = document.querySelectorAll(".reveal-text");
  if (reveals.length && "IntersectionObserver" in window) {
    const io = new IntersectionObserver(
      entries => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            entry.target.classList.remove("is-pending");
            entry.target.classList.add("is-shown");
            io.unobserve(entry.target);
          }
        }
      },
      {threshold: 0.1}
    );
    reveals.forEach(el => {
      el.classList.add("is-pending");
      io.observe(el);
    });
  }

  applyMotion(motionOn, {persist: false});
  applyMode(uiMode, {persist: false});
}

if (typeof document !== "undefined") {
  mountLandingRaster();
}
