import { t } from './i18n.js';
import { buildAimReviewAnalysis } from './aim-review-engine.mjs';
import { extractAimReviewSession } from './aim-review-extractor.mjs';

const MAX_BITMAP_CACHE = 12;

function getStateMeta(state) {
  switch (state) {
    case 'on_target':  return { label: t('aim_state_on_target'),  short: t('aim_short_on_target'),  color: '#16a34a', videoColor: '#38e589', idle: false };
    case 'lag':        return { label: t('aim_state_lag'),        short: t('aim_short_lag'),        color: '#dc2626', videoColor: '#ff4d5e', idle: false };
    case 'overshoot':  return { label: t('aim_state_overshoot'),  short: t('aim_short_overshoot'),  color: '#ea580c', videoColor: '#ff9f43', idle: false };
    case 'aim_high':   return { label: t('aim_state_aim_high'),   short: t('aim_short_aim_high'),   color: '#9333ea', videoColor: '#d67bff', idle: false };
    case 'aim_low':    return { label: t('aim_state_aim_low'),    short: t('aim_short_aim_low'),    color: '#0284c7', videoColor: '#38d9ff', idle: false };
    case 'not_firing': return { label: t('aim_state_not_firing'), short: t('aim_short_not_firing'), color: '#71717a', videoColor: '#a1a1aa', idle: true };
    case 'off_gate':   return { label: t('aim_state_off_gate'),   short: t('aim_short_off_gate'),   color: '#71717a', videoColor: '#94a3b8', idle: true };
    default:           return { label: t('aim_state_no_target'),  short: t('aim_short_no_target'),  color: '#71717a', videoColor: '#94a3b8', idle: true };
  }
}

function getFiringModeLabel(mode) {
  switch (mode) {
    case 'hud+audio': return t('aim_firing_mode_hud_audio');
    case 'hud':       return t('aim_firing_mode_hud');
    case 'audio':     return t('aim_firing_mode_audio');
    default:          return t('aim_firing_mode_none');
  }
}

