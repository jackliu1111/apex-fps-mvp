import { hasAimVisualEvidence } from './aim-review-engine.mjs';

// X/Y are crosshair offsets in target half-widths/half-heights. Z is elapsed replay time.
export function buildRelativeTrajectory(frames, fps) {
  const maxGap = Math.min(0.155, 2.5 / (fps || 30));
  let extent = 1;
  let previous = null;
  const magnitudes = [];
  const points = frames.map((frame) => {
    const [x, y] = frame.errNorm ?? [];
    if (!hasAimVisualEvidence(frame) || ![x, y, frame.t].every(Number.isFinite)) {
      previous = null;
      return null;
    }
    const track = frame.target.trackId;
    const point = {
      x, y, time: frame.t,
      track,
      estimated: Boolean(frame.target.interpolated || frame.targetSource === 'propagated'),
      connected: Boolean(previous && track != null && previous.track === track
        && frame.t > previous.time && frame.t - previous.time <= maxGap),
    };
    const mag = Math.max(Math.abs(x), Math.abs(y));
    magnitudes.push(mag);
    extent = Math.max(extent, mag);
    previous = point;
    return point;
  });
  const exactExtent = Math.ceil(extent);
  let displayExtent = exactExtent;
  if (exactExtent > 6 && magnitudes.length) {
    magnitudes.sort((a, b) => a - b);
    const p90 = magnitudes[Math.floor((magnitudes.length - 1) * 0.9)];
    displayExtent = Math.min(exactExtent, Math.min(8, Math.max(2, Math.ceil(p90 * 1.25))));
  }
  return { points, extent: exactExtent, displayExtent, duration: Math.max(0, frames.at(-1)?.t || 0) };
}

function clampUnit(value) {
  return Math.max(-1, Math.min(1, value));
}

const VIEWS = { oblique: [0.86, 0.34], front: [0, 0], side: [Math.PI / 2, 0] };

function svgElement(name, attrs = {}) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', name);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  return node;
}

