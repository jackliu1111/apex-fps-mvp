import { computeBoxIoU } from './aim-detector-postprocess.mjs';

const MAX_OBSERVATION_GAP = 0.155;

function contains(box, [x, y]) {
  return x >= box.x && x <= box.x + box.w && y >= box.y && y <= box.y + box.h;
}

function translate(box, dx, dy) {
  return { ...box, x: box.x + dx, y: box.y + dy };
}

function isPlausibleMatch(a, b) {
  return computeBoxIoU(a, b) >= 0.23;
}

/** Restrict a manual selection to one mutually unambiguous chain of observed enemy boxes. */
export function buildManualAimTrack(rawFrames, selection, candidatesAt) {
  const dets = new Array(rawFrames.length).fill(null);
  let rawDetectedFrames = 0;
  const result = () => ({ dets, rawDetectedFrames });
  const { frame, point } = selection;
  if (!rawFrames[frame] || !Array.isArray(point) || !point.every(Number.isFinite)) return result();

  function nextObservation(from, step) {
    let dx = 0;
    let dy = 0;
    for (let i = from + step; rawFrames[i]; i += step) {
      const boundary = rawFrames[Math.max(i, i - step)];
      if (boundary.weaponSwap || Math.abs(rawFrames[i].t - rawFrames[from].t) > MAX_OBSERVATION_GAP) break;
      dx += step * (boundary.dgX || 0);
      dy += step * (boundary.dgY || 0);
      if (Array.isArray(rawFrames[i].detections)) return { index: i, dx, dy };
    }
    return null;
  }

  function target(box, supported, interpolated = false) {
    return {
      trackId: 1, bbox: [box.x, box.y, box.w, box.h], anchor: [box.x + box.w / 2, box.y + box.h * 0.38],
      bar: null, conf: box.score, supported, interpolated, source: interpolated ? 'propagated' : 'detector',
    };
  }

  let seed = frame;
  let seedPoint = point;
  if (!Array.isArray(rawFrames[frame].detections)) {
    const prev = nextObservation(frame, -1);
    if (!prev) return result();
    seed = prev.index;
    seedPoint = [point[0] + prev.dx, point[1] + prev.dy];
  }
  const seedBoxes = candidatesAt(seed);
  const picked = seedBoxes.filter(box => contains(box, seedPoint));
  if (picked.length !== 1) return result();
  dets[seed] = target(picked[0], false);
  rawDetectedFrames++;

  for (const step of [1, -1]) {
    let from = seed;
    let box = picked[0];
    let previousBoxes = seedBoxes;
    for (let next; (next = nextObservation(from, step));) {
      const nextBoxes = candidatesAt(next.index);
      const predicted = translate(box, next.dx, next.dy);
      const matches = nextBoxes.filter(other => isPlausibleMatch(predicted, other));
      if (matches.length !== 1) break;
      const following = matches[0];
      // Require the same unique association in reverse at crossings.
      const reverse = translate(following, -next.dx, -next.dy);
      if (previousBoxes.filter(other => isPlausibleMatch(reverse, other)).length !== 1) break;
      const supported = Math.min(box.score, following.score) >= 0.35;
      dets[from].supported ||= supported;
      dets[next.index] = target(following, supported);
      rawDetectedFrames++;
      for (let i = from + step; i !== next.index; i += step) {
        const fraction = (rawFrames[i].t - rawFrames[from].t) / (rawFrames[next.index].t - rawFrames[from].t);
        const lerp = key => box[key] + fraction * (following[key] - box[key]);
        dets[i] = target({ x: lerp('x'), y: lerp('y'), w: lerp('w'), h: lerp('h'), score: Math.min(box.score, following.score) }, supported, true);
      }
      from = next.index;
      box = following;
      previousBoxes = nextBoxes;
    }
  }
  // An unsampled click must agree with the interpolation bracketed by two actual detections.
  if (seed !== frame) {
    const b = dets[frame]?.bbox;
    if (!b || !contains({ x: b[0], y: b[1], w: b[2], h: b[3] }, point)) {
      dets.fill(null);
      rawDetectedFrames = 0;
    }
  }
  return result();
}

