export function axisWindow(duration, span, anchor, fraction = 0.5, minimum = 1) {
  span = Math.max(Math.min(duration, minimum), Math.min(span, duration));
  const start = Math.max(0, Math.min(anchor - span * fraction, duration - span));
  return {start, end: start + span};
}

export function pointerFraction(event, rect) {
  if (!(rect.width > 0)) return 0;
  return Math.max(0, Math.min(1, (event.clientX - (rect.left ?? rect.x)) / rect.width));
}

export function wheelWindow(event, element, low, high, duration, minimum) {
  const box = element.getBoundingClientRect();
  if (!box.width || !duration) return;
  event.preventDefault();
  const span = high - low;
  if (event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
    const delta = event.shiftKey ? (event.deltaY || event.deltaX) : event.deltaX;
    return axisWindow(duration, span, low + delta * span / box.width, 0, minimum);
  }
  if (!event.deltaY) return;
  const fraction = pointerFraction(event, box);
  const factor = Math.max(0.5, Math.min(2, 1 + event.deltaY * 0.002));
  return axisWindow(duration, span * factor, low + fraction * span, fraction, minimum);
}

export function renderTicks(node, low, high, format) {
  if (!node) return;
  const labels = [low, (low + high) / 2, high].map(value => format(value));
  if (node.textContent === labels.join('')) return;
  node.replaceChildren(...labels.map(text => {
    const label = document.createElement('span');
    label.textContent = text;
    return label;
  }));
}

export function positionPlayhead(cursor, time, low, high) {
  cursor.hidden = time < low || time > high;
  cursor.style.left = (time - low) / (high - low) * 100 + '%';
}
