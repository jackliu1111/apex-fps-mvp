export const activeDelivery = job => !['complete', 'failed', 'cancelled'].includes(job.state);
export const deliveryAction = job => job.restoring || job.state === 'retrying' ? '补传' : '上传';

export function deliverySpeed(bytesPerSec) {
  if (!(bytesPerSec > 0)) return '';
  if (bytesPerSec < 1000) return ' · ' + Math.ceil(bytesPerSec) + ' B/s';
  if (bytesPerSec < 100000) return ' · ' + Math.round(bytesPerSec / 1000) + ' kB/s';
  return ' · ' + (bytesPerSec / 1e6).toFixed(1) + ' MB/s';
}

export function deliveryPercent(job) {
  if (job.state === 'complete') return 100;
  if (!job.size || !job.sent) return 0;
  return Math.min(99, Math.max(0, Math.floor(job.sent * 100 / job.size)));
}

// Coordinates always refer to the submitted interval. Keyframe padding belongs only to the output file.
export function visibleProgress({start, end}, job) {
  const range = job.requestedRange;
  const cursor = range.start + (range.end - range.start) * deliveryPercent(job) / 100;
  const left = Math.max(start, range.start), right = Math.min(end, cursor);
  if (left >= right) return null;
  return {start: left, end: right};
}

export function sameDestination(left, right) {
  return Boolean(left?.roomId && left.roomId === right?.roomId && left.origin === right?.origin &&
    (left.basePath || '') === (right.basePath || ''));
}

// Poll only the small, authenticated job receipts. Avoid overlapping requests or
// repainting an unchanged timeline while the user is dragging a handle.
export function observeDeliveries({client, onChange, onError = () => {}}) {
  const controller = new AbortController();
  const {signal} = controller;
  const {staging, autoUpload} = client.recordings;
  const push = client.getState().capabilities.includes('room-events') && client.recordings.onRoomChange;
  let timer, busy, requested = false, previous, lastError, interval = 1200;
  // Task progress still polls quickly. Room changes use the authenticated
  // recording stream with periodic reconciliation if a notification is missed.
  let bindingStatus, invalidated = true, nextCheck = 0;
  async function read() {
    try {
      const checkRoom = !push || invalidated || Date.now() >= nextCheck || bindingStatus?.active;
      invalidated = false;
      const [{jobs = [], saved = []}, binding] = await Promise.all([
        staging.deliveries(null, signal),
        checkRoom && client.getState().capabilities.includes('auto-upload') ? autoUpload.status(signal) : bindingStatus,
      ]);
      if (signal.aborted) return;
      if (checkRoom) {
        bindingStatus = binding;
        nextCheck = Date.now() + 10000;
      }
      lastError = null;
      interval = jobs.some(activeDelivery) || ['preparing', 'cutting'].includes(binding?.stage) ? 250 : 1200;
      const value = {jobs, saved: saved.slice().sort((a,b) => a.id.localeCompare(b.id)), binding};
      const signature = JSON.stringify(value);
      if (signature !== previous) {
        previous = signature;
        onChange(value);
      }
    } catch (error) {
      if (signal.aborted) return;
      invalidated = true;
      previous = null;
      interval = 2500;
      if (lastError !== error.message) {
        lastError = error.message;
        onError(error);
      }
    } finally {
      busy = null;
      if (!signal.aborted) timer = setTimeout(refresh, requested ? 0 : interval);
    }
  }
  function refresh() {
    if (signal.aborted) return;
    clearTimeout(timer);
    if (busy) {
      requested = true;
      return busy;
    }
    requested = false;
    busy = read();
    return busy;
  }
  function invalidate() {
    invalidated = true;
    void refresh();
  }
  const unsubscribe = push ? push(invalidate) : null;
  globalThis.addEventListener?.('focus', invalidate, {signal});
  globalThis.addEventListener?.('pageshow', invalidate, {signal});
  void refresh();
  return {
    refresh,
    dispose() {
      clearTimeout(timer);
      unsubscribe?.();
      globalThis.removeEventListener?.('focus', invalidate);
      controller.abort();
    },
  };
}
