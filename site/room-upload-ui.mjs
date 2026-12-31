import { t } from './i18n.js';
import { parseRoomInvitation, resolveReviewRoomOrigin } from './review-room-links.mjs';
import { fetchRoomConfig } from './room-upload-client.mjs';
import { sourceExportSettings } from './export-policy.mjs';

function formatSec(value) {
  const sec = Math.max(0, Number(value) || 0);
  const m = Math.floor(sec / 60);
  const s = (sec % 60).toFixed(1).padStart(4, '0');
  return m > 0 ? `${m}:${s}` : `${sec.toFixed(1)}s`;
}

function formatMB(bytes) {
  if (!(bytes > 0)) return '0 MB';
  const mb = bytes / (1024 * 1024);
  return mb >= 100 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`;
}

function estimateClipBytes(clips, video, outputSettings) {
  const settings = sourceExportSettings(outputSettings, video || { displayWidth: 1920, displayHeight: 1080 });
  const totalSec = clips.reduce((acc, clip) => acc + Math.max(0, clip.end - clip.start), 0);
  return Math.ceil(totalSec * ((settings.videoBitrate + settings.audioBitrate) / 8));
}

export function mountRoomUploadUI({
  queue,
  getSource,
  getRecord,
  getSelectedClip,
  getOutputSettings,
  notify = () => {},
  origin = resolveReviewRoomOrigin(globalThis.location?.hostname, globalThis.location?.search),
} = {}) {
  const $ = (id) => document.getElementById(id);
  const mainBtn = $('upload-to-room-btn');
  const menuBtn = $('upload-to-room-menu-btn');
  const dialog = $('room-upload-dialog');
  const form = $('room-upload-form');
  const closeBtn = $('room-upload-close');
  const cancelDialogBtn = $('room-upload-cancel-dialog');
  const clipList = $('room-upload-clip-list');
  const syncSelectedBtn = $('room-upload-sync-selected');
  const clipSummary = $('room-upload-clip-summary');
  const modeJoinRadio = $('room-upload-mode-join');
  const modeCreateRadio = $('room-upload-mode-create');
  const joinFields = $('room-upload-join-fields');
  const createFields = $('room-upload-create-fields');
  const inviteInput = $('room-upload-invite');
  const passInput = $('room-upload-pass');
  const nickInput = $('room-upload-nickname');
  const keyField = $('room-upload-key-field');
  const keyInput = $('room-upload-create-key');
  const errorBox = $('room-upload-error');
  const submitBtn = $('room-upload-submit');

  const tray = $('room-upload-tray');
  const trayHeaderBtn = $('room-upload-tray-toggle');
  const trayBadge = $('room-upload-tray-badge');
  const trayRoomLabel = $('room-upload-room-label');
  const trayCopyInvite = $('room-upload-copy-invite');
  const trayOpenRoom = $('room-upload-open-room');
  const trayConfigRoom = $('room-upload-config-room');
  const trayRateSelect = $('room-upload-rate-preset');
  const trayRateCustom = $('room-upload-rate-custom');
  const trayPauseBtn = $('room-upload-pause-btn');
  const trayTasks = $('room-upload-tasks');

  let keyRequired = false;
  let configChecked = false;
  let checkedClipIds = new Set();
  let dialogMode = 'join';

  function currentOrigin() {
    return resolveReviewRoomOrigin(globalThis.location?.hostname, globalThis.location?.search) || origin;
  }

  function showError(message) {
    if (!errorBox) return;
    errorBox.textContent = message || '';
    errorBox.hidden = !message;
  }

  function buildBatchFor(saved, record, clips) {
    const outSettings = sourceExportSettings(getOutputSettings(), record.video);
    return {
      id: `room-batch-${Date.now()}`,
      sourceId: saved.id,
      source: saved.identity ? { ...saved.identity } : undefined,
      audio: { trackIndex: record.outputAudioTrackIndex, policy: 'source-primary' },
      output: { ...outSettings, model: record.model },
      clips: clips.map((c) => ({ id: c.id, start: c.start, end: c.end })),
    };
  }

  function getEligibleClips(saved) {
    if (!saved) return [];
    return (saved.clips || []).filter((c) => !c.provisional && !c.excluded && c.end > c.start);
  }

  function renderDialogClips() {
    if (!clipList) return;
    const saved = getSource();
    const record = saved ? getRecord(saved.id) : null;
    const eligible = getEligibleClips(saved);
    clipList.replaceChildren();
    for (const [idx, clip] of eligible.entries()) {
      const label = document.createElement('label');
      label.className = 'room-upload-clip-item';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.value = clip.id;
      cb.checked = checkedClipIds.has(clip.id);
      cb.onchange = () => {
        if (cb.checked) checkedClipIds.add(clip.id);
        else checkedClipIds.delete(clip.id);
        updateClipSummary();
      };
      const text = document.createElement('span');
      text.textContent = `#${idx + 1} · ${formatSec(clip.start)} – ${formatSec(clip.end)} (${formatSec(clip.end - clip.start)})`;
      if (clip.selected) {
        const tag = document.createElement('em');
        tag.className = 'room-upload-kept-tag';
        tag.textContent = t('room_upload_kept_tag');
        text.append(' ', tag);
      }
      label.append(cb, text);
      clipList.append(label);
    }
    updateClipSummary();
    if (syncSelectedBtn) {
      const keptCount = eligible.filter((c) => c.selected).length;
      syncSelectedBtn.disabled = keptCount === 0;
      syncSelectedBtn.textContent = t('room_upload_sync_kept', { count: keptCount });
    }
  }

  function updateClipSummary() {
    const saved = getSource();
    const record = saved ? getRecord(saved.id) : null;
    const chosen = getEligibleClips(saved).filter((c) => checkedClipIds.has(c.id));
    const totalSec = chosen.reduce((sum, c) => sum + (c.end - c.start), 0);
    const estBytes = estimateClipBytes(chosen, record?.video, getOutputSettings());
    if (clipSummary) {
      clipSummary.textContent = chosen.length
        ? t('room_upload_clip_summary', {
            count: chosen.length,
            duration: formatSec(totalSec),
            size: formatMB(estBytes),
          })
        : t('room_upload_clip_summary_empty');
    }
    if (submitBtn) submitBtn.disabled = chosen.length === 0;
  }

  function syncModeFields() {
    if (modeJoinRadio) {
      modeJoinRadio.checked = dialogMode === 'join';
      modeJoinRadio.closest?.('label')?.classList.toggle('is-active', dialogMode === 'join');
    }
    if (modeCreateRadio) {
      modeCreateRadio.checked = dialogMode === 'create';
      modeCreateRadio.closest?.('label')?.classList.toggle('is-active', dialogMode === 'create');
    }
    if (joinFields) joinFields.hidden = dialogMode !== 'join';
    if (createFields) createFields.hidden = dialogMode !== 'create';
    if (inviteInput) inviteInput.required = dialogMode === 'join';
    if (passInput) passInput.required = dialogMode === 'join';
    if (keyField) keyField.hidden = dialogMode !== 'create' || !keyRequired;
    if (keyInput) keyInput.required = dialogMode === 'create' && keyRequired;
  }

  async function ensureConfig() {
    if (configChecked) return;
    try {
      const cfg = await fetchRoomConfig(currentOrigin());
      keyRequired = Boolean(cfg?.keyRequired);
      configChecked = true;
      if (keyInput && keyRequired && !keyInput.value) {
        keyInput.value = queue.savedCreateKey || '';
      }
      syncModeFields();
    } catch {
      // Allow user to retry on submit if server isn't reachable yet.
    }
  }

  function openDialog({ defaultMode } = {}) {
    const saved = getSource();
    if (!saved || !dialog) return;
    const eligible = getEligibleClips(saved);
    const focused = getSelectedClip();
    checkedClipIds = new Set();
    if (focused && !focused.provisional && !focused.excluded && focused.end > focused.start) {
      checkedClipIds.add(focused.id);
    }
    const bound = queue.target;
    if (defaultMode) {
      dialogMode = defaultMode;
    } else if (bound) {
      dialogMode = 'join';
    }
    if (bound) {
      if (nickInput) nickInput.value = bound.nickname;
      if (inviteInput) inviteInput.value = bound.inviteUrl;
      if (passInput) passInput.value = bound.pass;
    }
    showError('');
    syncModeFields();
    renderDialogClips();
    if (!dialog.open) dialog.showModal();
    void ensureConfig();
  }

  function enqueueFocusedSilently() {
    const saved = getSource();
    const record = saved ? getRecord(saved.id) : null;
    const clip = getSelectedClip();
    if (!saved || !record?.file) return notify(t('room_upload_select_clip_first'), 'warn');
    if (!clip || clip.provisional || clip.excluded || !(clip.end > clip.start)) {
      openDialog();
      return;
    }
    const batch = buildBatchFor(saved, record, [clip]);
    queue.enqueue({ batch, clips: [clip], source: { file: record.file, origin: record.origin || 0, video: record.video } });
  }

  if (mainBtn) {
    mainBtn.onclick = () => {
      if (queue.target && !queue.target.expired) {
        enqueueFocusedSilently();
      } else {
        openDialog();
      }
    };
  }
  if (menuBtn) {
    menuBtn.onclick = () => openDialog();
  }
  if (closeBtn) closeBtn.onclick = () => dialog?.close();
  if (cancelDialogBtn) cancelDialogBtn.onclick = () => dialog?.close();
  if (modeJoinRadio) modeJoinRadio.onchange = () => { dialogMode = 'join'; syncModeFields(); };
  if (modeCreateRadio) modeCreateRadio.onchange = () => { dialogMode = 'create'; syncModeFields(); void ensureConfig(); };

  if (inviteInput) {
    inviteInput.onpaste = (event) => {
      const text = event.clipboardData?.getData('text') || '';
      const parsed = parseRoomInvitation(text, currentOrigin());
      if (!parsed) return;
      event.preventDefault();
      inviteInput.value = parsed.link;
      if (parsed.pass && passInput) passInput.value = parsed.pass;
      showError('');
    };
  }

  if (syncSelectedBtn) {
    syncSelectedBtn.onclick = () => {
      const saved = getSource();
      checkedClipIds = new Set(getEligibleClips(saved).filter((c) => c.selected).map((c) => c.id));
      renderDialogClips();
    };
  }

  if (form) {
    form.onsubmit = async (event) => {
      event.preventDefault();
      const saved = getSource();
      const record = saved ? getRecord(saved.id) : null;
      const chosen = getEligibleClips(saved).filter((c) => checkedClipIds.has(c.id));
      if (!saved || !record?.file || !chosen.length) {
        showError(t('room_upload_select_clip_first'));
        return;
      }
      const nickname = String(nickInput?.value || '').trim();
      if (!nickname) {
        showError(t('room_upload_err_nickname'));
        nickInput?.focus();
        return;
      }
      let targetOrigin = currentOrigin();
      let roomId = '';
      let pass = '';
      if (dialogMode === 'join') {
        const parsed = parseRoomInvitation(inviteInput?.value || '', targetOrigin);
        if (!parsed) {
          showError(t('room_upload_err_invite'));
          inviteInput?.focus();
          return;
        }
        targetOrigin = parsed.origin;
        roomId = parsed.room;
        pass = String(passInput?.value || parsed.pass || '').trim();
        if (!pass) {
          showError(t('room_upload_err_pass'));
          passInput?.focus();
          return;
        }
      }
      showError('');
      if (submitBtn) submitBtn.disabled = true;
      try {
        const existing = queue.target;
        const reuseSameJoin = dialogMode === 'join' && existing &&
          !existing.expired && existing.room === roomId && existing.pass === pass &&
          existing.nickname === nickname && existing.origin === targetOrigin;
        if (!reuseSameJoin) {
          await queue.bindRoom({
            mode: dialogMode,
            origin: targetOrigin,
            room: roomId,
            pass,
            nickname,
            key: dialogMode === 'create' ? String(keyInput?.value || '') : '',
          });
        }
        const batch = buildBatchFor(saved, record, chosen);
        queue.enqueue({
          batch,
          clips: chosen,
          source: { file: record.file, origin: record.origin || 0, video: record.video },
        });
        dialog?.close();
      } catch (error) {
        showError(error?.message || String(error));
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    };
  }

  if (trayCopyInvite) {
    trayCopyInvite.onclick = async () => {
      const target = queue.target;
      if (!target) return;
      const text = `${target.inviteUrl}\n房间口令：${target.pass}`;
      try {
        await navigator.clipboard.writeText(text);
        notify(t('room_upload_invite_copied'));
      } catch {
        notify(t('room_upload_invite_copy_fail'), 'warn');
      }
    };
  }

  if (trayOpenRoom) {
    trayOpenRoom.onclick = () => {
      const target = queue.target;
      if (!target) return;
      const url = target.openUrl || target.inviteUrl;
      window.open(url, '_blank', 'noopener,noreferrer');
    };
  }

  if (trayConfigRoom) {
    trayConfigRoom.onclick = () => openDialog();
  }

  let customRate = false;
  const RATE_PRESETS = new Set(['0', '2', '5', '10']);
  if (trayRateSelect) {
    trayRateSelect.onchange = () => {
      customRate = trayRateSelect.value === 'custom';
      if (customRate) {
        if (trayRateCustom) {
          trayRateCustom.hidden = false;
          const next = Number(trayRateCustom.value) > 0 ? Number(trayRateCustom.value) : 2;
          trayRateCustom.value = String(next);
          queue.setRateMBps(next);
          trayRateCustom.focus();
        }
      } else {
        if (trayRateCustom) trayRateCustom.hidden = true;
        queue.setRateMBps(Number(trayRateSelect.value));
      }
    };
  }
  if (trayRateCustom) {
    trayRateCustom.onchange = () => queue.setRateMBps(Number(trayRateCustom.value));
  }
  if (trayPauseBtn) {
    trayPauseBtn.onclick = () => queue.setPaused(!queue.snapshot().paused);
  }

  function statusText(task) {
    if (task.status === 'queued') return t('room_upload_status_queued');
    if (task.status === 'encoding') return t('room_upload_status_encoding', { pct: Math.round(task.encodeProgress * 100) });
    if (task.status === 'uploading') {
      const pct = Math.round(task.uploadProgress * 100);
      return task.reused
        ? t('room_upload_status_uploading_reused', { pct })
        : t('room_upload_status_uploading', { pct });
    }
    if (task.status === 'completed') return t('room_upload_status_completed');
    if (task.status === 'cancelled') return t('room_upload_status_cancelled');
    return task.error || t('room_upload_status_failed');
  }

  function renderTray(state) {
    if (!tray || !trayHeaderBtn) return;
    const hasContent = Boolean(state.target) || state.tasks.length > 0;
    trayHeaderBtn.hidden = !hasContent;
    if (!hasContent) {
      tray.hidePopover?.();
      return;
    }
    const activeCount = state.tasks.filter((item) => ['queued', 'encoding', 'uploading'].includes(item.status)).length;
    const failedCount = state.tasks.filter(item => item.status === 'failed').length;
    const count = failedCount || activeCount || state.tasks.length;
    const summary = t(failedCount ? 'room_upload_tray_failed' : activeCount ? 'room_upload_tray_active' : 'room_upload_tray_done', { count });
    trayHeaderBtn.setAttribute('aria-label', t('room_upload_tray_title') + ' · ' + summary);
    if (trayBadge) {
      if (trayBadge.textContent !== summary) trayBadge.textContent = summary;
      trayBadge.dataset.state = failedCount ? 'failed' : activeCount ? 'active' : 'idle';
    }
    if (trayRoomLabel) {
      trayRoomLabel.textContent = state.target
        ? `${state.target.nickname} · #${state.target.room.slice(0, 6)}`
        : '';
    }
    if (trayCopyInvite) trayCopyInvite.disabled = !state.target;
    if (trayOpenRoom) trayOpenRoom.disabled = !state.target;
    if (trayRateSelect) {
      const key = String(state.rateMBps || 0);
      trayRateSelect.value = !customRate && RATE_PRESETS.has(key) ? key : 'custom';
      if (trayRateCustom) {
        trayRateCustom.hidden = trayRateSelect.value !== 'custom';
        if (!trayRateCustom.hidden && document.activeElement !== trayRateCustom) trayRateCustom.value = String(state.rateMBps || 2);
      }
    }
    if (trayPauseBtn) {
      trayPauseBtn.textContent = state.paused ? t('room_upload_resume') : t('room_upload_pause');
      trayPauseBtn.setAttribute('aria-pressed', String(state.paused));
    }
    if (trayTasks) {
      const rows = new Map([...trayTasks.children].map(row => [row.dataset.taskId, row]));
      for (const task of [...state.tasks].reverse()) {
        const old = rows.get(task.id);
        const li = document.createElement('li');
        li.dataset.taskId = task.id;
        li.className = `room-upload-task is-${task.status}`;
        const head = document.createElement('div');
        head.className = 'room-upload-task-head';
        const title = document.createElement('span');
        title.className = 'room-upload-task-title';
        title.textContent = `#${task.room.slice(0,6)} · ${task.sourceName} · ${formatSec(task.start)}–${formatSec(task.end)}`;
        title.title = title.textContent;
        const status = document.createElement('span');
        status.className = 'room-upload-task-status';
        status.textContent = statusText(task);
        head.append(title, status);

        const bar = document.createElement('div');
        bar.className = 'room-upload-progress';
        const fill = document.createElement('div');
        fill.className = 'room-upload-progress-fill';
        const pct = task.status === 'completed' ? 100
          : task.status === 'uploading' ? 50 + Math.round(task.uploadProgress * 50)
          : task.status === 'encoding' ? Math.round(task.encodeProgress * 50)
          : 0;
        fill.style.width = `${pct}%`;
        bar.append(fill);

        const actions = document.createElement('div');
        actions.className = 'room-upload-task-actions';
        if (task.canCancel) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'quiet';
          btn.textContent = t('room_upload_cancel');
          btn.onclick = () => queue.cancel(task.id);
          actions.append(btn);
        }
        if (task.canRetry) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'quiet';
          btn.textContent = t('room_upload_retry');
          btn.onclick = () => queue.retry(task.id);
          actions.append(btn);
        }
        if (task.canReupload && state.target) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'quiet';
          btn.textContent = t('room_upload_reupload');
          btn.onclick = () => queue.reupload(task.id);
          actions.append(btn);
        }
        li.append(head, bar, actions);
        const oldButtons = old ? [...old.querySelectorAll('button')] : [];
        const newButtons = [...actions.children];
        const sameActions = oldButtons.length === newButtons.length &&
          oldButtons.every((button, i) => button.textContent === newButtons[i].textContent);
        if (old && old.className === li.className && sameActions) {
          old.querySelector('.room-upload-task-status').textContent = status.textContent;
          old.querySelector('.room-upload-progress-fill').style.width = fill.style.width;
        } else if (old) old.replaceWith(li);
        else trayTasks.insertBefore(li, trayTasks.children[state.tasks.length - 1 - state.tasks.indexOf(task)] || null);
      }
    }
  }

  function syncToolbarState({ hasFile, hasValidClip, hasAnyClip }) {
    if (mainBtn) {
      mainBtn.disabled = !hasFile || !hasAnyClip;
      mainBtn.title = t(hasValidClip ? 'upload_to_room_title' : 'upload_to_room_menu_title');
      const label = mainBtn.querySelector('.btn-label') || mainBtn;
      label.textContent = hasValidClip && queue.target && !queue.target.expired ? t('upload_to_room_quick') : t('upload_to_room');
    }
    if (menuBtn) {
      menuBtn.disabled = !hasFile || !hasAnyClip;
    }
  }

  syncModeFields();
  renderTray(queue.snapshot());
  return {
    renderTray,
    syncToolbarState,
    openDialog,
  };
}
