import { t } from './i18n.js';
import { buildAimReviewAnalysis, hasAimVisualEvidence, isAimDiagnosis } from './aim-review-engine.mjs';
import { disposeAimDetectorClient, extractAimReviewSession } from './aim-review-extractor.mjs';
import { createAimReviewTrajectory } from './aim-review-trajectory.mjs';
import { createAimPickController } from './aim-review-pick.mjs';
import {
  drawArrow,
  renderAimRadar,
  renderAimTimeline,
  syncCanvasSize,
} from './aim-review-charts.mjs';

const MAX_BITMAP_CACHE = 12;
const AIM_SOURCE_LABELS = {
  detector: 'aim_src_detector', 'detector+hb': 'aim_src_fused',
  healthbar: 'aim_src_bar', propagated: 'aim_src_tracked',
};

export function getAimMagnifierView(meta, frame, stageWidth, stageHeight, manualPoint = null) {
  const locked = !manualPoint && hasAimVisualEvidence(frame);
  const [ax, ay] = manualPoint ?? (locked ? frame.target.anchor : meta.crosshair);
  const pipSize = Math.min(184, stageWidth * 0.36, stageHeight * 0.55, Math.max(122, Math.round(stageWidth * 0.23)));
  const srcCropOrig = Math.min(meta.width, meta.height, pipSize * meta.width / (2.5 * stageWidth));
  const sx0 = Math.max(0, Math.min(meta.width - srcCropOrig, ax - srcCropOrig / 2));
  const sy0 = Math.max(0, Math.min(meta.height - srcCropOrig, ay - srcCropOrig / 2));
  return { locked, ax, ay, pipSize, srcCropOrig, sx0, sy0 };
}