/** Session-local canvas picking. The owner supplies the current analysis and redraws on change. */
export function createAimPickController({ root, stageCanvas, t, getSession, getFrame, canPick, pause, redraw, onChange }) {
  const button = root.querySelector('[data-aim-pick]');
  const clear = root.querySelector('[data-aim-pick-clear]');
  const status = root.querySelector('[data-aim-pick-status]');
  let selection = null;
  let armed = false;
  let displayed = -1;

  function referencePointAt(index) {
    if (armed || !canPick() || selection?.frame !== index || getSession()?.analysis.meta.manualTarget) return null;
    return selection.point;
  }

  function update() {
    button?.setAttribute('aria-pressed', String(armed));
    if (stageCanvas) stageCanvas.dataset.picking = String(armed);
    if (clear) {
      clear.hidden = !selection;
      clear.disabled = !selection;
    }
    if (!status) return;
    const analysis = getSession()?.analysis;
    const current = analysis?.frames[displayed];
    let key = '';
    if (armed) key = 'aim_pick_hint';
    else if (selection && current) {
      const observed = Boolean(current.target && (current.target.supported ?? current.inGate));
      if (!analysis.meta.manualTarget) key = displayed === selection.frame ? 'aim_pick_point' : 'aim_pick_lost';
      else if (analysis.meta.firingOnly && analysis.meta.firingMode !== 'none' && !current.firing) key = 'aim_pick_excluded';
      else if (displayed === selection.frame) key = observed ? 'aim_pick_seed' : 'aim_pick_point';
      else key = observed ? 'aim_pick_tracked' : 'aim_pick_lost';
    }
    const text = key ? t(key) : '';
    if (status.textContent !== text) status.textContent = text;
  }

  button?.addEventListener('click', () => {
    if (!canPick() || !getSession()) return;
    pause();
    armed = !armed;
    update();
    redraw();
  });
  clear?.addEventListener('click', () => {
    if (!getSession() || !selection) return;
    selection = null;
    armed = false;
    update();
    onChange();
  });
  stageCanvas?.addEventListener('click', event => {
    if (!armed || !canPick() || displayed < 0 || displayed !== getFrame()) return;
    const rect = stageCanvas.getBoundingClientRect();
    const meta = getSession()?.analysis.meta;
    if (!meta || rect.width <= 0 || rect.height <= 0) return;
    const x = (event.clientX - rect.left) / rect.width;
    const y = (event.clientY - rect.top) / rect.height;
    if (x < 0 || y < 0 || x > 1 || y > 1) return;
    pause();
    selection = { frame: displayed, point: [x * meta.width, y * meta.height] };
    armed = false;
    update();
    onChange();
  });

  return {
    get selection() { return selection; },
    get armed() { return armed; },
    referencePointAt,
    disarm() {
      armed = false;
      update();
    },
    reset() {
      armed = false;
      selection = null;
      displayed = -1;
      update();
    },
    paint(ctx, index, w, h, hasImage, showTether) {
      displayed = hasImage ? index : -1;
      update();
      const meta = getSession()?.analysis.meta;
      if (!meta || !selection || selection.frame !== displayed || !canPick()) return;
      const x = selection.point[0] * w / meta.width;
      const y = selection.point[1] * h / meta.height;
      ctx.save();
      if (showTether && referencePointAt(index)) {
        ctx.setLineDash([6, 4]);
        ctx.beginPath();
        ctx.moveTo(meta.crosshair[0] * w / meta.width, meta.crosshair[1] * h / meta.height);
        ctx.lineTo(x, y);
        ctx.strokeStyle = '#15191e';
        ctx.lineWidth = 3.5;
        ctx.stroke();
        ctx.strokeStyle = '#facc15';
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.setLineDash([]);
      }
      ctx.beginPath();
      ctx.arc(x, y, 6, 0, Math.PI * 2);
      ctx.strokeStyle = '#15191e';
      ctx.lineWidth = 4;
      ctx.stroke();
      ctx.strokeStyle = '#facc15';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.restore();
    },
  };
}