function drawArrow(ctx, x1, y1, x2, y2, color, lw) {
  const head = 7;
  const ang = Math.atan2(y2 - y1, x2 - x1);
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = lw;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(x2, y2);
  ctx.lineTo(x2 - head * Math.cos(ang - Math.PI / 6), y2 - head * Math.sin(ang - Math.PI / 6));
  ctx.lineTo(x2 - head * Math.cos(ang + Math.PI / 6), y2 - head * Math.sin(ang + Math.PI / 6));
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function syncCanvasSize(canvas, cssW, cssH) {
  const dpr = Math.max(1, Math.min(window.devicePixelRatio || 1, 2));
  const w = Math.max(1, Math.round(cssW * dpr));
  const h = Math.max(1, Math.round(cssH * dpr));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { w: cssW, h: cssH, ctx };
}

/**
 * Create the ephemeral Aim Review floating window controller.
 * Nothing is stored to disk/IndexedDB/localStorage; closing frees all frames and bitmaps.
 */
export function createAimReviewModal({ root, MB, onOpen = () => {}, onClose = () => {} }) {
  if (!root) throw new Error('Aim review floating window root element is required');

  const $ = (sel) => root.querySelector(sel);
  const dragHandle = $('[data-aim-drag-handle]');
  const elMeta = $('[data-aim-meta]');
  const elKpiRow = $('[data-aim-kpis]');
  const elLoading = $('[data-aim-loading]');
  const elProgressFill = $('[data-aim-progress-fill]');
  const elProgressMeta = $('[data-aim-progress-meta]');
  const elEmpty = $('[data-aim-empty]');
  const elEmptyTitle = $('[data-aim-empty-title]');
  const elEmptyDesc = $('[data-aim-empty-desc]');
  const elWorkspace = $('[data-aim-workspace]');

  const stageCanvas = $('[data-aim-stage-canvas]');
  const radarCanvas = $('[data-aim-radar-canvas]');
  const timelineCanvas = $('[data-aim-timeline-canvas]');
  const timelineBox = $('[data-aim-timeline-box]');

  const elStatePill = $('[data-aim-state-pill]');
  const elMetricPill = $('[data-aim-metric-pill]');
  const elRadarDesc = $('[data-aim-radar-desc]');
  const elTimelineLegend = $('[data-aim-timeline-legend]');
  const elMissStrip = $('[data-aim-miss-strip]');

  const btnExpand = $('[data-aim-expand]');
  const btnClose = $('[data-aim-close]');
  const btnCancel = $('[data-aim-cancel]');
  const btnEmptyClose = $('[data-aim-empty-close]');
  const btnShowAll = $('[data-aim-show-all]');
  const btnPlay = $('[data-aim-play]');
  const btnPrev = $('[data-aim-prev]');
  const btnNext = $('[data-aim-next]');
  const btnLoop = $('[data-aim-loop]');

  const optFiringOnly = $('[data-aim-opt="firingOnly"]');
  const optTether = $('[data-aim-opt="tether"]');
  const optVel = $('[data-aim-opt="vel"]');
  const optPip = $('[data-aim-opt="pip"]');
  const optGunWeight = $('[data-aim-opt="gunWeight"]');

  let openState = false;
  let activeKey = null;
  let abortController = null;
  let session = null; // { analysis, rawInput, previewBlobs, previewWidth, previewHeight, window }
  let bitmapCache = new Map(); // frameIdx -> ImageBitmap (LRU)
  let chipEntries = [];

  let firingOnly = optFiringOnly ? Boolean(optFiringOnly.checked) : true;
  let expanded = false;
  let curFrame = 0;
  let playing = false;
  let playbackSpeed = 0.25;
  let loopEnabled = true;
  let radarMode = 'alignedH';
  let timelineAxis = 'y';
  let rafId = null;
  let playAnchorWallMs = 0;
  let playAnchorVideoSec = 0;
  let draggingTimeline = false;
  let renderToken = 0;

  // Floating window drag state
  let dragState = null;

  function clampFloatingPosition({ fitFull = false } = {}) {
    if (!openState || root.dataset.positioned !== 'true') return;
    const rect = root.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 10;
    const maxLeft = Math.max(margin, vw - Math.min(rect.width, vw - margin * 2) - margin);
    const minLeft = fitFull ? margin : Math.min(margin, -(rect.width - 160));
    const maxTop = fitFull
      ? Math.max(margin, vh - Math.min(rect.height, vh - margin * 2) - margin)
      : Math.max(margin, vh - 56);
    const curLeft = parseFloat(root.style.left) || rect.left;
    const curTop = parseFloat(root.style.top) || rect.top;
    const nextLeft = Math.max(minLeft, Math.min(maxLeft, curLeft));
    const nextTop = Math.max(margin, Math.min(maxTop, curTop));
    root.style.left = `${Math.round(nextLeft)}px`;
    root.style.top = `${Math.round(nextTop)}px`;
  }

  function resetFloatingPosition() {
    delete root.dataset.positioned;
    root.style.left = '';
    root.style.top = '';
  }

  function updateExpandButton() {
    root.dataset.size = expanded ? 'expanded' : 'compact';
    if (btnExpand) {
      const lbl = expanded ? t('aim_compact_aria') : t('aim_expand_aria');
      btnExpand.setAttribute('aria-label', lbl);
      btnExpand.title = lbl;
    }
  }

  function clearBitmapCache() {
    for (const bmp of bitmapCache.values()) {
      try { bmp.close?.(); } catch {}
    }
    bitmapCache.clear();
  }

  function stopPlayback() {
    playing = false;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    updatePlayButton();
  }

  function updatePlayButton() {
    if (btnPlay) btnPlay.textContent = playing ? t('aim_pause_btn') : t('aim_play_btn');
  }

  function updateLoopButton() {
    if (!btnLoop) return;
    btnLoop.classList.toggle('active', loopEnabled);
    btnLoop.textContent = loopEnabled ? t('aim_loop_on') : t('aim_loop_off');
  }

  function setSpeed(spd) {
    playbackSpeed = spd;
    root.querySelectorAll('[data-aim-speed]').forEach((b) => {
      b.classList.toggle('active', Number(b.dataset.aimSpeed) === spd);
    });
    if (playing && session) {
      playAnchorWallMs = performance.now();
      playAnchorVideoSec = session.analysis.frames[curFrame]?.t ?? 0;
    }
  }

  function updateRadarDesc() {
    if (!elRadarDesc) return;
    const key = radarMode === 'aligned2d'
      ? 'aim_radar_desc_2d'
      : radarMode === 'alignedH'
        ? 'aim_radar_desc_h'
        : 'aim_radar_desc_raw';
    elRadarDesc.textContent = t(key);
  }

  function updateTimelineLegend() {
    if (!elTimelineLegend) return;
    const showFiringBand = Boolean(session?.analysis?.meta?.firingOnly && session?.analysis?.meta?.firingMode !== 'none');
    const firingItem = showFiringBand
      ? `<span class="aim-legend-item"><span class="aim-swatch aim-swatch-firing"></span> ${t('aim_legend_firing_band')}</span>`
      : '';
    if (timelineAxis === 'err') {
      elTimelineLegend.innerHTML = `
        <span class="aim-legend-item"><span class="aim-swatch aim-swatch-err"></span> ${t('aim_legend_err_curve')}</span>
        <span class="aim-legend-item"><span class="aim-swatch aim-swatch-thresh"></span> ${t('aim_legend_err_thresh')}</span>
        ${firingItem}
        <span class="aim-legend-item"><span class="aim-swatch aim-swatch-gun"></span> ${t('aim_legend_gun_bars')}</span>
      `;
    } else {
      const axisLabel = timelineAxis === 'y' ? t('aim_legend_axis_y') : t('aim_legend_axis_x');
      elTimelineLegend.innerHTML = `
        <span class="aim-legend-item"><span class="aim-swatch aim-swatch-target"></span> ${t('aim_legend_target_curve', { axis: axisLabel })}</span>
        <span class="aim-legend-item"><span class="aim-swatch aim-swatch-aim"></span> ${t('aim_legend_aim_curve')}</span>
        <span class="aim-legend-item"><span class="aim-swatch aim-swatch-miss-area"></span> ${t('aim_legend_miss_area')}</span>
        <span class="aim-legend-item"><span class="aim-swatch aim-swatch-hit-area"></span> ${t('aim_legend_hit_area')}</span>
        ${firingItem}
        <span class="aim-legend-item"><span class="aim-swatch aim-swatch-gun"></span> ${t('aim_legend_gun_bars')}</span>
      `;
    }
  }

  async function getFrameBitmap(idx) {
    if (!session || idx < 0 || idx >= session.previewBlobs.length) return null;
    if (bitmapCache.has(idx)) {
      const bmp = bitmapCache.get(idx);
      bitmapCache.delete(idx);
      bitmapCache.set(idx, bmp);
      return bmp;
    }
    const blob = session.previewBlobs[idx];
    if (!blob) return null;
    const bmp = await createImageBitmap(blob);
    if (!session || !openState) {
      try { bmp.close?.(); } catch {}
      return null;
    }
    bitmapCache.set(idx, bmp);
    while (bitmapCache.size > MAX_BITMAP_CACHE) {
      const oldestKey = bitmapCache.keys().next().value;
      const oldBmp = bitmapCache.get(oldestKey);
      bitmapCache.delete(oldestKey);
      try { oldBmp?.close?.(); } catch {}
    }
    return bmp;
  }

  function renderStageWithBitmap(idx, bmp) {
    if (!session || !stageCanvas) return;
    const rect = stageCanvas.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;
    const { w, h, ctx } = syncCanvasSize(stageCanvas, rect.width, rect.height);
    ctx.clearRect(0, 0, w, h);

    if (bmp) {
      ctx.drawImage(bmp, 0, 0, w, h);
    }

    const DATA = session.analysis;
    const s = DATA.frames[idx];
    if (!s) return;
    const sm = getStateMeta(s.state);
    const sx = w / DATA.meta.width;
    const sy = h / DATA.meta.height;
    const cx = DATA.meta.crosshair[0] * sx;
    const cy = DATA.meta.crosshair[1] * sy;
    const isIdle = sm.idle || !s.target;

    if (elStatePill) {
      elStatePill.textContent = sm.label;
      elStatePill.dataset.idle = String(isIdle);
      if (isIdle) {
        elStatePill.style.color = '';
        elStatePill.style.borderColor = '';
      } else {
        elStatePill.style.color = sm.color;
        elStatePill.style.borderColor = `${sm.color}55`;
      }
    }
    if (elMetricPill) {
      if (isIdle) {
        elMetricPill.textContent = t('aim_live_metric_idle', {
          frame: String(idx).padStart(3, '0'),
          time: s.sourceTime.toFixed(2),
          gun: Math.round(s.gunScore * 100),
        });
      } else {
        const errMag = Math.hypot(s.errNorm[0], s.errNorm[1]);
        elMetricPill.textContent = t('aim_live_metric', {
          frame: String(idx).padStart(3, '0'),
          time: s.sourceTime.toFixed(2),
          err: errMag.toFixed(2),
          gun: Math.round(s.gunScore * 100),
        });
      }
    }

    // Center crosshair (quiet when non-firing/no-target, crisp when tracking)
    ctx.save();
    ctx.strokeStyle = isIdle ? 'rgba(255, 255, 255, 0.55)' : 'rgba(255, 255, 255, 0.90)';
    ctx.lineWidth = 1.5;
    const r = 9;
    ctx.beginPath();
    ctx.moveTo(cx - r, cy); ctx.lineTo(cx - 3, cy);
    ctx.moveTo(cx + 3, cy); ctx.lineTo(cx + r, cy);
    ctx.moveTo(cx, cy - r); ctx.lineTo(cx, cy - 3);
    ctx.moveTo(cx, cy + 3); ctx.lineTo(cx, cy + r);
    ctx.stroke();
    ctx.restore();

    // Suppress all target overlays on non-firing / no-target frames
    if (!s.target) return;

    const [bx, by, bw, bh] = Array.isArray(s.targetBox) && s.targetBox.length === 4 ? s.targetBox : s.target.bbox;
    const [ax, ay] = s.target.anchor;
    const rx = bx * sx;
    const ry = by * sy;
    const rw = bw * sx;
    const rh = bh * sy;
    const tax = ax * sx;
    const tay = ay * sy;
    const gunBoost = optGunWeight?.checked ? (0.4 + 0.6 * s.gunScore) : 1.0;
    const vc = sm.videoColor;
    const isPropagated = s.targetSource === 'propagated' || Boolean(s.target.interpolated);

    // Target box & hitbox ellipse
    ctx.save();
    ctx.strokeStyle = vc;
    ctx.globalAlpha = s.inGate ? (0.55 + 0.45 * gunBoost) : 0.35;
    ctx.lineWidth = s.state === 'on_target' ? 1.8 : 2.2;
    if (isPropagated) ctx.setLineDash([4, 3]);
    ctx.strokeRect(rx, ry, rw, rh);
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.ellipse(tax, tay, rw * 0.5, rh * 0.5, 0, 0, Math.PI * 2);
    ctx.fillStyle = s.state === 'on_target' ? 'rgba(56,229,137,0.16)' : 'rgba(255,77,94,0.12)';
    ctx.fill();
    ctx.fillStyle = vc;
    ctx.beginPath();
    ctx.arc(tax, tay, 3.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // Error tether
    const errMag = Math.hypot(s.errNorm[0], s.errNorm[1]);
    if (optTether?.checked && s.inGate) {
      const isMiss = s.state !== 'on_target';
      ctx.save();
      ctx.strokeStyle = vc;
      ctx.lineWidth = isMiss ? (2.0 + 2.0 * gunBoost) : 1.2;
      ctx.globalAlpha = isMiss ? (0.65 + 0.35 * gunBoost) : 0.45;
      if (isMiss) {
        ctx.shadowColor = vc;
        ctx.shadowBlur = 7;
      }
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(tax, tay);
      ctx.stroke();

      if (isMiss && Math.hypot(cx - tax, cy - tay) > 16) {
        const mx = (cx + tax) * 0.5 + 10;
        const my = (cy + tay) * 0.5 - 8;
        const txt = `${sm.short} ${errMag.toFixed(1)}×`;
        ctx.shadowBlur = 0;
        ctx.font = '600 11px "Inter", -apple-system, BlinkMacSystemFont, sans-serif';
        const tw = ctx.measureText(txt).width + 10;
        ctx.fillStyle = 'rgba(20, 22, 25, 0.84)';
        ctx.fillRect(mx - 4, my - 12, tw, 17);
        ctx.strokeStyle = vc;
        ctx.lineWidth = 1;
        ctx.strokeRect(mx - 4, my - 12, tw, 17);
        ctx.fillStyle = vc;
        ctx.fillText(txt, mx + 1, my);
      }
      ctx.restore();
    }

    // Target world velocity arrow
    if (optVel?.checked) {
      const [vtx, vtyUp] = s.velTarget;
      if (Math.hypot(vtx, vtyUp) > 30) {
        const scale = 0.13 * sx;
        drawArrow(ctx, tax, tay, tax + vtx * scale, tay - vtyUp * scale, '#38d9ff', 2.2);
      }
    }

    // Target-Stabilized 2.5x Zoom PiP
    if (optPip?.checked && bmp) {
      const pipSize = Math.min(184, Math.max(122, Math.round(w * 0.23)));
      const pad = 10;
      const px0 = w - pipSize - pad;
      const py0 = pad;

      const srcCropOrig = Math.round(DATA.meta.height * 0.305);
      let sx0 = ax - srcCropOrig * 0.5;
      let sy0 = ay - srcCropOrig * 0.5;
      sx0 = Math.max(0, Math.min(DATA.meta.width - srcCropOrig, sx0));
      sy0 = Math.max(0, Math.min(DATA.meta.height - srcCropOrig, sy0));

      const bmpScaleX = bmp.width / DATA.meta.width;
      const bmpScaleY = bmp.height / DATA.meta.height;

      ctx.save();
      ctx.fillStyle = '#141619';
      ctx.fillRect(px0 - 2, py0 - 2, pipSize + 4, pipSize + 4);
      ctx.beginPath();
      ctx.rect(px0, py0, pipSize, pipSize);
      ctx.clip();

      ctx.drawImage(
        bmp,
        sx0 * bmpScaleX,
        sy0 * bmpScaleY,
        srcCropOrig * bmpScaleX,
        srcCropOrig * bmpScaleY,
        px0,
        py0,
        pipSize,
        pipSize,
      );

      const zoom = pipSize / srcCropOrig;
      const pbx = px0 + (bx - sx0) * zoom;
      const pby = py0 + (by - sy0) * zoom;
      ctx.strokeStyle = vc;
      ctx.lineWidth = 1.6;
      ctx.strokeRect(pbx, pby, bw * zoom, bh * zoom);

      const trailFrames = Math.max(12, Math.round(DATA.meta.fps * 0.35));
      const pTax = px0 + (ax - sx0) * zoom;
      const pTay = py0 + (ay - sy0) * zoom;
      for (let k = Math.max(0, idx - trailFrames); k < idx; k++) {
        const f0 = DATA.frames[k];
        const f1 = DATA.frames[k + 1];
        if (!f0.target || !f1.target || !f1.inGate) continue;
        const frac = (k - (idx - trailFrames)) / trailFrames;
        const c = getStateMeta(f1.state).videoColor;
        ctx.strokeStyle = c;
        ctx.globalAlpha = 0.16 + 0.78 * frac;
        ctx.lineWidth = 1.5 + 1.8 * frac;
        ctx.beginPath();
        ctx.moveTo(pTax + f0.errPx[0] * zoom, pTay - f0.errPx[1] * zoom);
        ctx.lineTo(pTax + f1.errPx[0] * zoom, pTay - f1.errPx[1] * zoom);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;

      const pCx = px0 + (DATA.meta.crosshair[0] - sx0) * zoom;
      const pCy = py0 + (DATA.meta.crosshair[1] - sy0) * zoom;
      ctx.strokeStyle = vc;
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.moveTo(pTax, pTay);
      ctx.lineTo(pCx, pCy);
      ctx.stroke();

      ctx.strokeStyle = '#ffffff';
      ctx.fillStyle = vc;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(pCx, pCy, 4.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = 'rgba(20, 22, 25, 0.78)';
      ctx.fillRect(px0, py0, pipSize, 20);
      ctx.fillStyle = '#f4f4f5';
      ctx.font = '600 10.5px "Inter", -apple-system, BlinkMacSystemFont, sans-serif';
      ctx.fillText(t('aim_pip_label'), px0 + 6, py0 + 13.5);
      ctx.restore();

      ctx.strokeStyle = vc;
      ctx.lineWidth = 1.6;
      ctx.strokeRect(px0, py0, pipSize, pipSize);
    }
  }

  function getRadarCoords(sample) {
    if (radarMode === 'aligned2d') return sample.errAligned2D;
    if (radarMode === 'alignedH') return sample.errAlignedH;
    return sample.errNorm;
  }

  function renderRadar(idx) {
    if (!session || !radarCanvas) return;
    const rect = radarCanvas.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;
    const { w, h, ctx } = syncCanvasSize(radarCanvas, rect.width, rect.height);
    ctx.clearRect(0, 0, w, h);

    const DATA = session.analysis;
    const cx = w * 0.5;
    const cy = h * 0.5;
    const maxUnits = 3.8;
    const unitPx = (Math.min(w, h) * 0.43) / maxUnits;
    const toX = (u) => cx + Math.max(-maxUnits, Math.min(maxUnits, u)) * unitPx;
    const toY = (v) => cy - Math.max(-maxUnits, Math.min(maxUnits, v)) * unitPx;

    // Subtle directional quadrant washes on light #f8f9fb well
    if (radarMode !== 'raw') {
      ctx.fillStyle = 'rgba(220, 38, 38, 0.045)';
      ctx.fillRect(0, 0, cx, h);
      ctx.fillStyle = 'rgba(234, 88, 12, 0.04)';
      ctx.fillRect(cx, 0, w - cx, h);
    }

    // Concentric hitbox rings
    [1, 2, 3].forEach((r) => {
      ctx.beginPath();
      ctx.arc(cx, cy, r * unitPx, 0, Math.PI * 2);
      if (r === 1) {
        ctx.fillStyle = 'rgba(22, 163, 74, 0.09)';
        ctx.fill();
        ctx.strokeStyle = 'rgba(22, 163, 74, 0.62)';
        ctx.lineWidth = 1.5;
      } else {
        ctx.strokeStyle = 'rgba(113, 113, 122, 0.22)';
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 4]);
      }
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#71717a';
      ctx.font = '10px "Inter", -apple-system, sans-serif';
      ctx.fillText(`${r}×`, cx + r * unitPx + 3, cy - 3);
    });

    // Crosshair axes
    ctx.strokeStyle = 'rgba(113, 113, 122, 0.24)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(10, cy); ctx.lineTo(w - 10, cy);
    ctx.moveTo(cx, 10); ctx.lineTo(cx, h - 10);
    ctx.stroke();

    // Stylized target silhouette
    ctx.save();
    ctx.fillStyle = 'rgba(22, 163, 74, 0.16)';
    ctx.strokeStyle = 'rgba(22, 163, 74, 0.55)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.arc(cx, cy - unitPx * 0.58, unitPx * 0.24, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(cx - unitPx * 0.45, cy - unitPx * 0.28, unitPx * 0.9, unitPx * 1.05, 6);
    } else {
      ctx.rect(cx - unitPx * 0.45, cy - unitPx * 0.28, unitPx * 0.9, unitPx * 1.05);
    }
    ctx.fill();
    ctx.stroke();
    ctx.restore();

    if (radarMode !== 'raw') {
      drawArrow(ctx, cx + 10, h - 18, cx + 60, h - 18, '#0284c7', 1.9);
      ctx.fillStyle = '#0284c7';
      ctx.font = '600 10.5px "Inter", -apple-system, sans-serif';
      ctx.textAlign = 'right';
      ctx.fillText(t('aim_radar_motion_dir'), cx + 4, h - 14);
      ctx.textAlign = 'left';
    }

    ctx.font = '600 10.5px "Inter", -apple-system, sans-serif';
    if (radarMode === 'aligned2d') {
      ctx.fillStyle = '#dc2626';
      ctx.fillText(t('aim_radar_2d_left'), 10, 18);
      ctx.fillStyle = '#ea580c';
      ctx.textAlign = 'right';
      ctx.fillText(t('aim_radar_2d_right'), w - 10, 18);
      ctx.textAlign = 'center';
      ctx.fillStyle = '#71717a';
      ctx.fillText(t('aim_radar_2d_top'), cx, 33);
      ctx.fillText(t('aim_radar_2d_bot'), cx, h - 32);
      ctx.textAlign = 'left';
    } else if (radarMode === 'alignedH') {
      ctx.fillStyle = '#dc2626';
      ctx.fillText(t('aim_radar_h_left'), 10, 18);
      ctx.fillStyle = '#ea580c';
      ctx.textAlign = 'right';
      ctx.fillText(t('aim_radar_h_right'), w - 10, 18);
      ctx.textAlign = 'center';
      ctx.fillStyle = '#9333ea';
      ctx.fillText(t('aim_radar_h_top'), cx, 33);
      ctx.fillStyle = '#0284c7';
      ctx.fillText(t('aim_radar_h_bot'), cx, h - 32);
      ctx.textAlign = 'left';
    } else {
      ctx.fillStyle = '#52525b';
      ctx.fillText(t('aim_radar_raw_left'), 10, 18);
      ctx.textAlign = 'right';
      ctx.fillText(t('aim_radar_raw_right'), w - 10, 18);
      ctx.textAlign = 'center';
      ctx.fillText(t('aim_radar_raw_top'), cx, 33);
      ctx.fillText(t('aim_radar_raw_bot'), cx, h - 12);
      ctx.textAlign = 'left';
    }

    // Ghost scatter of active gated frames only
    for (let i = 0; i < DATA.frames.length; i++) {
      const f = DATA.frames[i];
      if (!f.inGate || !f.target) continue;
      const [u, v] = getRadarCoords(f);
      ctx.fillStyle = getStateMeta(f.state).color;
      ctx.globalAlpha = optGunWeight?.checked ? (0.12 + 0.28 * f.gunScore) : 0.22;
      ctx.beginPath();
      ctx.arc(toX(u), toY(v), 2.3 + (optGunWeight?.checked ? f.gunScore * 1.2 : 0), 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    // 0.55s comet trail (active frames only)
    const trailLen = Math.max(15, Math.round(DATA.meta.fps * 0.55));
    const startK = Math.max(0, idx - trailLen);
    for (let k = startK; k < idx; k++) {
      const f0 = DATA.frames[k];
      const f1 = DATA.frames[k + 1];
      if (!f0.inGate || !f1.inGate || !f0.target || !f1.target) continue;
      const [u0, v0] = getRadarCoords(f0);
      const [u1, v1] = getRadarCoords(f1);
      const frac = (k - startK + 1) / trailLen;
      const gw = optGunWeight?.checked ? (0.45 + 0.55 * f1.gunScore) : 1.0;
      ctx.strokeStyle = getStateMeta(f1.state).color;
      ctx.globalAlpha = (0.16 + 0.84 * frac) * gw;
      ctx.lineWidth = (1.5 + 2.6 * frac) * (0.75 + 0.35 * gw);
      ctx.beginPath();
      ctx.moveTo(toX(u0), toY(v0));
      ctx.lineTo(toX(u1), toY(v1));
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    const cur = DATA.frames[idx];
    if (cur && cur.target) {
      const [cu, cv] = getRadarCoords(cur);
      const px = toX(cu);
      const py = toY(cv);
      const sm = getStateMeta(cur.state);

      ctx.strokeStyle = sm.color;
      ctx.lineWidth = 1.5;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(px, py);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.beginPath();
      ctx.arc(px, py, 9.5, 0, Math.PI * 2);
      ctx.fillStyle = sm.color;
      ctx.globalAlpha = 0.18;
      ctx.fill();
      ctx.globalAlpha = 1;

      ctx.beginPath();
      ctx.arc(px, py, 5, 0, Math.PI * 2);
      ctx.fillStyle = sm.color;
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2;
      ctx.stroke();
    }
  }

  function renderTimeline(idx) {
    if (!session || !timelineCanvas) return;
    const rect = timelineCanvas.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;
    const { w, h, ctx } = syncCanvasSize(timelineCanvas, rect.width, rect.height);
    ctx.clearRect(0, 0, w, h);

    const DATA = session.analysis;
    const N = DATA.frames.length;
    if (!N) return;

    const padL = 42;
    const padR = 14;
    const padT = 10;
    const padB = 22;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    const xOf = (i) => padL + (i / Math.max(N - 1, 1)) * plotW;

    // Firing-phase highlight bands (matching airy sky-blue selection palette in DESIGN.md)
    if (DATA.meta.firingOnly && DATA.meta.firingMode !== 'none' && DATA.meta.firingSpans?.length) {
      for (const span of DATA.meta.firingSpans) {
        const x0 = xOf(span.startFrame);
        const x1 = xOf(span.endFrame);
        const bw = Math.max(3, x1 - x0);
        ctx.fillStyle = 'rgba(59, 130, 246, 0.08)';
        ctx.fillRect(x0, padT, bw, plotH);
        ctx.fillStyle = '#60a5fa';
        ctx.fillRect(x0, padT, bw, 2.5);
      }
    }

    // Miss segment bands
    for (const seg of DATA.missSegments) {
      const col = getStateMeta(seg.type).color;
      const x0 = xOf(seg.startFrame);
      const x1 = xOf(seg.endFrame);
      const bw = Math.max(3, x1 - x0);
      ctx.fillStyle = col;
      ctx.globalAlpha = 0.09;
      ctx.fillRect(x0, padT, bw, plotH);
      ctx.globalAlpha = 0.85;
      ctx.fillRect(x0, padT + plotH - 3.5, bw, 3.5);
    }
    ctx.globalAlpha = 1;

    // Gunshot score bars (vermilion red matching DISPLAY_GROUPS[0] #dc3b26)
    const gunMaxH = plotH * 0.28;
    const barW = Math.max(2, plotW / N);
    ctx.fillStyle = 'rgba(220, 59, 38, 0.24)';
    for (let i = 0; i < N; i++) {
      const bh = DATA.frames[i].gunScore * gunMaxH;
      if (bh > 0.5) {
        ctx.fillRect(xOf(i) - barW * 0.5, padT + plotH - 4 - bh, barW, bh);
      }
    }

    if (timelineAxis === 'err') {
      const vals = DATA.frames.map((f) => (f.inGate && f.target ? Math.min(5, Math.hypot(f.errNorm[0], f.errNorm[1])) : null));
      const maxV = 4.5;
      const yOf = (v) => padT + plotH - (v / maxV) * plotH;

      [1.1, 2.0, 3.0, 4.0].forEach((gv) => {
        const y = yOf(gv);
        ctx.strokeStyle = gv === 1.1 ? 'rgba(22, 163, 74, 0.65)' : 'rgba(113, 113, 122, 0.16)';
        ctx.lineWidth = gv === 1.1 ? 1.3 : 1;
        ctx.setLineDash(gv === 1.1 ? [4, 4] : []);
        ctx.beginPath();
        ctx.moveTo(padL, y); ctx.lineTo(w - padR, y);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = gv === 1.1 ? '#15803d' : '#71717a';
        ctx.font = '10px "Inter", -apple-system, sans-serif';
        ctx.fillText(`${gv.toFixed(1)}×`, 6, y + 3);
      });

      const yThresh = yOf(1.1);
      for (let i = 0; i < N - 1; i++) {
        if (vals[i] === null || vals[i + 1] === null) continue;
        const x0 = xOf(i);
        const x1 = xOf(i + 1);
        const y0 = yOf(vals[i]);
        const y1 = yOf(vals[i + 1]);
        if (vals[i] > 1.1 || vals[i + 1] > 1.1) {
          ctx.fillStyle = 'rgba(220, 38, 38, 0.22)';
          ctx.beginPath();
          ctx.moveTo(x0, Math.min(y0, yThresh));
          ctx.lineTo(x1, Math.min(y1, yThresh));
          ctx.lineTo(x1, yThresh);
          ctx.lineTo(x0, yThresh);
          ctx.closePath();
          ctx.fill();
        }
        ctx.strokeStyle = getStateMeta(DATA.frames[i + 1].state).color;
        ctx.lineWidth = 2.1;
        ctx.beginPath();
        ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y1);
        ctx.stroke();
      }
    } else {
      const keyT = timelineAxis === 'y' ? 'yTarget' : 'xTarget';
      const keyA = timelineAxis === 'y' ? 'yAim' : 'xAim';
      let minV = Infinity;
      let maxV = -Infinity;
      for (const f of DATA.frames) {
        if (f.unwrapped[keyT] !== null) {
          minV = Math.min(minV, f.unwrapped[keyT], f.unwrapped[keyA]);
          maxV = Math.max(maxV, f.unwrapped[keyT], f.unwrapped[keyA]);
        }
      }
      if (!Number.isFinite(minV)) { minV = -100; maxV = 100; }
      const padV = Math.max(30, (maxV - minV) * 0.14);
      minV -= padV;
      maxV += padV;
      const yOf = (v) => padT + plotH - ((v - minV) / Math.max(maxV - minV, 1)) * plotH;

      for (let g = 0; g <= 3; g++) {
        const v = minV + (g / 3) * (maxV - minV);
        const y = yOf(v);
        ctx.strokeStyle = 'rgba(113, 113, 122, 0.14)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(padL, y); ctx.lineTo(w - padR, y);
        ctx.stroke();
        ctx.fillStyle = '#71717a';
        ctx.font = '10px "Inter", -apple-system, sans-serif';
        ctx.fillText(`${Math.round(v)}`, 6, y + 3);
      }

      for (let i = 0; i < N - 1; i++) {
        const f0 = DATA.frames[i];
        const f1 = DATA.frames[i + 1];
        if (!f0.target || !f1.target) continue;
        const x0 = xOf(i);
        const x1 = xOf(i + 1);
        const yt0 = yOf(f0.unwrapped[keyT]);
        const yt1 = yOf(f1.unwrapped[keyT]);
        const ya0 = yOf(f0.unwrapped[keyA]);
        const ya1 = yOf(f1.unwrapped[keyA]);
        const isMiss = f1.inGate && f1.state !== 'on_target';
        const gw = optGunWeight?.checked ? (0.45 + 0.55 * f1.gunScore) : 0.9;
        ctx.fillStyle = isMiss
          ? `rgba(220, 38, 38, ${(0.14 + 0.24 * gw).toFixed(2)})`
          : (f1.inGate ? 'rgba(22, 163, 74, 0.20)' : 'rgba(113, 113, 122, 0.08)');
        ctx.beginPath();
        ctx.moveTo(x0, yt0); ctx.lineTo(x1, yt1);
        ctx.lineTo(x1, ya1); ctx.lineTo(x0, ya0);
        ctx.closePath();
        ctx.fill();
      }

      // Target curve (ocean cyan-blue)
      ctx.strokeStyle = '#0284c7';
      ctx.lineWidth = 2.1;
      ctx.beginPath();
      let started = false;
      for (let i = 0; i < N; i++) {
        const v = DATA.frames[i].unwrapped[keyT];
        if (v === null) { started = false; continue; }
        const x = xOf(i);
        const y = yOf(v);
        if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
      }
      ctx.stroke();

      // Aim trajectory curve (orange; subtle outside active firing spans so active spans stand out)
      for (let i = 0; i < N - 1; i++) {
        const active = !DATA.meta.firingOnly || DATA.meta.firingMode === 'none' || DATA.frames[i].firing || DATA.frames[i + 1].firing;
        ctx.strokeStyle = active ? '#ea580c' : 'rgba(234, 88, 12, 0.28)';
        ctx.lineWidth = active ? 2.1 : 1.25;
        ctx.beginPath();
        ctx.moveTo(xOf(i), yOf(DATA.frames[i].unwrapped[keyA]));
        ctx.lineTo(xOf(i + 1), yOf(DATA.frames[i + 1].unwrapped[keyA]));
        ctx.stroke();
      }
    }

    // Time ticks
    ctx.fillStyle = '#71717a';
    ctx.font = '10px "Menlo", "Monaco", "Consolas", monospace';
    const dur = Math.max(0.1, DATA.meta.duration);
    const step = dur <= 3 ? 0.25 : dur <= 6 ? 0.5 : 1.0;
    for (let sec = 0; sec <= dur + 0.001; sec += step) {
      const fIdx = Math.min(N - 1, (sec / dur) * (N - 1));
      const x = xOf(fIdx);
      ctx.strokeStyle = 'rgba(113, 113, 122, 0.24)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, padT + plotH); ctx.lineTo(x, padT + plotH + 4);
      ctx.stroke();
      ctx.fillText(`${(DATA.meta.clipStart + sec).toFixed(2)}s`, Math.max(padL - 8, x - 16), h - 5);
    }

    // Playhead needle (#18181b ink charcoal matching main #source-head)
    const px = xOf(idx);
    ctx.strokeStyle = '#18181b';
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.moveTo(px, 3); ctx.lineTo(px, padT + plotH);
    ctx.stroke();
    ctx.fillStyle = '#18181b';
    ctx.beginPath();
    ctx.moveTo(px, 9.5); ctx.lineTo(px - 4.5, 3); ctx.lineTo(px + 4.5, 3);
    ctx.closePath();
    ctx.fill();

    for (const { el, seg } of chipEntries) {
      el.classList.toggle('current', idx >= seg.startFrame && idx <= seg.endFrame);
    }
  }

  function renderFrame(idx) {
    if (!session) return;
    curFrame = Math.max(0, Math.min(session.analysis.frames.length - 1, idx));
    const token = ++renderToken;
    renderRadar(curFrame);
    renderTimeline(curFrame);
    const cached = bitmapCache.get(curFrame);
    if (cached) {
      renderStageWithBitmap(curFrame, cached);
    } else {
      void getFrameBitmap(curFrame).then((bmp) => {
        if (token === renderToken && openState && session) {
          renderStageWithBitmap(curFrame, bmp);
        }
      });
    }
    if (playing && curFrame + 1 < session.previewBlobs.length && !bitmapCache.has(curFrame + 1)) {
      void getFrameBitmap(curFrame + 1);
    }
  }

  function startPlayback() {
    if (!session || !session.analysis.frames.length) return;
    if (curFrame >= session.analysis.frames.length - 1) curFrame = 0;
    playing = true;
    playAnchorWallMs = performance.now();
    playAnchorVideoSec = session.analysis.frames[curFrame]?.t ?? 0;
    updatePlayButton();

    const step = (now) => {
      if (!playing || !session || !openState) return;
      const frames = session.analysis.frames;
      const dur = session.analysis.meta.duration;
      let targetT = playAnchorVideoSec + ((now - playAnchorWallMs) / 1000) * playbackSpeed;
      if (targetT >= dur) {
        if (loopEnabled) {
          targetT = targetT % Math.max(0.01, dur);
          playAnchorWallMs = now;
          playAnchorVideoSec = targetT;
        } else {
          renderFrame(frames.length - 1);
          stopPlayback();
          return;
        }
      }
      let nextIdx = curFrame;
      if (frames[nextIdx].t > targetT) nextIdx = 0;
      while (nextIdx + 1 < frames.length && frames[nextIdx + 1].t <= targetT) nextIdx++;
      if (nextIdx !== curFrame) {
        renderFrame(nextIdx);
      }
      rafId = requestAnimationFrame(step);
    };
    rafId = requestAnimationFrame(step);
  }

  function populateSessionUI() {
    if (!session) return;
    const { analysis, window: win } = session;
    const { meta, summary, missSegments } = analysis;

    const truncNote = win.truncated ? ` · ${t('aim_truncated_note', { sec: Math.round(win.end - win.start) })}` : '';
    const modeNote = meta.firingOnly && meta.firingMode !== 'none' ? ` · ${getFiringModeLabel(meta.firingMode)}` : '';
    const detNote = analysis.detectorUsed ? ` · ${t('aim_detector_badge')}` : '';
    if (elMeta) {
      elMeta.textContent = t('aim_modal_meta', {
        name: meta.sourceName || t('aim_unnamed_source'),
        start: meta.clipStart.toFixed(2),
        end: meta.clipEnd.toFixed(2),
        fps: Math.round(meta.fps),
      }) + truncNote + modeNote + detNote;
      elMeta.title = `${elMeta.textContent} · ${t('aim_ephemeral_badge')}`;
    }

    if (elKpiRow) {
      const onPct = Math.round(summary.onTargetRatio * 100);
      const trackedLabel = meta.firingOnly ? t('aim_kpi_detected') : t('aim_kpi_detected_all');
      const kpis = [
        { k: t('aim_kpi_on_target'), v: `${onPct}%`, tone: onPct >= 45 ? 'good' : 'warn' },
        { k: t('aim_kpi_avg_err'), v: `${summary.avgNormError.toFixed(2)}×`, tone: 'neutral' },
        { k: t('aim_kpi_miss_segs'), v: `${missSegments.length}`, tone: missSegments.length ? 'danger' : 'good' },
        { k: trackedLabel, v: `${summary.detectedFrames}/${meta.numFrames}`, tone: 'info' },
      ];
      elKpiRow.innerHTML = kpis.map((item) =>
        `<div class="aim-kpi"><span class="aim-kpi-k">${item.k}</span><span class="aim-kpi-v" data-tone="${item.tone}">${item.v}</span></div>`
      ).join('');
    }

    chipEntries = [];
    if (elMissStrip) {
      elMissStrip.innerHTML = '';
      const lbl = document.createElement('span');
      lbl.className = 'aim-miss-label';
      lbl.textContent = missSegments.length ? t('aim_miss_strip_label') : t('aim_miss_strip_none');
      elMissStrip.append(lbl);

      for (const seg of missSegments) {
        const sm = getStateMeta(seg.type);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'aim-miss-chip';
        btn.innerHTML = `<span class="aim-dot" data-state="${seg.type}"></span><b>${seg.sourceStart.toFixed(2)}s</b> ${sm.short} · ${seg.peakError.toFixed(1)}×`;
        btn.addEventListener('click', () => {
          stopPlayback();
          setSpeed(0.25);
          renderFrame(seg.startFrame);
          startPlayback();
        });
        elMissStrip.append(btn);
        chipEntries.push({ el: btn, seg });
      }
    }

    updateRadarDesc();
    updateTimelineLegend();
    updatePlayButton();
    updateLoopButton();
    updateExpandButton();
  }

  function showPhase(phase) {
    if (elLoading) elLoading.hidden = phase !== 'loading';
    if (elEmpty) elEmpty.hidden = phase !== 'empty';
    if (elWorkspace) elWorkspace.hidden = phase !== 'ready';
  }

  function presentAnalysis({ preserveFrame = false } = {}) {
    if (!session) return;
    const { summary, meta, frames } = session.analysis;

    if (!frames.length || summary.detectedFrames < 3) {
      const skippedNonFiring = meta.firingOnly && summary.rawDetectedFrames >= 3;
      if (btnShowAll) btnShowAll.hidden = !skippedNonFiring;
      if (skippedNonFiring) {
        if (elEmptyTitle) elEmptyTitle.textContent = t('aim_empty_firing_title');
        if (elEmptyDesc) elEmptyDesc.textContent = t('aim_empty_firing_desc', { skipped: summary.rawDetectedFrames });
      } else {
        if (elEmptyTitle) elEmptyTitle.textContent = t('aim_empty_title');
        if (elEmptyDesc) elEmptyDesc.textContent = t('aim_empty_desc');
      }
      if (elKpiRow) elKpiRow.innerHTML = '';
      showPhase('empty');
      return;
    }

    if (btnShowAll) btnShowAll.hidden = true;
    showPhase('ready');
    populateSessionUI();

    let targetFrame = preserveFrame ? curFrame : Math.max(0, meta.firstActiveFrame ?? meta.firstDetectedFrame ?? 0);
    // If toggling firingOnly ON while sitting on a non-firing frame, jump cleanly to first active firing frame
    if (preserveFrame && meta.firingOnly && frames[targetFrame] && !frames[targetFrame].target && meta.firstActiveFrame >= 0) {
      targetFrame = meta.firstActiveFrame;
    }

    requestAnimationFrame(() => {
      if (!openState || !session) return;
      clampFloatingPosition();
      renderFrame(targetFrame);
    });
  }

  function recomputeAnalysisForFiringToggle() {
    if (!session?.rawInput) return;
    stopPlayback();
    session.analysis = buildAimReviewAnalysis({
      ...session.rawInput,
      firingOnly,
    });
    presentAnalysis({ preserveFrame: true });
  }

  function close() {
    if (!openState && !abortController && !session) return;
    openState = false;
    activeKey = null;
    dragState = null;
    root.classList.remove('is-dragging');
    stopPlayback();
    if (abortController) {
      abortController.abort(new DOMException('Aim review closed', 'AbortError'));
      abortController = null;
    }
    clearBitmapCache();
    session = null;
    chipEntries = [];
    if (elKpiRow) elKpiRow.innerHTML = '';
    if (elMissStrip) elMissStrip.innerHTML = '';
    root.hidden = true;
    onClose();
  }

  async function open({ file, origin = null, start, end, playhead = null, sourceName = '', scoreTimeline = null, sessionKey = null }) {
    const key = sessionKey ?? `${sourceName}:${Number(start).toFixed(3)}:${Number(end).toFixed(3)}`;
    close();
    openState = true;
    activeKey = key;
    firingOnly = optFiringOnly ? Boolean(optFiringOnly.checked) : true;
    resetFloatingPosition();
    updateExpandButton();
    root.hidden = false;
    showPhase('loading');
    onOpen();

    if (elMeta) elMeta.textContent = `${sourceName} · ${Number(start).toFixed(2)}s – ${Number(end).toFixed(2)}s`;
    if (elProgressFill) elProgressFill.style.width = '4%';
    if (elProgressMeta) elProgressMeta.textContent = t('aim_loading_preparing');
    if (btnShowAll) btnShowAll.hidden = true;

    const ctrl = new AbortController();
    abortController = ctrl;

    try {
      const result = await extractAimReviewSession({
        MB,
        file,
        origin,
        start,
        end,
        playhead,
        sourceName,
        scoreTimeline,
        firingOnly,
        signal: ctrl.signal,
        onProgress({ phase, fraction, frameCount, totalKeyframes }) {
          if (abortController !== ctrl || !openState) return;
          const pct = Math.max(4, Math.min(100, Math.round(fraction * 100)));
          if (elProgressFill) elProgressFill.style.width = `${pct}%`;
          if (elProgressMeta) {
            elProgressMeta.textContent = phase === 'detecting' && totalKeyframes
              ? t('aim_loading_detecting', { percent: pct, frames: frameCount, total: totalKeyframes })
              : t('aim_loading_progress', { percent: pct, frames: frameCount });
          }
        },
      });

      if (abortController !== ctrl || !openState) return;
      abortController = null;

      // Release blobs immediately only if zero targets exist anywhere in the clip
      const totalTargets = Math.max(
        result.analysis.summary.rawDetectedFrames || 0,
        result.analysis.summary.detectedFrames || 0,
        result.analysis.summary.detectorFrames || 0,
      );
      if (!result.analysis.frames.length || totalTargets < 3) {
        result.previewBlobs.length = 0;
        if (btnShowAll) btnShowAll.hidden = true;
        if (elEmptyTitle) elEmptyTitle.textContent = t('aim_empty_title');
        if (elEmptyDesc) elEmptyDesc.textContent = t('aim_empty_desc');
        showPhase('empty');
        return;
      }

      session = result;
      setSpeed(0.25);
      presentAnalysis({ preserveFrame: false });
    } catch (error) {
      if (error?.name === 'AbortError' || !openState) return;
      abortController = null;
      if (btnShowAll) btnShowAll.hidden = true;
      if (elEmptyTitle) elEmptyTitle.textContent = t('aim_error_title');
      if (elEmptyDesc) elEmptyDesc.textContent = error?.message || String(error);
      showPhase('empty');
    }
  }

  // Draggable header bar
  dragHandle?.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('button, input, label, select, a')) return;
    const rect = root.getBoundingClientRect();
    root.dataset.positioned = 'true';
    root.style.left = `${Math.round(rect.left)}px`;
    root.style.top = `${Math.round(rect.top)}px`;
    root.classList.add('is-dragging');
    dragState = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originLeft: rect.left,
      originTop: rect.top,
    };
    dragHandle.setPointerCapture?.(e.pointerId);
    e.preventDefault();
  });

  dragHandle?.addEventListener('pointermove', (e) => {
    if (!dragState || e.pointerId !== dragState.pointerId) return;
    const dx = e.clientX - dragState.startX;
    const dy = e.clientY - dragState.startY;
    root.style.left = `${Math.round(dragState.originLeft + dx)}px`;
    root.style.top = `${Math.round(dragState.originTop + dy)}px`;
    clampFloatingPosition();
  });

  const endDrag = (e) => {
    if (!dragState || (e && e.pointerId !== dragState.pointerId)) return;
    dragState = null;
    root.classList.remove('is-dragging');
  };
  dragHandle?.addEventListener('pointerup', endDrag);
  dragHandle?.addEventListener('pointercancel', endDrag);

  // Event bindings
  btnClose?.addEventListener('click', close);
  btnCancel?.addEventListener('click', close);
  btnEmptyClose?.addEventListener('click', close);

  btnShowAll?.addEventListener('click', () => {
    firingOnly = false;
    if (optFiringOnly) optFiringOnly.checked = false;
    recomputeAnalysisForFiringToggle();
  });

  optFiringOnly?.addEventListener('change', () => {
    firingOnly = Boolean(optFiringOnly.checked);
    if (session) recomputeAnalysisForFiringToggle();
  });

  btnExpand?.addEventListener('click', () => {
    expanded = !expanded;
    updateExpandButton();
    requestAnimationFrame(() => {
      clampFloatingPosition({ fitFull: true });
      if (openState && session) renderFrame(curFrame);
    });
  });

  btnPlay?.addEventListener('click', () => {
    if (!session) return;
    if (playing) stopPlayback();
    else startPlayback();
  });
  btnPrev?.addEventListener('click', () => {
    if (!session) return;
    stopPlayback();
    renderFrame(curFrame - 1);
  });
  btnNext?.addEventListener('click', () => {
    if (!session) return;
    stopPlayback();
    renderFrame(curFrame + 1);
  });
  btnLoop?.addEventListener('click', () => {
    loopEnabled = !loopEnabled;
    updateLoopButton();
  });

  root.querySelectorAll('[data-aim-speed]').forEach((btn) => {
    btn.addEventListener('click', () => setSpeed(Number(btn.dataset.aimSpeed)));
  });

  root.querySelectorAll('[data-aim-radar-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      radarMode = btn.dataset.aimRadarMode;
      root.querySelectorAll('[data-aim-radar-mode]').forEach((b) => b.classList.toggle('active', b === btn));
      updateRadarDesc();
      if (session) renderRadar(curFrame);
    });
  });

  root.querySelectorAll('[data-aim-axis]').forEach((btn) => {
    btn.addEventListener('click', () => {
      timelineAxis = btn.dataset.aimAxis;
      root.querySelectorAll('[data-aim-axis]').forEach((b) => b.classList.toggle('active', b === btn));
      updateTimelineLegend();
      if (session) renderTimeline(curFrame);
    });
  });

  [optTether, optVel, optPip, optGunWeight].forEach((el) => {
    el?.addEventListener('change', () => {
      if (session) renderFrame(curFrame);
    });
  });

  // Timeline drag scrubbing
  function scrubFromPointer(e) {
    if (!session || !timelineCanvas) return;
    const rect = timelineCanvas.getBoundingClientRect();
    const padL = 42;
    const padR = 14;
    const frac = Math.max(0, Math.min(1, (e.clientX - rect.left - padL) / Math.max(1, rect.width - padL - padR)));
    const idx = Math.round(frac * Math.max(0, session.analysis.frames.length - 1));
    renderFrame(idx);
  }

  timelineBox?.addEventListener('pointerdown', (e) => {
    if (!session) return;
    draggingTimeline = true;
    stopPlayback();
    timelineBox.setPointerCapture?.(e.pointerId);
    scrubFromPointer(e);
  });
  timelineBox?.addEventListener('pointermove', (e) => {
    if (draggingTimeline) scrubFromPointer(e);
  });
  timelineBox?.addEventListener('pointerup', () => { draggingTimeline = false; });
  timelineBox?.addEventListener('pointercancel', () => { draggingTimeline = false; });

  window.addEventListener('resize', () => {
    if (!openState) return;
    clampFloatingPosition({ fitFull: true });
    if (session) renderFrame(curFrame);
  });

  window.addEventListener('keydown', (e) => {
    if (!openState) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    if (!session) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const target = e.target;
    if (target && typeof target.closest === 'function'
      && target.closest('input, select, textarea, [contenteditable=""], [contenteditable="true"]')) {
      return;
    }
    if (e.code === 'Space') {
      e.preventDefault();
      e.stopPropagation();
      btnPlay?.click();
    } else if (e.code === 'ArrowLeft') {
      e.preventDefault();
      e.stopPropagation();
      btnPrev?.click();
    } else if (e.code === 'ArrowRight') {
      e.preventDefault();
      e.stopPropagation();
      btnNext?.click();
    } else if (e.key === '1') {
      root.querySelector('[data-aim-radar-mode="aligned2d"]')?.click();
    } else if (e.key === '2') {
      root.querySelector('[data-aim-radar-mode="alignedH"]')?.click();
    } else if (e.key === '3') {
      root.querySelector('[data-aim-radar-mode="raw"]')?.click();
    }
  }, true);

  return {
    open,
    close,
    isOpen: () => openState,
    getActiveKey: () => activeKey,
    syncLanguage() {
      if (!openState) return;
      updateExpandButton();
      if (session) {
        presentAnalysis({ preserveFrame: true });
      }
    },
  };
}
