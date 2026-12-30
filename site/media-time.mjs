const two = value => String(value).padStart(2, '0');

export function formatTime(seconds, decimals = 0, hours = 'padded') {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  const scale = 10 ** decimals;
  const ticks = decimals ? Math.round(seconds * scale) : Math.floor(seconds);
  const minutes = Math.floor(ticks / scale / 60);
  const showHours = hours !== 'minutes' && minutes >= 60;
  const h = Math.floor(minutes / 60);
  const prefix = showHours ? (hours === 'padded' ? two(h) : h) + ':' : '';
  const fraction = decimals ? '.' + String(ticks % scale).padStart(decimals, '0') : '';
  return prefix + two(showHours ? minutes % 60 : minutes) + ':' + two(Math.floor(ticks / scale) % 60) + fraction;
}

export function formatDuration(seconds) {
  return formatTime(seconds, 0, 'short');
}

export function rangeLabel({start, end}) {
  return formatTime(start, 2) + ' – ' + formatTime(end, 2);
}

export function parseTime(text) {
  if (!/^(?:\d+:){0,2}\d{1,6}(?:\.\d{1,3})?$/.test(text.trim())) return NaN;
  const parts = text.trim().split(':').map(Number);
  if (parts.slice(1).some(value => value >= 60)) return NaN;
  return parts.reduce((sum, part) => sum * 60 + part, 0);
}
