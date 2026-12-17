// RASTER/27 Kinetic & Pixel Bitmap Engine (Zero-dependency native ESM)
// Adapted for Apex Local Cut review-room with compositor-layer & idle-rAF discipline.

export const TRACK_COLORS = ["#D873B3", "#2BA676", "#A98BF7", "#2370E8"];
export const TRAIL_COLORS = ["#2370E8", "#D873B3", "#2BA676", "#A98BF7", "#FF5A5A"];

// 7x9 Pixel Bitmap Glyph Dictionary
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
  ":": [".", ".", "#", ".", ".", ".", "#", ".", "."],
  ".": [".", ".", ".", ".", ".", ".", ".", ".", "#"],
  "×": [".....", ".....", "#...#", ".#.#.", "..#..", ".#.#.", "#...#", ".....", "....."],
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

export function layoutGlyphLines(lines, gap = 1) {
  const cells = [];
  let maxCols = 0;
  let rowOffset = 0;

  for (let l = 0; l < lines.length; l++) {
    const str = String(lines[l]).toUpperCase();
    let colOffset = 0;
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      const glyph = GLYPHS[ch] || GLYPHS[" "];
      const w = glyph[0].length;
      for (let r = 0; r < glyph.length; r++) {
        const line = glyph[r];
        for (let c = 0; c < w; c++) {
          if (line[c] === "#") {
            cells.push({c: colOffset + c, r: rowOffset + r});
          }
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
    desktop: "REVIEW/ROOM",
    mobile: ["REVIEW/", "ROOM"],
    caption: "01 / REVIEW/ROOM — 多人帧级同步复盘工作台",
  },
  {
    desktop: "SYNC/PLAY",
    mobile: ["SYNC/", "PLAY"],
    caption: "02 / SYNC/PLAY — 0.25× 慢放到 2× 同步变速",
  },
  {
    desktop: "FRAME/01",
    mobile: ["FRAME/", "01"],
    caption: "03 / FRAME/01 — 暂停逐帧步进与缩略胶片",
  },
  {
    desktop: "DRAW/CALL",
    mobile: ["DRAW/", "CALL"],
    caption: "04 / DRAW/CALL — 实时激光笔与暂停帧战术画笔",
  },
];

export function initHeroParticleCanvas(canvas, captionEl, initialMotion) {
  if (!canvas) {
    return {destroy() {}, setMotion() {}, setActive() {}, cycleNext() {}};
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
  let destroyed = false;

  const isMobile = () => window.innerWidth < 768;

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

  function buildTarget(idx, scatterFromRandom) {
    const item = HERO_CYCLES[idx];
    if (captionEl) captionEl.textContent = item.caption;
    if (cssW <= 0 || cssH <= 0) return;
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

  function stopFrame() {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  }

  function scheduleFrame() {
    if (destroyed || !active || rafId || document.hidden) return;
    rafId = requestAnimationFrame(drawFrame);
  }

  function drawFrame(now) {
    rafId = 0;
    if (destroyed || !active || !ctx) return;
    if (canvas.offsetParent === null) return;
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
      if (active && canvas.offsetParent !== null && !document.hidden) {
        cycleNext();
      }
    }, 5200);
  }

  const onPointerMove = e => {
    if (!active || !motionOn) return;
    const rect = canvas.getBoundingClientRect();
    pointerX = e.clientX - rect.left;
    pointerY = e.clientY - rect.top;
    scheduleFrame();
  };
  const onPointerLeave = () => {
    pointerX = -9999;
    pointerY = -9999;
    if (active && motionOn) scheduleFrame();
  };
  const onClick = () => {
    if (!active) return;
    cycleNext();
    startAutoCycle();
  };
  const onResize = () => {
    if (!active) return;
    if (sizeCanvas()) buildTarget(cycleIdx, false);
  };
  const onVisibility = () => {
    if (document.hidden) {
      stopFrame();
    } else if (active) {
      scheduleFrame();
    }
  };

  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerleave", onPointerLeave);
  canvas.addEventListener("click", onClick);
  window.addEventListener("resize", onResize);
  document.addEventListener("visibilitychange", onVisibility);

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
      if (!wasActive || cssW <= 0) {
        requestAnimationFrame(() => {
          if (!active || destroyed) return;
          if (sizeCanvas()) {
            buildTarget(cycleIdx, !wasActive && particles.length === 0);
            startAutoCycle();
          }
        });
      } else {
        scheduleFrame();
        startAutoCycle();
      }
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
    cycleNext,
    destroy() {
      destroyed = true;
      stopFrame();
      window.clearInterval(autoTimer);
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerleave", onPointerLeave);
      canvas.removeEventListener("click", onClick);
      window.removeEventListener("resize", onResize);
      document.removeEventListener("visibilitychange", onVisibility);
    },
  };
}

// Full-screen Diagonal Pixel-Block Wipe (#wipe-canvas)
let wipeRunning = false;

export function playPixelWipe(onMidpoint, motionOn, onDone) {
  const canvas = document.getElementById("wipe-canvas");
  if (!motionOn || !canvas || wipeRunning) {
    onMidpoint();
    onDone?.();
    return;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    onMidpoint();
    onDone?.();
    return;
  }

  wipeRunning = true;
  const w = window.innerWidth;
  const h = window.innerHeight;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.hidden = false;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  canvas.classList.add("is-active");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const cell = w >= 768 ? 48 : 32;
  const cols = Math.ceil(w / cell);
  const rows = Math.ceil(h / cell);
  const maxDiag = cols + rows - 2 || 1;
  const start = performance.now();
  let swapped = false;

  function finish() {
    if (!swapped) {
      swapped = true;
      onMidpoint();
    }
    ctx.clearRect(0, 0, w, h);
    canvas.classList.remove("is-active");
    canvas.hidden = true;
    canvas.width = 0;
    canvas.height = 0;
    wipeRunning = false;
    onDone?.();
  }

  function step(now) {
    const elapsed = now - start;
    ctx.clearRect(0, 0, w, h);

    if (elapsed < 220) {
      const prog = elapsed / 220;
      const limit = prog * (maxDiag + 1);
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          if (c + r <= limit) {
            ctx.fillStyle = TRACK_COLORS[(c + r) % TRACK_COLORS.length];
            ctx.fillRect(c * cell, r * cell, cell, cell);
          }
        }
      }
      requestAnimationFrame(step);
    } else if (elapsed < 460) {
      if (!swapped) {
        swapped = true;
        onMidpoint();
      }
      const prog = (elapsed - 220) / 240;
      const limit = prog * (maxDiag + 1);
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          if (c + r > limit) {
            ctx.fillStyle = TRACK_COLORS[(c + r) % TRACK_COLORS.length];
            ctx.fillRect(c * cell, r * cell, cell, cell);
          }
        }
      }
      requestAnimationFrame(step);
    } else {
      finish();
    }
  }

  requestAnimationFrame(step);
}

