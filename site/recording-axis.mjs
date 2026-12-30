import {deliveryPercent, visibleProgress} from './recording-delivery.mjs';
import {formatTime, parseTime, rangeLabel} from './media-time.mjs';
import {axisWindow, pointerFraction, positionPlayhead, renderTicks, wheelWindow} from './timeline-scale.mjs';
import {ensureCanvasSize, paintLayeredWaveform, resolveWaveColor} from './waveform-renderer.mjs';
import {resolveWaveBarLayout} from './waveform-layers.mjs';
import {appendAudioPeaks} from './audio-peaks.mjs';
import {createMediaReadSource} from './media-read-source.mjs';

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const hundredths = time => Math.round(time * 100) / 100;

export function adjustEdge(clip, edge, seconds, duration) {
  const limits = edge === 'start' ? [0, clip.end - 0.01] : [clip.start + 0.01, duration];
  return {...clip, [edge]: clamp(hundredths(seconds), ...limits)};
}

// Retain only peaks for the visible interval. Never materialize the original PCM or run the model here.
async function decodeVisiblePeaks({MB, file, analysis, window, width, signal}) {
  const {start, end} = window, span = end - start;
  const input = new MB.Input({formats: MB.ALL_FORMATS, source: createMediaReadSource({MB, file})});
  const dispose = () => input.dispose();
  signal.addEventListener('abort', dispose, {once: true});
  try {
    signal.throwIfAborted();
    const track = (await input.getAudioTracks())[analysis.analysisAudioTrackIndex];
    if (!track) throw new Error('原录像音轨不可用');
    const wave = {peaks: new Float32Array(width), step: span / width, decodedUntil: 0};
    const origin = analysis.origin + start;
    const audio = new MB.AudioBufferSink(track);
    for await (const buffer of audio.buffers(origin, analysis.origin + end)) {
      signal.throwIfAborted();
      appendAudioPeaks(wave, buffer, origin, span);
    }
    return {...wave, start};
  } finally {
    signal.removeEventListener('abort', dispose);
    if (!signal.aborted) dispose();
  }
}