export function createAimReviewTrajectory(root, t) {
  if (!root) return { setAnalysis() {}, setFrame() {} };
  root.innerHTML = `
    <div class="aim-trajectory-empty" data-aim-trajectory-empty hidden>
      <strong data-i18n="aim_3d_empty"></strong>
      <p data-i18n="aim_3d_empty_help"></p>
    </div>
    <div data-aim-trajectory-plot hidden>
    <div class="aim-trajectory-tools">
      <div class="aim-segmented" role="group" data-i18n-aria="aim_3d_view">
        <span class="aim-speed-label" data-i18n="aim_3d_view"></span>
        ${Object.keys(VIEWS).map(view => `<button type="button" class="aim-seg-btn"
          data-aim-3d-view="${view}" data-i18n="aim_3d_${view}"></button>`).join('')}
      </div>
      <div class="aim-trajectory-key">
        <span class="aim-trajectory-observed" data-i18n="aim_3d_observed"></span>
        <span class="aim-trajectory-estimated" data-i18n="aim_3d_interpolated"></span>
      </div>
    </div>
    <svg role="img" data-i18n-aria="aim_3d_axes"></svg>
    <div class="aim-trajectory-readout"></div>
    <div class="aim-trajectory-caption" data-i18n="aim_3d_axes"></div>
    </div>`;
  for (const el of root.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const el of root.querySelectorAll('[data-i18n-aria]')) el.setAttribute('aria-label', t(el.dataset.i18nAria));
  const svg = root.querySelector('svg');
  const plot = root.querySelector('[data-aim-trajectory-plot]');
  const empty = root.querySelector('[data-aim-trajectory-empty]');
  const readout = root.querySelector('.aim-trajectory-readout');
  let frames = [];
  let data = buildRelativeTrajectory([], 30);
  let index = 0;
  let view = 'oblique';
  let project;
  let slice;
  let marker;

  function elapsedZ(time) {
    return data.duration ? 3 * time / data.duration - 1.5 : -1.5;
  }

  function updateCursor() {
    const frame = frames[index];
    if (!frame || !slice) return;
    const z = elapsedZ(frame.t);
    const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
    slice.setAttribute('points', corners.map(([x, y]) => project(x, y, z).join(',')).join(' '));
    svg.dataset.frame = String(index);
    const point = data.points[index];
    const time = t('aim_3d_time', { sec: frame.t.toFixed(2) });
    if (!point) {
      marker.setAttribute('visibility', 'hidden');
      readout.textContent = `${time} · ${t(frame.singleFrameBody ? 'aim_3d_single' : 'aim_3d_gap')}`;
      return;
    }
    const [px, py] = project(
      clampUnit(point.x / data.displayExtent),
      clampUnit(point.y / data.displayExtent),
      z,
    );
    marker.setAttribute('cx', px);
    marker.setAttribute('cy', py);
    marker.setAttribute('visibility', 'visible');
    marker.setAttribute('class', point.estimated ? 'aim-trajectory-marker estimated' : 'aim-trajectory-marker');
    const evidence = t(point.estimated ? 'aim_3d_interpolated' : 'aim_3d_observed');
    readout.textContent = `${time} · X ${point.x.toFixed(2)} · Y ${point.y.toFixed(2)} · ${evidence}`;
  }

  function draw() {
    for (const button of root.querySelectorAll('[data-aim-3d-view]')) {
      const selected = button.getAttribute('data-aim-3d-view') === view;
      button.classList.toggle('active', selected);
      button.setAttribute('aria-pressed', String(selected));
    }
    svg.replaceChildren();
    delete svg.dataset.frame;
    slice = null;
    readout.textContent = '';
    if (plot.hidden) return;
    const width = svg.clientWidth, height = svg.clientHeight;
    if (!width || !height) return;
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    const [yaw, pitch] = VIEWS[view];
    const co = Math.cos(yaw), si = Math.sin(yaw), up = Math.sin(pitch), flat = Math.cos(pitch);
    // Fit all eight corners of the orthographic projection, reserving room for axis labels.
    const halfWidth = co + 1.5 * si;
    const halfHeight = flat + (si + 1.5 * co) * up;
    const scale = Math.min((width - 96) / (2 * halfWidth), (height - 36) / (2 * halfHeight));
    project = (x, y, z) => [
      width / 2 + (co * x + si * z) * scale,
      height / 2 - (flat * y + up * (co * z - si * x)) * scale,
    ];
    function path(d, className) {
      svg.append(svgElement('path', { d, class: className }));
    }
    function line(a, b, className) {
      path(`M${project(...a)}L${project(...b)}`, className);
    }
    function label(text, x, y, z, dx, dy) {
      const [px, py] = project(x, y, z);
      const node = svgElement('text', { x: px + dx, y: py + dy });
      node.textContent = text;
      svg.append(node);
    }
    const start = -1.5, end = 1.5;
    for (const x of [-1, 0, 1]) line([x, -1, start], [x, -1, end], 'aim-trajectory-grid');
    for (const z of [start, 0, end]) line([-1, -1, z], [1, -1, z], 'aim-trajectory-grid');
    line([0, 0, start], [0, 0, end], 'aim-trajectory-center');
    const suffix = data.displayExtent < data.extent ? '+' : '';
    if (view !== 'side') {
      line([-1, -1, start], [1, -1, start], 'aim-trajectory-axis');
      label(`X +${data.displayExtent}${suffix}`, 1, -1, start, 3, 11);
    }
    line([-1, -1, start], [-1, 1, start], 'aim-trajectory-axis');
    label(`Y +${data.displayExtent}${suffix}`, -1, 1, start, -6, -5);
    if (view !== 'front') {
      line([-1, -1, start], [-1, -1, end], 'aim-trajectory-axis');
      label('0 s', -1, -1, start, -16, 12);
      label(`Z ${data.duration.toFixed(1)} s`, -1, -1, end, 3, 12);
    }
    slice = svgElement('polygon', { class: 'aim-trajectory-slice' });
    svg.append(slice);
    const measured = [], estimated = [], dots = [];
    let last, lastSegments;
    for (const point of data.points) {
      if (!point) { last = null; lastSegments = null; continue; }
      const here = project(
        clampUnit(point.x / data.displayExtent),
        clampUnit(point.y / data.displayExtent),
        elapsedZ(point.time),
      )
        .map(n => n.toFixed(2)).join(',');
      if (point.connected && last) {
        const segments = last.estimated || point.estimated ? estimated : measured;
        if (lastSegments !== segments) segments.push(`M${last.here}`);
        segments.push(`L${here}`);
        lastSegments = segments;
      } else {
        lastSegments = null;
      }
      if (!point.estimated) dots.push(`M${here}h0`);
      last = { here, estimated: point.estimated };
    }
    path(estimated.join(''), 'aim-trajectory-estimate-line');
    path(measured.join(''), 'aim-trajectory-measure-line');
    path(dots.join(''), 'aim-trajectory-points');
    marker = svgElement('circle', { class: 'aim-trajectory-marker', r: 4 });
    svg.append(marker);
    updateCursor();
  }

  root.querySelector('.aim-segmented').addEventListener('click', event => {
    const button = event.target.closest('[data-aim-3d-view]');
    if (!button) return;
    view = button.getAttribute('data-aim-3d-view');
    draw();
  });
  new ResizeObserver(draw).observe(svg);
  return {
    setAnalysis(analysis) {
      frames = analysis?.frames ?? [];
      data = buildRelativeTrajectory(frames, analysis?.meta.fps);
      plot.hidden = !data.points.some(Boolean);
      empty.hidden = !frames.length || !plot.hidden;
      index = 0;
      draw();
    },
    setFrame(next) {
      index = next;
      updateCursor();
    },
  };
}