// Smart Cursor Pixel Trail (#trail-canvas)
// Releases its backing store (hidden + 0x0) whenever idle or suppressed so it
// never introduces a compositor layer over video playback or theater mode.
export function initSmartTrailCanvas(canvas, shouldSuppress, initialMotion) {
  if (!canvas) {
    return {clear() {}, setMotion() {}, setEnabled() {}};
  }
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
      if (age < 140) {
        ctx.fillRect(c.gx * 16, c.gy * 16, 16, 16);
      } else if (age < 280) {
        ctx.fillRect(c.gx * 16 + 4, c.gy * 16 + 4, 8, 8);
      } else {
        ctx.fillRect(c.gx * 16 + 6, c.gy * 16 + 6, 4, 4);
      }
    }
    cells = alive;
    if (cells.length > 0) {
      rafId = requestAnimationFrame(tick);
    } else {
      release();
    }
  }

  const onPointerMove = e => {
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
    cells.push({
      gx,
      gy,
      born: performance.now(),
      color: TRAIL_COLORS[colorIdx++ % TRAIL_COLORS.length],
    });
    if (cells.length > 26) cells.shift();
    if (!rafId) rafId = requestAnimationFrame(tick);
  };

  window.addEventListener("resize", () => {
    if (cells.length > 0) ensureSized();
  });
  window.addEventListener("pointermove", onPointerMove, {passive: true});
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

export function observeSteppedReveals() {
  const els = document.querySelectorAll(".reveal-text, .reveal-block");
  if (!els.length) return;
  if (!("IntersectionObserver" in window)) {
    els.forEach(el => el.classList.add("is-shown"));
    return;
  }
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
  els.forEach(el => {
    el.classList.add("is-pending");
    io.observe(el);
  });
}
