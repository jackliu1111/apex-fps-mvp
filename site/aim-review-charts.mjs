import { hasAimVisualEvidence, isAimDiagnosis } from './aim-review-engine.mjs';

export function drawArrow(ctx, x1, y1, x2, y2, color, lw) {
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

export function syncCanvasSize(canvas, cssW, cssH) {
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
 * Compute a readable Y-axis ceiling for the normalized error curve (|e|).
 * Keeps combat-range values (0–6×) unclipped, while preventing distant-target
 * outliers (e.g. 20×) from flattening the rest of the chart.
 */
export function computeErrorCurveScale(vals) {
  const valid = [];
  for (const v of vals) {
    if (Number.isFinite(v) && v >= 0) valid.push(v);
  }
  if (!valid.length) return { maxV: 4, clipped: false };
  valid.sort((a, b) => a - b);
  const rawMax = valid[valid.length - 1];
  if (rawMax <= 6) {
    return { maxV: Math.max(4, Math.ceil(rawMax * 2) / 2), clipped: false };
  }
  const p90 = valid[Math.floor((valid.length - 1) * 0.9)];
  const maxV = Math.min(8, Math.max(4, Math.ceil(p90 * 1.25)));
  return { maxV, clipped: rawMax > maxV };
}

function isDarkChartTheme() {
  return typeof document !== 'undefined' && document.documentElement?.dataset?.ui === 'raster';
}

function getRadarCoords(sample, radarMode) {
  if (radarMode === 'aligned2d') return sample.errAligned2D;
  if (radarMode === 'alignedH') return sample.errAlignedH;
  return sample.errNorm;
}

export function renderAimRadar({
  canvas,
  analysis,
  idx,
  radarMode,
  gunWeight,
  displayMark,
  t,
}) {
  if (!analysis || !canvas) return;
  const rect = canvas.getBoundingClientRect();
  if (rect.width < 10 || rect.height < 10) return;
  const { w, h, ctx } = syncCanvasSize(canvas, rect.width, rect.height);
  ctx.clearRect(0, 0, w, h);

  const DATA = analysis;
  const cx = w * 0.5;
  const cy = h * 0.5;
  const maxUnits = 3.8;
  const unitPx = (Math.min(w, h) * 0.43) / maxUnits;
  const toX = (u) => cx + Math.max(-maxUnits, Math.min(maxUnits, u)) * unitPx;
  const toY = (v) => cy - Math.max(-maxUnits, Math.min(maxUnits, v)) * unitPx;

  const dark = isDarkChartTheme();
  const ringStroke = dark ? 'rgba(255, 255, 255, 0.24)' : 'rgba(82, 82, 91, 0.34)';
  const ringLabel = dark ? '#9ca3af' : '#52525b';
  const axisStroke = dark ? 'rgba(255, 255, 255, 0.22)' : 'rgba(82, 82, 91, 0.32)';
  const mutedLabel = dark ? '#9ca3af' : '#71717a';
  const rawLabel = dark ? '#d4d4d8' : '#52525b';
  const motionColor = dark ? '#60a5fa' : '#0284c7';

  // Subtle directional quadrant washes
  if (radarMode !== 'raw') {
    ctx.fillStyle = dark ? 'rgba(255, 90, 90, 0.08)' : 'rgba(220, 38, 38, 0.045)';
    ctx.fillRect(0, 0, cx, h);
    ctx.fillStyle = dark ? 'rgba(249, 115, 22, 0.07)' : 'rgba(234, 88, 12, 0.04)';
    ctx.fillRect(cx, 0, w - cx, h);
  }

  // Normalized distance scale
  [1, 2, 3].forEach((r) => {
    ctx.beginPath();
    ctx.arc(cx, cy, r * unitPx, 0, Math.PI * 2);
    ctx.strokeStyle = ringStroke;
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = ringLabel;
    ctx.font = '500 11px "Inter", -apple-system, sans-serif';
    ctx.fillText(`${r}×`, cx + r * unitPx + 3, cy - 3);
  });

  // Crosshair axes
  ctx.strokeStyle = axisStroke;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(10, cy); ctx.lineTo(w - 10, cy);
  ctx.moveTo(cx, 10); ctx.lineTo(cx, h - 10);
  ctx.stroke();

  // Stylized target silhouette
  ctx.save();
  ctx.fillStyle = dark ? 'rgba(34, 201, 138, 0.20)' : 'rgba(22, 163, 74, 0.16)';
  ctx.strokeStyle = dark ? 'rgba(34, 201, 138, 0.65)' : 'rgba(22, 163, 74, 0.55)';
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
    drawArrow(ctx, cx + 10, h - 18, cx + 60, h - 18, motionColor, 1.9);
    ctx.fillStyle = motionColor;
    ctx.font = '600 10.5px "Inter", -apple-system, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText(t('aim_radar_motion_dir'), cx + 4, h - 14);
    ctx.textAlign = 'left';
  }

  ctx.font = '600 10.5px "Inter", -apple-system, sans-serif';
  if (radarMode === 'aligned2d') {
    ctx.fillStyle = dark ? '#ff6b6b' : '#dc2626';
    ctx.fillText(t('aim_radar_2d_left'), 10, 18);
    ctx.fillStyle = dark ? '#fb923c' : '#ea580c';
    ctx.textAlign = 'right';
    ctx.fillText(t('aim_radar_2d_right'), w - 10, 18);
    ctx.textAlign = 'center';
    ctx.fillStyle = mutedLabel;
    ctx.fillText(t('aim_radar_2d_top'), cx, 33);
    ctx.fillText(t('aim_radar_2d_bot'), cx, h - 32);
    ctx.textAlign = 'left';
  } else if (radarMode === 'alignedH') {
    ctx.fillStyle = dark ? '#ff6b6b' : '#dc2626';
    ctx.fillText(t('aim_radar_h_left'), 10, 18);
    ctx.fillStyle = dark ? '#fb923c' : '#ea580c';
    ctx.textAlign = 'right';
    ctx.fillText(t('aim_radar_h_right'), w - 10, 18);
    ctx.textAlign = 'center';
    ctx.fillStyle = dark ? '#c084fc' : '#9333ea';
    ctx.fillText(t('aim_radar_h_top'), cx, 33);
    ctx.fillStyle = motionColor;
    ctx.fillText(t('aim_radar_h_bot'), cx, h - 32);
    ctx.textAlign = 'left';
  } else {
    ctx.fillStyle = rawLabel;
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
    if (!hasAimVisualEvidence(f)) continue;
    const [u, v] = getRadarCoords(f, radarMode);
    ctx.fillStyle = displayMark(f).color;
    ctx.globalAlpha = gunWeight ? (0.12 + 0.28 * f.gunScore) : 0.22;
    ctx.beginPath();
    ctx.arc(toX(u), toY(v), 2.3 + (gunWeight ? f.gunScore * 1.2 : 0), 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;

  // 0.55s comet trail (active frames only)
  const trailLen = Math.max(15, Math.round(DATA.meta.fps * 0.55));
  const startK = Math.max(0, idx - trailLen);
  for (let k = idx - 1; k >= startK; k--) {
    const f0 = DATA.frames[k];
    const f1 = DATA.frames[k + 1];
    if (!hasAimVisualEvidence(f0) || !hasAimVisualEvidence(f1) || f0.target.trackId !== f1.target.trackId) break;
    const [u0, v0] = getRadarCoords(f0, radarMode);
    const [u1, v1] = getRadarCoords(f1, radarMode);
    const frac = (k - startK + 1) / trailLen;
    const gw = gunWeight ? (0.45 + 0.55 * f1.gunScore) : 1.0;
    ctx.strokeStyle = displayMark(f1).color;
    ctx.globalAlpha = (0.16 + 0.84 * frac) * gw;
    ctx.lineWidth = (1.5 + 2.6 * frac) * (0.75 + 0.35 * gw);
    ctx.beginPath();
    ctx.moveTo(toX(u0), toY(v0));
    ctx.lineTo(toX(u1), toY(v1));
    ctx.stroke();
  }
  ctx.globalAlpha = 1;

  const cur = DATA.frames[idx];
  if (hasAimVisualEvidence(cur)) {
    const [cu, cv] = getRadarCoords(cur, radarMode);
    const px = toX(cu);
    const py = toY(cv);
    const sm = displayMark(cur);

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

export function renderAimTimeline({
  canvas,
  analysis,
  idx,
  timelineAxis,
  showDiagnosis,
  gunWeight,
  displayMark,
  getStateMeta,
  chipEntries = [],
}) {
  if (!analysis || !canvas) return;
  const rect = canvas.getBoundingClientRect();
  if (rect.width < 10 || rect.height < 10) return;
  const { w, h, ctx } = syncCanvasSize(canvas, rect.width, rect.height);
  ctx.clearRect(0, 0, w, h);

  const DATA = analysis;
  const N = DATA.frames.length;
  if (!N) return;

  const dark = isDarkChartTheme();
  const gridStroke = dark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(113, 113, 122, 0.16)';
  const tickStroke = dark ? 'rgba(255, 255, 255, 0.22)' : 'rgba(113, 113, 122, 0.24)';
  const axisLabel = dark ? '#9ca3af' : '#71717a';
  const targetColor = dark ? '#38bdf8' : '#0284c7';
  const aimColor = dark ? '#fb923c' : '#ea580c';
  const aimMutedColor = dark ? 'rgba(251, 146, 60, 0.34)' : 'rgba(234, 88, 12, 0.28)';
  const playheadColor = dark ? '#F3ACF0' : '#18181b';

  const padL = 42;
  const padR = 14;
  const padT = 10;
  const padB = 22;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const duration = Math.max(DATA.frames.at(-1).t, 0.001);
  const xAtTime = sec => padL + sec / duration * plotW;
  const xOf = i => xAtTime(DATA.frames[i].t);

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
  for (const seg of showDiagnosis ? DATA.missSegments : []) {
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
    const vals = DATA.frames.map(f => hasAimVisualEvidence(f) ? Math.hypot(...f.errNorm) : null);
    const { maxV, clipped } = computeErrorCurveScale(vals);
    const yOf = (v) => padT + plotH - (Math.min(v, maxV) / maxV) * plotH;

    [0.25, 0.5, 0.75, 1].forEach((fraction) => {
      const gv = maxV * fraction;
      const y = yOf(gv);
      ctx.strokeStyle = gridStroke;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padL, y); ctx.lineTo(w - padR, y);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = axisLabel;
      ctx.font = '10px "Inter", -apple-system, sans-serif';
      const suffix = clipped && fraction === 1 ? '×+' : '×';
      ctx.fillText(`${gv.toFixed(1)}${suffix}`, 4, y + 3);
    });

    for (let i = 0; i < N - 1; i++) {
      if (vals[i] === null || vals[i + 1] === null
        || DATA.frames[i].target.trackId !== DATA.frames[i + 1].target.trackId) continue;
      const x0 = xOf(i);
      const x1 = xOf(i + 1);
      const y0 = yOf(vals[i]);
      const y1 = yOf(vals[i + 1]);
      ctx.strokeStyle = displayMark(DATA.frames[i + 1]).color;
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
      minV = Math.min(minV, f.unwrapped[keyA]);
      maxV = Math.max(maxV, f.unwrapped[keyA]);
      if (hasAimVisualEvidence(f) && f.unwrapped[keyT] !== null) {
        minV = Math.min(minV, f.unwrapped[keyT]);
        maxV = Math.max(maxV, f.unwrapped[keyT]);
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
      ctx.strokeStyle = gridStroke;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padL, y); ctx.lineTo(w - padR, y);
      ctx.stroke();
      ctx.fillStyle = axisLabel;
      ctx.font = '10px "Inter", -apple-system, sans-serif';
      ctx.fillText(`${Math.round(v)}`, 6, y + 3);
    }

    for (let i = 0; i < N - 1; i++) {
      const f0 = DATA.frames[i];
      const f1 = DATA.frames[i + 1];
      if (!hasAimVisualEvidence(f0) || !hasAimVisualEvidence(f1) || f0.target.trackId !== f1.target.trackId) continue;
      const x0 = xOf(i);
      const x1 = xOf(i + 1);
      const yt0 = yOf(f0.unwrapped[keyT]);
      const yt1 = yOf(f1.unwrapped[keyT]);
      const ya0 = yOf(f0.unwrapped[keyA]);
      const ya1 = yOf(f1.unwrapped[keyA]);
      const isMiss = showDiagnosis && isAimDiagnosis(f1.state);
      const gw = gunWeight ? (0.45 + 0.55 * f1.gunScore) : 0.9;
      ctx.fillStyle = isMiss
        ? `rgba(220, 38, 38, ${(0.14 + 0.24 * gw).toFixed(2)})`
        : (showDiagnosis && f1.state === 'on_target' ? 'rgba(22, 163, 74, 0.20)' : 'rgba(113, 113, 122, 0.08)');
      ctx.beginPath();
      ctx.moveTo(x0, yt0); ctx.lineTo(x1, yt1);
      ctx.lineTo(x1, ya1); ctx.lineTo(x0, ya0);
      ctx.closePath();
      ctx.fill();
    }

    // Target curve (ocean cyan-blue)
    ctx.strokeStyle = targetColor;
    ctx.lineWidth = 2.1;
    ctx.beginPath();
    let started = false;
    for (let i = 0; i < N; i++) {
      const v = DATA.frames[i].unwrapped[keyT];
      if (v === null || !hasAimVisualEvidence(DATA.frames[i])) { started = false; continue; }
      const x = xOf(i);
      const y = yOf(v);
      if (!started || DATA.frames[i - 1]?.target?.trackId !== DATA.frames[i].target.trackId) {
        ctx.moveTo(x, y);
        started = true;
      } else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // Aim trajectory curve (orange; subtle outside active firing spans so active spans stand out)
    for (let i = 0; i < N - 1; i++) {
      const active = !DATA.meta.firingOnly || DATA.meta.firingMode === 'none' || DATA.frames[i].firing || DATA.frames[i + 1].firing;
      ctx.strokeStyle = active ? aimColor : aimMutedColor;
      ctx.lineWidth = active ? 2.1 : 1.25;
      ctx.beginPath();
      ctx.moveTo(xOf(i), yOf(DATA.frames[i].unwrapped[keyA]));
      ctx.lineTo(xOf(i + 1), yOf(DATA.frames[i + 1].unwrapped[keyA]));
      ctx.stroke();
    }
  }

  // Time ticks
  ctx.fillStyle = axisLabel;
  ctx.font = '10px "Menlo", "Monaco", "Consolas", monospace';
  const dur = duration;
  const step = dur <= 3 ? 0.25 : dur <= 6 ? 0.5 : 1.0;
  for (let sec = 0; sec <= dur + 0.001; sec += step) {
    const x = xAtTime(sec);
    ctx.strokeStyle = tickStroke;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, padT + plotH); ctx.lineTo(x, padT + plotH + 4);
    ctx.stroke();
    ctx.fillText(`${(DATA.meta.clipStart + sec).toFixed(2)}s`, Math.max(padL - 8, x - 16), h - 5);
  }

  // Playhead needle
  const px = xOf(idx);
  ctx.strokeStyle = playheadColor;
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  ctx.moveTo(px, 3); ctx.lineTo(px, padT + plotH);
  ctx.stroke();
  ctx.fillStyle = playheadColor;
  ctx.beginPath();
  ctx.moveTo(px, 9.5); ctx.lineTo(px - 4.5, 3); ctx.lineTo(px + 4.5, 3);
  ctx.closePath();
  ctx.fill();

  for (const { el, seg } of chipEntries) {
    el.classList.toggle('current', idx >= seg.startFrame && idx <= seg.endFrame);
  }
}