function getStateMeta(state) {
  switch (state) {
    case 'on_target':  return { label: t('aim_state_on_target'),  short: t('aim_short_on_target'),  color: '#16a34a', videoColor: '#38e589', idle: false };
    case 'uncertain':  return { label: t('aim_state_uncertain'), short: t('aim_state_uncertain'), color: '#71717a', videoColor: '#cbd5e1', idle: true };
    case 'left':
    case 'right': {
      const label = t(state === 'left' ? 'aim_radar_raw_left' : 'aim_radar_raw_right');
      return { label, short: label, color: '#475569', videoColor: '#93c5fd', idle: false };
    }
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
  const scrub = $('[data-aim-scrub]');
  const diagnosis = $('[data-aim-diagnosis]');
  const trajectoryPanel = $('[data-aim-trajectory]');
  const radarPanel = $('[data-aim-radar-panel]');
  const trajectory = createAimReviewTrajectory(trajectoryPanel, t);

  const elStatePill = $('[data-aim-state-pill]');
  const elMetricPill = $('[data-aim-metric-pill]');
  const elRadarDesc = $('[data-aim-radar-desc]');
  const elTimelineLegend = $('[data-aim-timeline-legend]');
  const elMissStrip = $('[data-aim-miss-strip]');

  const btnExpand = $('[data-aim-expand]');
  const btnClose = $('[data-aim-close]');
  const btnCancel = $('[data-aim-cancel]');
  const btnEmptyClose = $('[data-aim-empty-close]');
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
  let backfillAbortController = null;
  let session = null; // { analysis, rawInput, previewBlobs, previewWidth, previewHeight, window }
  const bitmapCache = new Map(); // frameIdx -> ImageBitmap (LRU)
  const pendingBitmaps = new Map();
  let chipEntries = [];

  let firingOnly = optFiringOnly ? Boolean(optFiringOnly.checked) : true;
  let showDiagnosis = Boolean(diagnosis?.open);
  let expanded = root.dataset.size === 'expanded';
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
  let reviewMode = 'assisted';
  let spatialView = '3d';
  const pick = createAimPickController({
    root, stageCanvas, t, getSession: () => session, getFrame: () => curFrame,
    canPick: () => reviewMode === 'assisted', pause: stopPlayback,
    redraw: () => renderFrame(curFrame), onChange: recomputeAnalysisForFiringToggle,
  });

  function displayMark(frame) {
    if (frame.singleFrameBody) {
      const label = t('aim_single_frame_body');
      return { label, short: label, idle: true, color: '#176a83', videoColor: '#6ae4ff' };
    }
    if (showDiagnosis) return getStateMeta(frame.state);
    const visible = hasAimVisualEvidence(frame);
    const label = t(visible ? 'aim_track_visible' : frame.state === 'not_firing' ? 'aim_state_not_firing' : 'aim_track_gap');
    return { label, short: label, idle: !visible, color: '#176a83', videoColor: '#6ae4ff' };
  }

  function setShowDiagnosis(next) {
    showDiagnosis = Boolean(next);
    if (diagnosis && diagnosis.open !== showDiagnosis) diagnosis.open = showDiagnosis;
  }

  function setMode(mode) {
    reviewMode = mode;
    root.dataset.reviewMode = mode;
    if (mode === 'clean') pick.disarm();
    for (const btn of root.querySelectorAll('[data-aim-mode]')) {
      const active = btn.dataset.aimMode === mode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
    if (session) renderFrame(curFrame);
  }

  function setSpatialView(view) {
    spatialView = view;
    if (trajectoryPanel) trajectoryPanel.hidden = view !== '3d';
    if (radarPanel) radarPanel.hidden = view !== '2d';
    for (const btn of root.querySelectorAll('[data-aim-spatial]')) {
      const active = btn.dataset.aimSpatial === view;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
    if (session) renderFrame(curFrame);
  }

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
      btnExpand.setAttribute('aria-pressed', String(expanded));
      btnExpand.title = lbl;
    }
  }

  function clearBitmapCache() {
    for (const bmp of bitmapCache.values()) {
      try { bmp.close?.(); } catch {}
    }
    bitmapCache.clear();
    pendingBitmaps.clear();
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
        ${firingItem}
        <span class="aim-legend-item"><span class="aim-swatch aim-swatch-gun"></span> ${t('aim_legend_gun_bars')}</span>
      `;
    } else {
      const axisLabel = timelineAxis === 'y' ? t('aim_legend_axis_y') : t('aim_legend_axis_x');
      elTimelineLegend.innerHTML = `
        <span class="aim-legend-item"><span class="aim-swatch aim-swatch-target"></span> ${t('aim_legend_target_curve', { axis: axisLabel })}</span>
        <span class="aim-legend-item"><span class="aim-swatch aim-swatch-aim"></span> ${t('aim_legend_aim_curve')}</span>
        ${showDiagnosis ? `<span class="aim-legend-item"><span class="aim-swatch aim-swatch-miss-area"></span> ${t('aim_legend_miss_area')}</span>
        <span class="aim-legend-item"><span class="aim-swatch aim-swatch-hit-area"></span> ${t('aim_legend_hit_area')}</span>` : ''}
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
    const owner = session;
    const blob = owner.previewBlobs[idx];
    if (!blob) return null;
    if (pendingBitmaps.has(idx)) return pendingBitmaps.get(idx);
    const loading = createImageBitmap(blob).then(bmp => {
      if (session !== owner || !openState) {
        bmp.close();
        return null;
      }
      bitmapCache.set(idx, bmp);
      if (bitmapCache.size > MAX_BITMAP_CACHE) {
        const oldestKey = bitmapCache.keys().next().value;
        bitmapCache.get(oldestKey).close();
        bitmapCache.delete(oldestKey);
      }
      return bmp;
    }).finally(() => {
      if (pendingBitmaps.get(idx) === loading) pendingBitmaps.delete(idx);
    });
    pendingBitmaps.set(idx, loading);
    return loading;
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
    if (reviewMode === 'clean') {
      elMetricPill.textContent = t('aim_frame_time', { frame: String(idx).padStart(3, '0'), time: s.sourceTime.toFixed(2) });
      return;
    }
    const manualPoint = bmp ? pick.referencePointAt(idx) : null;
    const sm = manualPoint ? getStateMeta('uncertain') : displayMark(s);
    const sx = w / DATA.meta.width;
    const sy = h / DATA.meta.height;
    const cx = DATA.meta.crosshair[0] * sx;
    const cy = DATA.meta.crosshair[1] * sy;
    const isIdle = sm.idle || !s.target;

    if (elStatePill) {
      const sourceLabel = hasAimVisualEvidence(s) && AIM_SOURCE_LABELS[s.targetSource] ? t(AIM_SOURCE_LABELS[s.targetSource]) : '';
      elStatePill.textContent = manualPoint ? t('aim_pick_reference') : sourceLabel ? `${sm.label} · ${sourceLabel}` : sm.label;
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
      if (!showDiagnosis) {
        elMetricPill.textContent = t('aim_frame_time', { frame: String(idx).padStart(3, '0'), time: s.sourceTime.toFixed(2) });
      } else if (isIdle) {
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

    pick.paint(ctx, idx, w, h, Boolean(bmp), optTether?.checked);
    if (manualPoint || !hasAimVisualEvidence(s) || pick.armed) {
      if (bmp && !manualPoint && !pick.armed && s.singleFrameBody) {
        const [x, y, width, height] = s.singleFrameBody.bbox;
        ctx.save();
        ctx.strokeStyle = sm.videoColor;
        ctx.lineWidth = 1.8;
        ctx.strokeRect(x * sx, y * sy, width * sx, height * sy);
        ctx.restore();
      }
      drawMagnifier(idx, bmp, w, h, ctx, manualPoint);
      return;
    }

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

    // Use the same body box as the spatial classification.
    ctx.save();
    ctx.strokeStyle = vc;
    ctx.globalAlpha = 0.55 + 0.45 * gunBoost;
    ctx.lineWidth = s.state === 'on_target' ? 1.8 : 2.2;
    if (isPropagated) ctx.setLineDash([4, 3]);
    ctx.strokeRect(rx, ry, rw, rh);
    ctx.fillStyle = vc;
    ctx.globalAlpha = 0.10;
    ctx.fillRect(rx, ry, rw, rh);
    ctx.globalAlpha = 1;
    ctx.fillStyle = vc;
    ctx.beginPath();
    ctx.arc(tax, tay, 3.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // Error tether
    const errMag = Math.hypot(s.errNorm[0], s.errNorm[1]);
    if (optTether?.checked) {
      const isMiss = showDiagnosis && isAimDiagnosis(s.state);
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

    drawMagnifier(idx, bmp, w, h, ctx);
  }

  function drawMagnifier(idx, bmp, w, h, ctx, manualPoint = null) {
    if (!optPip?.checked || !bmp || pick.armed) return;
    const DATA = session.analysis;
    const s = DATA.frames[idx];
    const { locked, ax, ay, pipSize, srcCropOrig, sx0, sy0 } = getAimMagnifierView(DATA.meta, s, w, h, manualPoint);
    const vc = manualPoint ? '#facc15' : displayMark(s).videoColor;
    const pad = 10;
    const px0 = w - pipSize - pad;
    const py0 = pad;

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
    const pTax = px0 + (ax - sx0) * zoom;
    const pTay = py0 + (ay - sy0) * zoom;
    if (locked) {
      const [bx, by, bw, bh] = s.target.bbox;
      const pbx = px0 + (bx - sx0) * zoom;
      const pby = py0 + (by - sy0) * zoom;
      ctx.strokeStyle = vc;
      ctx.lineWidth = 1.6;
      ctx.strokeRect(pbx, pby, bw * zoom, bh * zoom);

      const trailFrames = Math.max(12, Math.round(DATA.meta.fps * 0.35));
      for (let k = idx - 1; k >= Math.max(0, idx - trailFrames); k--) {
        const f0 = DATA.frames[k];
        const f1 = DATA.frames[k + 1];
        if (!hasAimVisualEvidence(f0) || !hasAimVisualEvidence(f1) || f0.target.trackId !== s.target.trackId) break;
        const frac = (k - (idx - trailFrames)) / trailFrames;
        const c = displayMark(f1).videoColor;
        ctx.strokeStyle = c;
        ctx.globalAlpha = 0.16 + 0.78 * frac;
        ctx.lineWidth = 1.5 + 1.8 * frac;
        ctx.beginPath();
        ctx.moveTo(pTax + f0.errPx[0] * zoom, pTay - f0.errPx[1] * zoom);
        ctx.lineTo(pTax + f1.errPx[0] * zoom, pTay - f1.errPx[1] * zoom);
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;

    if (manualPoint) {
      ctx.strokeStyle = vc;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(pTax, pTay, 6, 0, 2 * Math.PI);
      ctx.stroke();
    }
    const pCx = px0 + (DATA.meta.crosshair[0] - sx0) * zoom;
    const pCy = py0 + (DATA.meta.crosshair[1] - sy0) * zoom;
    ctx.strokeStyle = vc;
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.moveTo(pTax, pTay);
    ctx.lineTo(pCx, pCy);
    if (locked && optTether?.checked) ctx.stroke();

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
    const label = manualPoint ? 'aim_pip_manual' : locked ? 'aim_pip_label' : 'aim_pip_crosshair';
    ctx.fillText(t(label), px0 + 6, py0 + 13.5);
    ctx.restore();

    ctx.strokeStyle = vc;
    ctx.lineWidth = 1.6;
    ctx.strokeRect(px0, py0, pipSize, pipSize);
  }

  function renderRadar(idx) {
    if (!session || !radarCanvas) return;
    renderAimRadar({
      canvas: radarCanvas,
      analysis: session.analysis,
      idx,
      radarMode,
      gunWeight: Boolean(optGunWeight?.checked),
      displayMark,
      t,
    });
  }

  function renderTimeline(idx) {
    if (!session || !timelineCanvas) return;
    renderAimTimeline({
      canvas: timelineCanvas,
      analysis: session.analysis,
      idx,
      timelineAxis,
      showDiagnosis,
      gunWeight: Boolean(optGunWeight?.checked),
      displayMark,
      getStateMeta,
      chipEntries,
    });
  }

  function renderFrame(idx) {
    if (!session) return;
    curFrame = Math.max(0, Math.min(session.analysis.frames.length - 1, idx));
    const token = ++renderToken;
    const paint = (bitmap) => {
      if (token !== renderToken || !openState || !session) return;
      renderStageWithBitmap(curFrame, bitmap);
      const frame = session.analysis.frames[curFrame];
      stageCanvas.dataset.frame = String(curFrame);
      if (scrub) {
        scrub.value = String(curFrame);
        scrub.setAttribute('aria-valuetext', t('aim_frame_time', {
          frame: curFrame, time: frame.sourceTime.toFixed(2),
        }));
      }
      if (reviewMode === 'assisted') {
        if (spatialView === '2d') renderRadar(curFrame);
        else trajectory.setFrame(curFrame);
        renderTimeline(curFrame);
      }
    };
    const cached = bitmapCache.get(curFrame);
    if (cached) {
      paint(cached);
    } else {
      void getFrameBitmap(curFrame).then(paint);
    }
    if (playing && curFrame + 1 < session.previewBlobs.length && !bitmapCache.has(curFrame + 1)) {
      void getFrameBitmap(curFrame + 1);
    }
  }

  function startPlayback() {
    if (!session || !session.analysis.frames.length) return;
    pick.disarm();
    if (curFrame >= session.analysis.frames.length - 1) renderFrame(0);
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
      const firingGate = meta.firingOnly && meta.firingMode !== 'none';
      const trackedLabel = t(firingGate ? 'aim_kpi_coverage_fire' : 'aim_kpi_coverage_all');
      const eligible = firingGate ? summary.firingFrames : meta.numFrames;
      const kpis = [
        { k: t('aim_kpi_on_target'), v: summary.gatedFrames ? `${onPct}%` : '—', tone: 'neutral' },
        { k: t('aim_kpi_avg_err'), v: summary.gatedFrames ? `${summary.avgNormError.toFixed(2)}×` : '—', tone: 'neutral' },
        { k: t('aim_kpi_miss_segs'), v: `${missSegments.length}`, tone: missSegments.length ? 'danger' : 'neutral' },
        { k: trackedLabel, v: `${summary.gatedFrames}/${eligible}`, tone: 'info' },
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
      lbl.textContent = t(!summary.gatedFrames ? 'aim_no_score' : missSegments.length ? 'aim_miss_strip_label' : 'aim_miss_strip_none');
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
    showPhase('ready');
    trajectory.setAnalysis(session.analysis);
    if (scrub) scrub.max = String(session.analysis.frames.length - 1);
    stageCanvas.parentElement.style.aspectRatio = `${session.analysis.meta.width} / ${session.analysis.meta.height}`;
    populateSessionUI();
    clampFloatingPosition();
    renderFrame(preserveFrame ? curFrame : 0);
  }

  function cancelBackfill() {
    if (backfillAbortController) {
      backfillAbortController.abort(new DOMException('Aim review backfill cancelled', 'AbortError'));
      backfillAbortController = null;
    }
  }

  function rebuildAnalysisForCurrentState({ forceAuto = false } = {}) {
    if (!session?.rawInput) return;
    if (forceAuto || session.automaticAnalysis.meta.firingOnly !== firingOnly) {
      session.automaticAnalysis = buildAimReviewAnalysis({ ...session.rawInput, firingOnly });
    }
    session.analysis = session.automaticAnalysis;
    const selection = pick.selection;
    if (selection) {
      const selected = buildAimReviewAnalysis({ ...session.rawInput, firingOnly, manualTarget: selection });
      if (hasAimVisualEvidence(selected.frames[selection.frame])) session.analysis = selected;
    }
    presentAnalysis({ preserveFrame: true });
  }

  function recomputeAnalysisForFiringToggle() {
    if (!session?.rawInput) return;
    stopPlayback();
    rebuildAnalysisForCurrentState();

    if (firingOnly) {
      cancelBackfill();
      return;
    }
    if (!session.hasPendingBackfill?.() || backfillAbortController) return;
    const owner = session;
    const ctrl = new AbortController();
    backfillAbortController = ctrl;
    void owner.detectRemainingFrames({ signal: ctrl.signal }).then((added) => {
      if (backfillAbortController !== ctrl) return;
      backfillAbortController = null;
      if (!openState || session !== owner || added <= 0) return;
      rebuildAnalysisForCurrentState({ forceAuto: true });
    }).catch((err) => {
      if (backfillAbortController === ctrl) backfillAbortController = null;
      if (err?.name === 'AbortError') return;
    });
  }

  function close() {
    if (!openState && !abortController && !session) return;
    openState = false;
    activeKey = null;
    dragState = null;
    root.classList.remove('is-dragging');
    stopPlayback();
    cancelBackfill();
    if (abortController) {
      abortController.abort(new DOMException('Aim review closed', 'AbortError'));
      abortController = null;
    }
    clearBitmapCache();
    session?.releaseDetectorCrops?.();
    session = null;
    disposeAimDetectorClient();
    pick.reset();
    trajectory.setAnalysis(null);
    delete stageCanvas.dataset.frame;
    stageCanvas.getContext('2d').clearRect(0, 0, stageCanvas.width, stageCanvas.height);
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
    setShowDiagnosis(false);
    setMode('assisted');
    setSpatialView('3d');
    firingOnly = optFiringOnly ? Boolean(optFiringOnly.checked) : true;
    resetFloatingPosition();
    updateExpandButton();
    root.hidden = false;
    showPhase('loading');
    onOpen();

    if (elMeta) elMeta.textContent = `${sourceName} · ${Number(start).toFixed(2)}s – ${Number(end).toFixed(2)}s`;
    if (elProgressFill) elProgressFill.style.width = '4%';
    if (elProgressMeta) elProgressMeta.textContent = t('aim_loading_preparing');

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

      if (!result.analysis.frames.length) throw new Error(t('aim_no_frames'));
      session = result;
      session.automaticAnalysis = result.analysis;
      setSpeed(0.25);
      presentAnalysis({ preserveFrame: false });
    } catch (error) {
      if (error?.name === 'AbortError' || !openState) return;
      abortController = null;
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

  root.querySelectorAll('[data-aim-mode]').forEach(button => {
    button.addEventListener('click', () => setMode(button.dataset.aimMode));
  });
  root.querySelectorAll('[data-aim-spatial]').forEach(button => {
    button.addEventListener('click', () => setSpatialView(button.dataset.aimSpatial));
  });
  diagnosis?.addEventListener('toggle', () => {
    setShowDiagnosis(Boolean(diagnosis.open));
    if (!session) return;
    updateTimelineLegend();
    renderFrame(curFrame);
  });
  scrub?.addEventListener('input', () => {
    stopPlayback();
    pick.disarm();
    renderFrame(Number(scrub.value));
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
    const frames = session.analysis.frames;
    const time = frac * frames.at(-1).t;
    let idx = frames.findIndex(frame => frame.t >= time);
    if (idx < 0) idx = frames.length - 1;
    if (idx > 0 && time - frames[idx - 1].t < frames[idx].t - time) idx--;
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

  window.addEventListener('workspace-ui-change', () => {
    if (openState && session) renderFrame(curFrame);
  });

  window.addEventListener('pagehide', () => {
    close();
    disposeAimDetectorClient();
  });

  window.addEventListener('keydown', (e) => {
    if (!openState) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (pick.armed) {
        pick.disarm();
        renderFrame(curFrame);
        return;
      }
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
    if (e.code === 'Space' && target?.closest?.('button, summary')) return;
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