export function mountRecordingAxis({host, MB, file, analysis, view, signal, focusClip, seek, trim, notice}) {
  const {duration, waveform, gunshot} = analysis;
  const summary = {peaks: waveform, step: duration / waveform.length};
  // Both summaries already use video time. Only decoded detail has a local start.
  const scoreTimeline = {
    groupScores: gunshot, groupCount: 1, groupScoreFrames: gunshot.length,
    frameSeconds: duration / gunshot.length,
  };
  host.innerHTML = `
    <div class="rw-toolbar">
      <div class="rw-range">
        <input data-edge="start" aria-label="选片起点" spellcheck="false" inputmode="decimal">
        <span>–</span>
        <input data-edge="end" aria-label="选片终点" spellcheck="false" inputmode="decimal">
      </div>
      <button type="button" data-action="prev" aria-label="上一段" title="上一段 [">‹</button>
      <button type="button" data-action="next" aria-label="下一段" title="下一段 ]">›</button>
      <button type="button" data-action="select" aria-pressed="false">选中</button>
      <button type="button" data-action="ignore">忽略</button>
      <div class="rw-zoom">
        <button type="button" data-action="out" title="缩小" aria-label="缩小">−</button>
        <button type="button" data-action="fit" title="显示全部" aria-label="显示全部"></button>
        <button type="button" data-action="in" title="放大" aria-label="放大">+</button>
      </div>
    </div>
    <div class="rw-rail" tabindex="0" role="slider" aria-label="原录像时间" aria-valuemin="0">
      <canvas data-wave-canvas></canvas><div class="rw-segments"></div>
      <div class="rw-cursor"></div><div class="rw-hover" hidden></div>
    </div>
    <div class="rw-ticks"></div>`;
  const find = selector => host.querySelector(selector);
  const rail = find('.rw-rail'), segments = find('.rw-segments'), canvas = find('canvas');
  const cursor = find('.rw-cursor'), hover = find('.rw-hover');
  const inputs = [...host.querySelectorAll('[data-edge]')];
  const action = id => find('[data-action="' + id + '"]');
  const span = () => view.end - view.start;
  const pct = time => (time - view.start) * 100 / span() + '%';
  const timeAt = event => view.start + pointerFraction(event, rail.getBoundingClientRect()) * span();
  let current = {clips: [], index: -1, deliveries: []};
  const waveColor = resolveWaveColor(canvas);
  let dpr = 1, position = 0, drag, detail, decoder, timer;
  const clip = () => current.clips[current.index];

  function readout(range) {
    for (const input of inputs) {
      const text = range ? formatTime(range[input.dataset.edge], 2) : '';
      if (document.activeElement !== input) input.value = text;
      input.style.width = (text.length + 1) + 'ch';
      input.disabled = !range || range.excluded;
    }
  }

  function paint() {
    const {clips, index, deliveries} = current;
    const visible = drag?.range ? clips.map((c, i) => i === index ? drag.range : c) : clips;
    const elements = [];
    visible.forEach((range, i) => {
      if (range.end < view.start || range.start > view.end) return;
      const segment = document.createElement('div');
      segment.className = 'rw-segment';
      segment.dataset.clip = i;
      segment.title = rangeLabel(range);
      segment.style.left = pct(range.start);
      segment.style.width = 100 * (range.end - range.start) / span() + '%';
      segment.classList.toggle('active', index === i);
      segment.classList.toggle('unchecked', !range.selected);
      segment.classList.toggle('ignored', range.excluded);
      const delivery = deliveries.find(d => d.requestedRange.start === range.start && d.requestedRange.end === range.end);
      const label = document.createElement('span');
      label.textContent = delivery ? (delivery.state === 'complete' ? '已上传' : deliveryPercent(delivery) + '%')
        : range.excluded ? '已忽略' : '#' + (i + 1);
      segment.classList.toggle('delivering', !!delivery);
      segment.append(label);
      elements.push(segment);
      if (index !== i || range.excluded) return;
      for (const edge of ['start', 'end']) {
        const handle = document.createElement('i');
        handle.className = 'rw-edge';
        handle.dataset.handle = edge;
        handle.style.left = pct(range[edge]);
        handle.title = edge === 'start' ? '调整起点' : '调整终点';
        elements.push(handle);
      }
    });
    segments.replaceChildren(...elements);
    readout(visible[index]);
    const highlights = visible.filter(c => c.excluded).map(({start, end}) => ({start, end, color: '#c8d0df'}));
    for (const job of deliveries) {
      const range = visibleProgress(view, job);
      if (range) highlights.push({...range, color: '#0ba24b', background: 'rgba(22, 163, 74, 0.20)'});
    }
    paintLayeredWaveform({
      canvas, context: canvas.getContext('2d'), dpr, wave: detail ?? summary, scoreTimeline,
      start: view.start, end: view.end, waveColor, highlights,
    });
    canvas.dataset.resolution = detail ? 'detail' : 'summary';
    updatePosition(position);
  }

  function updatePosition(time) {
    position = time;
    positionPlayhead(cursor, time, view.start, view.end);
    rail.setAttribute('aria-valuenow', time.toFixed(2));
    rail.setAttribute('aria-valuetext', formatTime(time, 2));
  }

  function resize() {
    clearTimeout(timer);
    decoder?.abort();
    detail = null;
    if (!canvas.clientWidth || !canvas.clientHeight) return;
    dpr = ensureCanvasSize(canvas).dpr;
    const width = resolveWaveBarLayout(canvas.width, dpr).barCount;
    renderTicks(find('.rw-ticks'), view.start, view.end, time => formatTime(time, span() < 60 ? 2 : 0));
    action('fit').textContent = (duration / span()).toFixed(1).replace(/\.0$/, '') + '×';
    action('fit').disabled = action('out').disabled = span() >= duration;
    action('in').disabled = span() <= 1;
    paint();
    // Only decode once the user has stopped zooming, when there are fewer peaks than bars.
    if (!width || span() >= duration || analysis.waveform.length * span() >= duration * width) return;
    timer = setTimeout(async () => {
      const request = decoder = new AbortController();
      try {
        const peaks = await decodeVisiblePeaks({MB, file, analysis, window: {...view}, width, signal: request.signal});
        if (request.signal.aborted) return;
        detail = peaks;
        paint();
      } catch (error) {
        if (!request.signal.aborted && !signal.aborted) notice('无法放大原录像声音，已保留波形摘要');
      }
    }, 160);
  }

  function zoom(value, anchor = position) {
    setView(axisWindow(duration, value, anchor));
  }

  function setView(next) {
    if (drag) return;
    Object.assign(view, next);
    hover.hidden = true;
    resize();
  }

  function reveal(time) {
    if (time < view.start || time > view.end) zoom(span(), time);
  }

  function commit(edge, seconds) {
    const range = clip();
    if (!range || range.excluded) return;
    if (!Number.isFinite(seconds)) {
      notice('请输入有效的选片时间');
      return;
    }
    const next = adjustEdge(range, edge, seconds, duration);
    if (next[edge] !== range[edge]) trim(next, edge);
    reveal(next[edge]);
  }

  function nudge(event, edge) {
    event.preventDefault();
    const direction = event.key === 'ArrowDown' ? -1 : 1;
    commit(edge, clip()[edge] + direction * (event.shiftKey ? 0.1 : 0.01));
  }

  for (const input of inputs) {
    const edge = input.dataset.edge;
    input.onfocus = () => input.select();
    input.onblur = () => {
      if (signal.aborted || !clip()) return;
      if (input.value !== formatTime(clip()[edge], 2)) commit(edge, parseTime(input.value));
      readout(clip());
    };
    input.onkeydown = event => {
      event.stopPropagation();
      if (event.key === 'Escape') input.value = formatTime(clip()[edge], 2);
      if (event.key === 'Enter' || event.key === 'Escape') input.blur();
      else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        nudge(event, edge);
        input.value = formatTime(clip()[edge], 2);
      }
    };
  }
  rail.setAttribute('aria-valuemax', duration);
  rail.onpointerdown = event => {
    if (event.button !== 0 || drag) return;
    event.preventDefault();
    rail.focus({preventScroll: true});
    rail.setPointerCapture(event.pointerId);
    hover.hidden = true;
    const edge = event.target.dataset.handle;
    const index = event.target.closest('[data-clip]')?.dataset.clip;
    drag = {pointerId: event.pointerId, edge, start: timeAt(event), x: event.clientX, index};
  };
  rail.onpointermove = event => {
    if (!drag) {
      const time = timeAt(event);
      hover.hidden = false;
      hover.textContent = formatTime(time, 2);
      hover.style.left = pct(time);
      return;
    }
    if (drag.pointerId !== event.pointerId) return;
    if (drag.edge && clip()) {
      const next = clip()[drag.edge] + timeAt(event) - drag.start;
      drag.range = adjustEdge(clip(), drag.edge, next, duration);
      paint();
    } else if (Math.abs(event.clientX - drag.x) > 3) {
      drag.scrub = true;
      updatePosition(timeAt(event));
    }
  };
  rail.onpointerleave = () => { hover.hidden = true; };
  rail.onpointerup = event => {
    if (drag?.pointerId !== event.pointerId) return;
    const {edge, range, index, scrub} = drag;
    drag = null;
    if (edge) {
      if (range) commit(edge, range[edge]);
      else if (clip()) seek(clip()[edge]);
    } else if (index !== undefined && !scrub && Number(index) !== current.index) focusClip(Number(index));
    else seek(timeAt(event));
  };
  rail.onlostpointercapture = () => { if (drag) { drag = null; paint(); } };
  rail.onwheel = event => {
    if (drag) return;
    const next = wheelWindow(event, rail, view.start, view.end, duration, 1);
    if (next) setView(next);
  };
  rail.onkeydown = event => {
    if (event.key === 'Home') seek(view.start);
    else if (event.key === 'End') seek(view.end);
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      seek(clamp(position + (event.key === 'ArrowLeft' ? -1 : 1) * (event.shiftKey ? 1 : 0.1), 0, duration));
    } else if (event.key === '+' || event.key === '=') zoom(span() / 2);
    else if (event.key === '-') zoom(span() * 2);
    else return;
    event.preventDefault();
    event.stopPropagation();
  };
  action('fit').onclick = () => zoom(duration);
  action('in').onclick = () => zoom(span() / 2, position < view.start || position > view.end ? (view.start + view.end) / 2 : position);
  action('out').onclick = () => zoom(span() * 2, (view.start + view.end) / 2);
  const observer = new ResizeObserver(resize);
  observer.observe(rail);
  signal.addEventListener('abort', () => {
    observer.disconnect();
    clearTimeout(timer);
    decoder?.abort();
  }, {once: true});
  return {
    action, reveal, updatePosition,
    render(model) {
      current = model;
      const range = clip();
      find('.rw-range').hidden = !range;
      for (const key of ['prev', 'next', 'ignore', 'select']) action(key).hidden = !range;
      action('prev').disabled = action('next').disabled = model.clips.length < 2;
      action('select').disabled = !range || range.excluded;
      action('select').textContent = range?.selected ? '✓ 选中' : '选中';
      action('select').setAttribute('aria-pressed', !!range?.selected);
      action('ignore').textContent = range?.excluded ? '恢复' : '忽略';
      paint();
    },
  };
}
