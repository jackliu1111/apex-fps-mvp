import { createLocalHelperClient } from './local-helper-client.mjs';

const ALLOWLIST_ORIGINS = new Set([
  'https://112.126.89.38',
  'https://www.fpslocalcut.top',
  'https://review.fpslocalcut.top',
  'https://www.fpslocalcut.top:8443',
]);

const bar = document.getElementById('landing-helper-bar');
if (bar) {
  const client = createLocalHelperClient();
  const label = document.getElementById('landing-helper-label');
  const connectBtn = document.getElementById('landing-helper-connect');
  const cacheBtn = document.getElementById('landing-helper-cache');
  const moreDetails = document.getElementById('landing-helper-more');
  const copyBtn = document.getElementById('landing-helper-copy');
  const switchLink = document.getElementById('landing-helper-switch');
  const quitBtn = document.getElementById('landing-helper-quit');
  const inviteForm = document.getElementById('landing-invite-form');
  const inviteInput = document.getElementById('landing-invite-input');
  const feedback = document.getElementById('landing-helper-feedback');

  function buildPairedUrl(targetUrl, state) {
    const parsed = new URL(targetUrl);
    if (state.token && state.addr) {
      const frag = new URLSearchParams(parsed.hash.replace(/^#/, ''));
      frag.set('helper_addr', state.addr);
      frag.set('helper_token', state.token);
      parsed.hash = frag.toString();
    }
    return parsed.href;
  }

  function setFeedback(text, tone = 'info') {
    if (!feedback) return;
    feedback.textContent = text;
    feedback.hidden = !text;
    feedback.dataset.tone = tone;
  }

  function render(state = client.getState()) {
    const visible = state.status !== 'disconnected' || Boolean(state.token);
    bar.hidden = !visible;
    if (!visible) return;

    bar.dataset.state = state.status;
    const connected = state.status === 'connected';
    if (label) {
      label.textContent = connected
        ? `本机磁盘助手 · 已启用`
        : state.status === 'connecting'
          ? '本机磁盘助手 · 连接中…'
          : state.status === 'paired_pending'
            ? '本机磁盘助手 · 点击连接'
            : '本机磁盘助手 · 未连上';
    }
    if (connectBtn) {
      connectBtn.hidden = connected;
      connectBtn.disabled = state.status === 'connecting';
      connectBtn.textContent = state.status === 'connecting' ? '连接中…' : '连接本机助手';
    }
    if (cacheBtn) {
      cacheBtn.hidden = !connected || !state.capabilities.includes('room-cache');
      const dirName = state.scopes?.roomCache?.configured ? state.scopes.roomCache.name : '';
      cacheBtn.textContent = dirName ? `缓存：${dirName}` : '选非 C 盘缓存';
    }
    if (switchLink) {
      const isPrimary = location.hostname === '112.126.89.38';
      const target = isPrimary
        ? 'https://www.fpslocalcut.top/landing.html'
        : 'https://112.126.89.38/landing.html';
      switchLink.textContent = isPrimary ? '切换到域名节点' : '切换到高速节点';
      switchLink.href = buildPairedUrl(target, state);
    }
    if (quitBtn) {
      quitBtn.hidden = !connected;
    }

    if (state.status === 'error' || state.status === 'auth_required') {
      const msg = state.errorCode === 'lna_blocked_or_not_running'
        ? '未连上本机助手：请确认右下角托盘有运行中的助手图标，并在浏览器左上角点一次「允许」本地访问。'
        : state.errorCode === 'invalid_token'
          ? '配对码已过期，请双击右下角托盘图标重新打开主页。'
          : state.errorDetail || '连接未成功，请重试。';
      setFeedback(msg, 'error');
    } else if (state.status === 'paired_pending' && state.fromFragment) {
      setFeedback('已从本机助手自动带入配对码，点右侧「连接本机助手」后全站通用。', 'info');
    } else if (connected) {
      setFeedback('', 'ok');
    }
  }

  connectBtn?.addEventListener('click', async () => {
    const next = await client.connect();
    if (next.status === 'connected') {
      setFeedback('已启用本机磁盘助手！现在点下方任意入口都会自动生效。', 'ok');
    }
  });

  cacheBtn?.addEventListener('click', async () => {
    cacheBtn.disabled = true;
    try {
      const picked = await client.pickDirectory('room-cache');
      setFeedback(`复盘缓存目录已设为：${picked.name}`, 'ok');
    } catch (err) {
      if (err?.name !== 'AbortError') {
        setFeedback(err?.message || '无法设置缓存目录', 'error');
      }
    } finally {
      cacheBtn.disabled = false;
    }
  });

  copyBtn?.addEventListener('click', async () => {
    const tok = client.getState().token;
    if (!tok) return;
    try {
      await navigator.clipboard.writeText(tok);
      setFeedback('已复制本机配对码。', 'ok');
    } catch {
      setFeedback('复制失败，请从托盘右键点击「复制本机配对码」。', 'error');
    }
    if (moreDetails) moreDetails.open = false;
  });

  quitBtn?.addEventListener('click', async () => {
    const state = client.getState();
    if (state.origin && state.token) {
      try {
        await fetch(`${state.origin}/local-api/shutdown`, {
          method: 'POST',
          mode: 'cors',
          headers: { 'X-Helper-Token': state.token },
        });
      } catch {}
    }
    client.disconnect();
    if (moreDetails) moreDetails.open = false;
  });

  inviteForm?.addEventListener('submit', (event) => {
    event.preventDefault();
    const raw = (inviteInput?.value || '').trim();
    if (!raw) {
      setFeedback('请先粘贴朋友发来的房间邀请链接或邀请文字。', 'error');
      return;
    }
    const match = raw.match(/https?:\/\/[^\s<>"]+/i);
    if (!match) {
      setFeedback('未找到有效的邀请链接。', 'error');
      return;
    }
    let parsed;
    try {
      parsed = new URL(match[0].replace(/[.,;!?，。；！？）)\]]+$/, ''));
    } catch {
      setFeedback('邀请链接格式无效。', 'error');
      return;
    }
    const allowed = ALLOWLIST_ORIGINS.has(parsed.origin)
      || parsed.hostname === '127.0.0.1'
      || parsed.hostname === 'localhost';
    if (!allowed) {
      setFeedback('该链接不属于受支持的复盘房地址。', 'error');
      return;
    }
    const state = client.getState();
    const dest = parsed.origin === location.origin ? parsed.href : buildPairedUrl(parsed.href, state);
    window.open(dest, '_blank', 'noopener,noreferrer');
    setFeedback('已打开好友房间，进房后本机助手会自动生效。', 'ok');
  });

  client.subscribe(render);
  render();
}
