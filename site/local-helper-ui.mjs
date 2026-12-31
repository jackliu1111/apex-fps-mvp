import { cacheCleanupMessage, dismissOnBackdrop } from './ui-feedback.mjs';
import { createLocalHelperClient, hasLocalCutUpdate, helperDownload, HELPER_VERSION, usePreviewDownload } from './local-helper-client.mjs';

function formatSize(bytes = 0) {
  const value = Number(bytes) || 0;
  if (value >= 1000 ** 3) return (value / 1000 ** 3).toFixed(2) + ' GB';
  if (value >= 1000 ** 2) return (value / 1000 ** 2).toFixed(1) + ' MB';
  if (value >= 1000) return (value / 1000).toFixed(0) + ' KB';
  return value + ' B';
}

export function mountLocalHelperUI({
  candidate,
  client = createLocalHelperClient(candidate ? {rememberedPairTimeoutMs: 15000} : undefined),
  t,
  onLanguageChange,
  onStatusChange,
} = {}) {
  const toggleBtn = document.getElementById('local-helper-toggle');
  const toggleLabel = document.getElementById('local-helper-toggle-label');
  const dialog = document.getElementById('local-helper-dialog');
  if (!toggleBtn || !dialog) return { client, render: () => {}, openDialog: () => {} };

  const closeBtn = document.getElementById('local-helper-close');
  const form = document.getElementById('local-helper-form');
  const download = dialog.querySelector?.('.helper-download-link');
  const intro = dialog.querySelector?.('.helper-intro');
  const capabilitiesList = dialog.querySelector?.('.helper-capabilities');
  const release = helperDownload();
  if (download) download.href = release.url;
  if (release.mac) {
    if (download?.dataset) download.dataset.i18n = 'helper_download_mac';
    if (intro?.dataset) intro.dataset.i18n = 'helper_dialog_intro_mac';
  }
  const connectBtn = document.getElementById('local-helper-connect');
  const disconnectBtn = document.getElementById('local-helper-disconnect');
  const stateBadge = document.getElementById('local-helper-state-badge');
  const feedback = document.getElementById('local-helper-feedback');
  const lnaGuide = document.getElementById('local-helper-lna-guide');
  const capExport = document.getElementById('local-helper-cap-export');
  const capWatch = document.getElementById('local-helper-cap-watch');
  const watchSection = document.getElementById('local-helper-watch-section');
  const watchDir = document.getElementById('local-helper-watch-dir');
  const pickWatchBtn = document.getElementById('local-helper-pick-watch');
  const cacheSection = document.getElementById('local-helper-cache-section');
  const cacheDir = document.getElementById('local-helper-cache-dir');
  const pickCacheBtn = document.getElementById('local-helper-pick-cache');
  const cacheStats = document.getElementById('local-helper-cache-stats');
  const clearCacheBtn = document.getElementById('local-helper-clear-cache');
  const cacheResult = document.getElementById('local-helper-cache-result');

  let watchFolderOverride = null;
  let lastScopeWatchName = '';
  let lastCacheStats = null;
  let cacheResultState = { key: '', text: '', error: false };
  let clearingCache = false;
  let prevConnectedKey = '';
  let prevErrorCode = '';
  let refreshGen = 0;

  function setCap(el, text, active) {
    if (!el) return;
    el.textContent = text;
    const row = el.closest?.('.helper-cap-item');
    if (row) row.dataset.active = active ? 'true' : 'false';
  }

  function formatError(state) {
    switch (state.errorCode) {
      case 'invalid_origin':
        return t('helper_err_invalid_addr');
      case 'token_required':
      case 'invalid_token':
      case 'upgrade_required':
        return t('helper_err_invalid_token');
      case 'lna_blocked_or_not_running':
        return t('helper_err_lna_or_not_running');
      case 'timeout':
        return t('helper_err_timeout');
      case 'origin_rejected':
        return t('helper_err_origin_rejected');
      case 'unreachable':
        return t('helper_err_unreachable');
      default:
        return state.status === 'error' ? t('helper_err_generic') : '';
    }
  }

  function renderCacheResult() {
    if (!cacheResult) return;
    const message = cacheResultState.key ? t(cacheResultState.key) : cacheResultState.text;
    cacheResult.textContent = message;
    cacheResult.hidden = !message;
    if (cacheResult.dataset) {
      cacheResult.dataset.tone = cacheResultState.error ? 'error' : 'info';
    }
  }

  function setCacheResult({ key = '', text = '', error = false } = {}) {
    cacheResultState = { key, text, error };
    renderCacheResult();
  }

  function clearCacheResult() {
    setCacheResult({ key: '', text: '', error: false });
  }

  function getHelperFlags(state) {
    const connected = state.status === 'connected';
    const capabilities = connected && Array.isArray(state.capabilities) ? state.capabilities : [];
    const isV07 = connected && capabilities.includes('recording-watch');
    const canCache = isV07 && capabilities.includes('room-cache');
    const canClearCache = canCache && capabilities.includes('room-cache-lifetime');
    return { connected, capabilities, isV07, canCache, canClearCache };
  }

  function isCacheConfigured(state) {
    if (typeof lastCacheStats?.configured === 'boolean') return lastCacheStats.configured;
    return Boolean(state.scopes?.roomCache?.configured);
  }

  function renderWatchSection(state = client.getState()) {
    const { isV07 } = getHelperFlags(state);
    if (watchSection) watchSection.hidden = !isV07;
    if (!isV07) return;
    const scopeWatchName = state.scopes?.watch?.name || '';
    const watchName = watchFolderOverride !== null ? watchFolderOverride : scopeWatchName;
    if (watchDir) {
      watchDir.textContent = watchName || t('helper_watch_unset');
    }
    if (pickWatchBtn) {
      pickWatchBtn.textContent = watchName ? t('helper_change_watch') : t('helper_pick_watch');
    }
  }

  function renderCacheSection(state = client.getState()) {
    const { canCache, canClearCache } = getHelperFlags(state);
    if (cacheSection) cacheSection.hidden = !canCache;
    if (!canCache) return;
    const configured = isCacheConfigured(state);
    const dirName = configured ? (state.scopes?.roomCache?.name || lastCacheStats?.dirName || '') : '';
    if (cacheDir) {
      cacheDir.textContent = configured
        ? `${dirName || t('helper_cache_default_disk')} / ApexRoomCache`
        : t('helper_cache_unset');
    }
    if (pickCacheBtn) {
      pickCacheBtn.textContent = configured ? t('helper_change_cache') : t('helper_pick_cache');
    }
    if (cacheStats) {
      if (!configured) {
        cacheStats.textContent = t('helper_cache_unset_hint');
      } else if (lastCacheStats) {
        const size = formatSize(lastCacheStats.usedBytes);
        cacheStats.textContent = lastCacheStats.activeClips
          ? t('helper_cache_used_active', { size, active: lastCacheStats.activeClips })
          : t('helper_cache_used', { size });
      } else {
        cacheStats.textContent = '';
      }
    }
    if (clearCacheBtn) {
      clearCacheBtn.hidden = !canClearCache;
      clearCacheBtn.disabled = !configured || clearingCache;
      clearCacheBtn.textContent = clearingCache ? t('helper_clearing_cache') : t('helper_clear_cache');
    }
    renderCacheResult();
  }

  async function refreshWatch(gen = refreshGen) {
    const state = client.getState();
    const { isV07 } = getHelperFlags(state);
    if (!isV07 || typeof client.recordings?.list !== 'function') return;
    try {
      const snapshot = await client.recordings.list();
      if (gen !== refreshGen || !client.isConnected()) return;
      if (typeof snapshot?.folder === 'string') {
        watchFolderOverride = snapshot.folder;
        renderWatchSection(client.getState());
      }
    } catch {}
  }

  async function refreshCache(gen = refreshGen) {
    const state = client.getState();
    const { canCache } = getHelperFlags(state);
    if (!canCache || typeof client.getRoomCacheStats !== 'function') return;
    try {
      const stats = await client.getRoomCacheStats();
      if (gen !== refreshGen || !client.isConnected()) return;
      lastCacheStats = stats;
      renderCacheSection(client.getState());
    } catch {
      if (gen !== refreshGen || !client.isConnected()) return;
      setCacheResult({ key: 'helper_cache_err_read', error: true });
    }
  }

  async function refreshManageSections() {
    const state = client.getState();
    const { isV07, canCache } = getHelperFlags(state);
    if (!isV07) return;
    const gen = ++refreshGen;
    const tasks = [];
    if (watchSection || watchDir || pickWatchBtn) tasks.push(refreshWatch(gen));
    if (canCache && (cacheSection || cacheStats || cacheDir)) tasks.push(refreshCache(gen));
    if (tasks.length) await Promise.allSettled(tasks);
  }

  function render(state = client.getState()) {
    toggleBtn.dataset.helperState = state.status;
    if (toggleLabel) {
      toggleLabel.textContent = t(state.status === 'connected' ? 'helper_btn_connected' : 'helper_btn_connect');
    }

    const { connected, isV07 } = getHelperFlags(state);
    const connKey = connected ? `${state.origin}|${state.token}` : '';
    const connectionChanged = connKey !== prevConnectedKey;
    if (connectionChanged) {
      prevConnectedKey = connKey;
      refreshGen++;
      if (!connected) {
        watchFolderOverride = null;
        lastScopeWatchName = '';
        lastCacheStats = null;
        clearingCache = false;
        clearCacheResult();
      }
    }

    const scopeWatchName = state.scopes?.watch?.name || '';
    if (scopeWatchName !== lastScopeWatchName) {
      lastScopeWatchName = scopeWatchName;
      watchFolderOverride = null;
    }

    const update = hasLocalCutUpdate(state);
    if (intro) {
      const message = t(update ? 'helper_update_local_cuts' : intro.dataset.i18n);
      if (intro.textContent !== message) intro.textContent = message;
      intro.hidden = connected && !update;
    }
    if (download) {
      const label = t(download.dataset.i18n) + (update ? ` · v${HELPER_VERSION}` : '');
      if (download.textContent !== label) download.textContent = label;
      download.hidden = connected && !update;
    }

    if (capabilitiesList) {
      capabilitiesList.hidden = isV07;
    }
    const exportScope = state.scopes?.export;
    const watchScope = state.scopes?.watch;
    setCap(
      capExport,
      connected
        ? (exportScope?.configured ? t('helper_cap_active_dir', { name: exportScope.name }) : t('helper_cap_active'))
        : t('helper_cap_browser'),
      connected,
    );
    setCap(
      capWatch,
      connected
        ? (watchScope?.configured ? t('helper_cap_active_dir', { name: watchScope.name }) : t('helper_cap_ready'))
        : t('helper_cap_foreground'),
      connected,
    );

    renderWatchSection(state);
    renderCacheSection(state);

    if (stateBadge) {
      stateBadge.dataset.state = state.status;
      if (state.status === 'connected') {
        stateBadge.textContent = t('helper_status_connected', {
          version: state.version || '0.2',
          platform: state.platform || 'local',
        });
      } else if (state.status === 'connecting') {
        stateBadge.textContent = t('helper_status_connecting');
      } else if (state.status === 'paired_pending') {
        stateBadge.textContent = state.fromFragment
          ? t('helper_status_paired_pending')
          : t('helper_status_remembered');
      } else if (state.status === 'auth_required') {
        stateBadge.textContent = t('helper_status_auth_required');
      } else if (state.status === 'error') {
        stateBadge.textContent = t('helper_status_error');
      } else {
        stateBadge.textContent = t('helper_status_disconnected');
      }
    }

    if (feedback) {
      const msg = state.status === 'paired_pending'
        ? (state.fromFragment ? t('helper_paired_pending_note') : t('helper_remembered_note'))
        : formatError(state);
      feedback.textContent = msg;
      feedback.hidden = !msg;
      feedback.dataset.tone = state.status === 'connected'
        ? 'ok'
        : (state.status === 'error' || state.status === 'auth_required')
          ? 'error'
          : 'info';
    }

    if (lnaGuide) {
      lnaGuide.hidden = connected;
      if (connected) {
        lnaGuide.open = false;
      } else if (state.errorCode === 'lna_blocked_or_not_running') {
        lnaGuide.open = true;
      } else if (lnaGuide.open === undefined || prevErrorCode === 'lna_blocked_or_not_running') {
        lnaGuide.open = false;
      }
    }
    prevErrorCode = state.errorCode || '';

    if (connectBtn) {
      connectBtn.disabled = state.status === 'connecting';
      connectBtn.hidden = connected;
      connectBtn.textContent = state.status === 'error' || state.status === 'auth_required'
        ? t('helper_action_reconnect')
        : state.status === 'connecting'
          ? t('helper_status_connecting')
          : t('helper_action_connect');
    }
    if (disconnectBtn) {
      disconnectBtn.hidden = !connected;
    }

    if (connectionChanged && isV07) {
      void refreshManageSections();
    }
    onStatusChange?.(state);
  }

  const pair = () => client.autoConnect(candidate && client.getState().status !== 'connecting'
    ? {candidates: [candidate]} : undefined);

  function openDialog({ openLnaGuide = false } = {}) {
    clearCacheResult();
    render();
    if (!dialog.open) dialog.showModal?.();
    if (lnaGuide && !client.isConnected()) {
      if (openLnaGuide) {
        lnaGuide.hidden = false;
        lnaGuide.open = true;
      } else if (client.getState().errorCode !== 'lna_blocked_or_not_running') {
        lnaGuide.open = false;
      }
    }
    if (download && !download.hidden) void usePreviewDownload(download);
    if (client.isConnected()) {
      void refreshManageSections();
    }
  }

  toggleBtn.addEventListener('click', () => {
    openDialog();
    if (client.hasPreviousConnection() && !client.isConnected()) {
      void pair();
    }
  });

  if (closeBtn) {
    closeBtn.addEventListener('click', () => dialog.close?.());
  }

  dismissOnBackdrop(dialog);

  if (form) {
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (client.isConnected() || client.getState().status === 'connecting') return;
      await pair();
    });
  }

  if (disconnectBtn) {
    disconnectBtn.addEventListener('click', () => {
      client.disconnect();
    });
  }

  if (pickWatchBtn) {
    pickWatchBtn.addEventListener('click', async () => {
      if (pickWatchBtn.disabled) return;
      pickWatchBtn.disabled = true;
      try {
        const picked = await client.pickDirectory('watch');
        if (picked?.name) {
          watchFolderOverride = picked.name;
          renderWatchSection(client.getState());
        }
        await refreshWatch();
      } catch (error) {
        if (error?.name !== 'AbortError' && feedback) {
          feedback.textContent = error?.message || t('helper_err_generic');
          feedback.hidden = false;
          if (feedback.dataset) feedback.dataset.tone = 'error';
        }
      } finally {
        pickWatchBtn.disabled = false;
      }
    });
  }

  if (pickCacheBtn) {
    pickCacheBtn.addEventListener('click', async () => {
      if (pickCacheBtn.disabled) return;
      pickCacheBtn.disabled = true;
      clearCacheResult();
      try {
        await client.pickDirectory('room-cache');
        lastCacheStats = null;
        await refreshCache();
      } catch (error) {
        if (error?.name !== 'AbortError') {
          setCacheResult({ text: error?.message || '', key: error?.message ? '' : 'helper_cache_err_read', error: true });
        }
      } finally {
        pickCacheBtn.disabled = false;
      }
    });
  }

  if (clearCacheBtn) {
    clearCacheBtn.addEventListener('click', async () => {
      const state = client.getState();
      if (!isCacheConfigured(state) || clearingCache) return;
      clearingCache = true;
      renderCacheSection(state);
      setCacheResult({ key: 'helper_clearing_cache', error: false });
      try {
        const stats = await client.clearIdleCache();
        setCacheResult({ text: cacheCleanupMessage(stats), error: Boolean(stats?.cleanupFailed) });
        await refreshCache();
      } catch {
        setCacheResult({ key: 'helper_cache_err_clear', error: true });
      } finally {
        clearingCache = false;
        renderCacheSection(client.getState());
      }
    });
  }

  client.subscribe(render);
  onLanguageChange?.(() => render());
  render();

  return { client, render, openDialog };
}

