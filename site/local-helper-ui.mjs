import { createLocalHelperClient } from './local-helper-client.mjs';

export function mountLocalHelperUI({
  client = createLocalHelperClient(),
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
  const addrInput = document.getElementById('local-helper-addr');
  const tokenInput = document.getElementById('local-helper-token');
  const connectBtn = document.getElementById('local-helper-connect');
  const disconnectBtn = document.getElementById('local-helper-disconnect');
  const stateBadge = document.getElementById('local-helper-state-badge');
  const feedback = document.getElementById('local-helper-feedback');
  const lnaGuide = document.getElementById('local-helper-lna-guide');

  function formatError(state) {
    switch (state.errorCode) {
      case 'invalid_origin':
        return t('helper_err_invalid_addr');
      case 'token_required':
        return t('helper_err_token_required');
      case 'invalid_token':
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
        return state.errorDetail ? t('helper_err_generic', { detail: state.errorDetail }) : '';
    }
  }

  function render(state = client.getState()) {
    toggleBtn.dataset.helperState = state.status;
    if (toggleLabel) {
      toggleLabel.textContent = state.status === 'connected'
        ? t('helper_btn_connected')
        : state.status === 'paired_pending'
          ? t('helper_btn_paired_pending')
          : t('helper_btn_connect');
    }

    if (addrInput && document.activeElement !== addrInput) {
      addrInput.value = state.addr || '127.0.0.1:18794';
    }
    if (tokenInput && document.activeElement !== tokenInput) {
      tokenInput.value = state.token || '';
    }

    if (stateBadge) {
      stateBadge.dataset.state = state.status;
      if (state.status === 'connected') {
        stateBadge.textContent = t('helper_status_connected', {
          version: state.version || '0.1',
          platform: state.platform || 'local',
        });
      } else if (state.status === 'connecting') {
        stateBadge.textContent = t('helper_status_connecting');
      } else if (state.status === 'paired_pending') {
        stateBadge.textContent = t('helper_status_paired_pending');
      } else if (state.status === 'auth_required') {
        stateBadge.textContent = t('helper_status_auth_required');
      } else if (state.status === 'error') {
        stateBadge.textContent = t('helper_status_error');
      } else {
        stateBadge.textContent = t('helper_status_disconnected');
      }
    }

    if (feedback) {
      const msg = state.status === 'connected'
        ? t('helper_connected_note')
        : state.status === 'paired_pending'
          ? t('helper_paired_pending_note')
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
      connectBtn.textContent = state.status === 'connected'
        ? t('helper_action_reconnect')
        : state.status === 'connecting'
          ? t('helper_status_connecting')
          : t('helper_action_connect');
    }
    if (disconnectBtn) {
      disconnectBtn.hidden = state.status !== 'connected' && !state.token;
    }
    onStatusChange?.(state);
  }

  toggleBtn.addEventListener('click', () => {
    render();
    if (!dialog.open) dialog.showModal();
  });

  if (closeBtn) {
    closeBtn.addEventListener('click', () => dialog.close());
  }

  dialog.addEventListener('click', (event) => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right ||
        event.clientY < rect.top || event.clientY > rect.bottom) {
      dialog.close();
    }
  });

  if (form) {
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      await client.connect({
        addr: addrInput?.value,
        token: tokenInput?.value,
      });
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
