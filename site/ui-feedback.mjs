export function createNotice(node, duration = 3500, onExpire) {
  let timer;
  return (message, timeout = duration) => {
    clearTimeout(timer);
    node.hidden = !message;
    node.textContent = message || '';
    if (message && timeout > 0) timer = setTimeout(() => {
      if (onExpire) return onExpire(node);
      node.hidden = true;
      node.textContent = '';
    }, timeout);
  };
}

export function dismissOnBackdrop(dialog, dismiss = () => dialog.close(), options) {
  const outside = event => {
    if (event.target !== dialog) return false;
    const rect = dialog.getBoundingClientRect();
    return event.clientX < rect.left || event.clientX > rect.right ||
      event.clientY < rect.top || event.clientY > rect.bottom;
  };
  // Dragging a selection beyond the dialog can retarget the click to the backdrop.
  let pressedOutside = false;
  dialog.addEventListener('pointerdown', event => {
    pressedOutside = outside(event);
  }, options);
  dialog.addEventListener('click', event => {
    const shouldDismiss = pressedOutside && outside(event);
    pressedOutside = false;
    if (shouldDismiss) dismiss();
  }, options);
}

export function renderRecordingPhase(node, phase) {
  node.hidden = !phase;
  const label = phase?.label || '';
  if (node.textContent !== label) node.textContent = label;
  node.dataset.stage = phase?.kind || '';
}

export function cacheCleanupMessage(stats) {
  if (stats.cleanupMessage) return stats.cleanupMessage;
  if (stats.pendingDeletes) return '部分文件被占用，助手会自动重试。';
  if (stats.removed === 0) return stats.activeClips ? '缓存正在使用，暂无可清理内容。' : '暂无可清理的闲置缓存。';
  return '已清理闲置缓存。';
}
