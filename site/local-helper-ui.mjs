import { dismissOnBackdrop } from './ui-feedback.mjs';
import { createLocalHelperClient, hasLocalCutUpdate, helperDownload, HELPER_VERSION, usePreviewDownload } from './local-helper-client.mjs';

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
  if (!toggleBtn || !dialog) return { client, render: () => {} };

  const closeBtn = document.getElementById('local-helper-close');
  const form = document.getElementById('local-helper-form');
  const download = dialog.querySelector('.helper-download-link');
  const intro = dialog.querySelector('.helper-intro');
  const release = helperDownload();
  download.href = release.url;
  if (release.mac) {
    download.dataset.i18n = 'helper_download_mac';
    intro.dataset.i18n = 'helper_dialog_intro_mac';
  }
  const connectBtn = document.getElementById('local-helper-connect');
  const disconnectBtn = document.getElementById('local-helper-disconnect');
  const stateBadge = document.getElementById('local-helper-state-badge');
  const feedback = document.getElementById('local-helper-feedback');
  const lnaGuide = document.getElementById('local-helper-lna-guide');
  const capExport = document.getElementById('local-helper-cap-export');
  const capWatch = document.getElementById('local-helper-cap-watch');

  function setCap(el, text, active) {
    if (!el) return;
    el.textContent = text;
    const row = el.closest('.helper-cap-item');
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

  function render(state = client.getState()) {
    toggleBtn.dataset.helperState = state.status;
    if (toggleLabel) {
      toggleLabel.textContent = t(state.status === 'connected' ? 'helper_btn_connected' : 'helper_btn_connect');
    }

    const connected = state.status === 'connected';
    const update = hasLocalCutUpdate(state);
    const message = t(update ? 'helper_update_local_cuts' : intro.dataset.i18n);
    const label = t(download.dataset.i18n) + (update ? ` · v${HELPER_VERSION}` : '');
    if (intro.textContent !== message) intro.textContent = message;
    if (download.textContent !== label) download.textContent = label;
    download.hidden = connected && !update;
    intro.hidden = connected && !update;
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
      lnaGuide.open = state.errorCode === 'lna_blocked_or_not_running';
    }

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
    onStatusChange?.(state);
  }

  const pair = () => client.autoConnect(candidate && client.getState().status !== 'connecting'
    ? {candidates: [candidate]} : undefined);
  toggleBtn.addEventListener('click', () => {
    render();
    if (!dialog.open) dialog.showModal();
    if (!download.hidden) void usePreviewDownload(download);
    if (client.hasPreviousConnection() && !client.isConnected()) {
      void pair();
    }
  });

  if (closeBtn) {
    closeBtn.addEventListener('click', () => dialog.close());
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

  client.subscribe(render);
  onLanguageChange?.(() => render());
  render();

  return { client, render };
}