export function mountHelperStartupBanner({
  client,
  origin = null,
  t,
  onLanguageChange,
  onHelp,
} = {}) {
  const banner = document.getElementById('helper-startup-banner');
  const bannerText = document.getElementById('helper-startup-banner-text');
  const retryBtn = document.getElementById('helper-startup-retry');
  const helpBtn = document.getElementById('helper-startup-help');
  const dismissBtn = document.getElementById('helper-startup-dismiss');
  if (!banner) return { show: () => {}, hide: () => {} };

  let visible = false;

  function renderText() {
    if (bannerText) bannerText.textContent = t('helper_startup_failed');
    if (retryBtn) retryBtn.textContent = t('helper_startup_retry');
    if (helpBtn) helpBtn.textContent = t('helper_startup_help');
  }

  function hide() {
    visible = false;
    banner.hidden = true;
  }

  function show() {
    if (client?.getState?.().status === 'connected') {
      hide();
      return;
    }
    visible = true;
    renderText();
    banner.hidden = false;
    if (retryBtn) retryBtn.disabled = client?.getState?.().status === 'connecting';
  }

  if (retryBtn) {
    retryBtn.addEventListener('click', async () => {
      if (retryBtn.disabled || !client?.autoConnect) return;
      retryBtn.disabled = true;
      try {
        await client.autoConnect(origin ? { candidates: [origin] } : undefined);
      } finally {
        retryBtn.disabled = client.getState?.().status === 'connecting';
      }
    });
  }

  if (helpBtn) {
    helpBtn.addEventListener('click', () => {
      if (onHelp) {
        onHelp();
        return;
      }
      const dialog = document.getElementById('local-helper-dialog');
      const lnaGuide = document.getElementById('local-helper-lna-guide');
      if (dialog && !dialog.open) dialog.showModal?.();
      if (lnaGuide) {
        lnaGuide.hidden = false;
        lnaGuide.open = true;
      }
    });
  }

  if (dismissBtn) {
    dismissBtn.addEventListener('click', hide);
  }

  client?.subscribe?.((state) => {
    if (state.status === 'connected') {
      hide();
    } else if (retryBtn) {
      retryBtn.disabled = state.status === 'connecting';
    }
  });

  onLanguageChange?.(() => {
    if (visible) renderText();
  });

  return { show, hide };
}
