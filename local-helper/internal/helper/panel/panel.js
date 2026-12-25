(() => {
  const STORAGE_TOKEN_KEY = 'apex-helper-panel.token.v1';

  const byId = (id) => document.getElementById(id);
  const statusPill = byId('statusPill');
  const statusText = byId('statusText');
  const lockedCard = byId('lockedCard');
  const unlockForm = byId('unlockForm');
  const unlockInput = byId('unlockInput');
  const unlockError = byId('unlockError');
  const panelBody = byId('panelBody');
  const primaryRoomLink = byId('primaryRoomLink');
  const primaryWorkspaceLink = byId('primaryWorkspaceLink');
  const domainRoomLink = byId('domainRoomLink');
  const domainWorkspaceLink = byId('domainWorkspaceLink');
  const inviteInput = byId('inviteInput');
  const invitePassHint = byId('invitePassHint');
  const openInviteBtn = byId('openInviteBtn');
  const inviteFeedback = byId('inviteFeedback');
  const tokenCode = byId('tokenCode');
  const copyTokenBtn = byId('copyTokenBtn');
  const cacheStatsText = byId('cacheStatsText');
  const scopeFeedback = byId('scopeFeedback');
  const shutdownBtn = byId('shutdownBtn');

  let activeToken = '';
  let panelData = null;

  function consumeHashToken() {
    const raw = (location.hash || '').replace(/^#/, '');
    if (!raw) return '';
    const params = new URLSearchParams(raw);
    const tok = (params.get('token') || '').trim();
    if (tok) {
      try { sessionStorage.setItem(STORAGE_TOKEN_KEY, tok); } catch {}
      try { history.replaceState(null, '', '/panel'); } catch {}
    }
    return tok;
  }

  function loadInitialToken() {
    const fromHash = consumeHashToken();
    if (fromHash) return fromHash;
    try { return (sessionStorage.getItem(STORAGE_TOKEN_KEY) || '').trim(); } catch { return ''; }
  }

  function formatSize(bytes) {
    const n = Number(bytes) || 0;
    if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
    if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
    if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`;
    return `${n} B`;
  }

  async function apiFetch(path, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (activeToken) headers['X-Helper-Token'] = activeToken;
    const res = await fetch(path, { ...options, headers, cache: 'no-store' });
    let body = null;
    try { body = await res.json(); } catch {}
    return { ok: res.ok, status: res.status, body };
  }

  function showLocked(message = '') {
    statusPill.dataset.state = 'locked';
    statusText.textContent = '待解锁';
    lockedCard.hidden = false;
    panelBody.hidden = true;
    if (message) {
      unlockError.textContent = message;
      unlockError.hidden = false;
    } else {
      unlockError.hidden = true;
    }
  }

  function renderNodes() {
    if (!panelData || !Array.isArray(panelData.nodes)) return;
    const primary = panelData.nodes.find((n) => n.id === 'primary') || panelData.nodes[0];
    const domain = panelData.nodes.find((n) => n.id === 'domain') || panelData.nodes[1];
    if (primary) {
      primaryRoomLink.href = primary.roomUrl;
      primaryWorkspaceLink.href = primary.workspaceUrl;
    }
    if (domain) {
      domainRoomLink.href = domain.roomUrl;
      domainWorkspaceLink.href = domain.workspaceUrl;
    }
  }

  function renderScopes() {
    if (!panelData) return;
    const scopes = panelData.scopes || {};
    const fmt = (s, unset) => (s && s.configured ? `已配置：${s.name}` : unset);
    byId('scopeRoomCache').textContent = fmt(scopes.roomCache, '未配置（当前使用浏览器 C 盘）');
    byId('scopeRoomAutoCut').textContent = fmt(scopes.roomAutoCut, '未配置');
    byId('scopeExport').textContent = fmt(scopes.export, '未配置');
    byId('scopeWatch').textContent = fmt(scopes.watch, '未配置');

    const stats = panelData.cacheStats;
    if (stats && stats.configured) {
      cacheStatsText.textContent = `复盘缓存已用 ${formatSize(stats.usedBytes)} / ${formatSize(stats.maxBytes)} · ${stats.clipCount} 段`;
    } else {
      cacheStatsText.textContent = '';
    }
  }

  async function refreshPanel() {
    if (!activeToken) {
      showLocked();
      return;
    }
    const { ok, status, body } = await apiFetch('/local-api/panel/info');
    if (status === 401) {
      try { sessionStorage.removeItem(STORAGE_TOKEN_KEY); } catch {}
      activeToken = '';
      showLocked('本机配对码已过期或不匹配，请重新从托盘图标打开控制面板，或粘贴最新配对码。');
      return;
    }
    if (!ok || !body?.ok) {
      showLocked(body?.error || '无法读取本机助手状态，请刷新重试。');
      return;
    }
    panelData = body;
    statusPill.dataset.state = 'running';
    statusText.textContent = `运行中 · v${body.version} (${body.platform})`;
    lockedCard.hidden = true;
    panelBody.hidden = false;
    tokenCode.textContent = activeToken;
    renderNodes();
    renderScopes();
  }

  unlockForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const candidate = unlockInput.value.trim();
    if (!candidate) return;
    activeToken = candidate;
    try { sessionStorage.setItem(STORAGE_TOKEN_KEY, candidate); } catch {}
    await refreshPanel();
  });

  copyTokenBtn.addEventListener('click', async () => {
    if (!activeToken) return;
    try {
      await navigator.clipboard.writeText(activeToken);
      copyTokenBtn.textContent = '已复制 ✓';
      setTimeout(() => { copyTokenBtn.textContent = '一键复制配对码'; }, 1600);
    } catch {
      const range = document.createRange();
      range.selectNodeContents(tokenCode);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      copyTokenBtn.textContent = '已全选，请按 Ctrl+C';
      setTimeout(() => { copyTokenBtn.textContent = '一键复制配对码'; }, 2200);
    }
  });

  openInviteBtn.addEventListener('click', async () => {
    const text = inviteInput.value.trim();
    inviteFeedback.hidden = true;
    invitePassHint.textContent = '';
    if (!text) {
      inviteFeedback.dataset.tone = 'error';
      inviteFeedback.textContent = '请先粘贴朋友发来的房间邀请链接或邀请文字。';
      inviteFeedback.hidden = false;
      return;
    }
    openInviteBtn.disabled = true;
    try {
      const { ok, body } = await apiFetch('/local-api/panel/build-invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      if (!ok || !body?.ok || !body.url) {
        inviteFeedback.dataset.tone = 'error';
        inviteFeedback.textContent = body?.error || '未识别到受支持的复盘房邀请链接，请确认链接完整。';
        inviteFeedback.hidden = false;
        return;
      }
      window.open(body.url, '_blank', 'noopener,noreferrer');
      if (body.pass) {
        invitePassHint.textContent = `已识别房间口令：${body.pass}`;
        invitePassHint.hidden = false;
      } else {
        invitePassHint.hidden = true;
      }
      inviteFeedback.dataset.tone = 'ok';
      inviteFeedback.textContent = '已带本机配对码打开房间链接。进房后点右上角「本机助手 → 连接本机助手」即可生效。';
      inviteFeedback.hidden = false;
    } finally {
      openInviteBtn.disabled = false;
    }
  });

  for (const btn of document.querySelectorAll('[data-pick]')) {
    btn.addEventListener('click', async () => {
      const scope = btn.dataset.pick;
      btn.disabled = true;
      scopeFeedback.hidden = true;
      try {
        const { ok, body } = await apiFetch('/local-api/pick-dir', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ scope }),
        });
        if (!ok) {
          scopeFeedback.dataset.tone = 'error';
          scopeFeedback.textContent = body?.error || '选择目录失败，请重试。';
          scopeFeedback.hidden = false;
          return;
        }
        if (body?.cancelled) return;
        scopeFeedback.dataset.tone = 'ok';
        scopeFeedback.textContent = `已更新目录：${body.name}`;
        scopeFeedback.hidden = false;
        await refreshPanel();
      } finally {
        btn.disabled = false;
      }
    });
  }

  shutdownBtn.addEventListener('click', async () => {
    shutdownBtn.disabled = true;
    const { ok } = await apiFetch('/local-api/shutdown', { method: 'POST' });
    if (ok) {
      statusPill.dataset.state = 'stopped';
      statusText.textContent = '已退出';
      panelBody.hidden = true;
      lockedCard.hidden = false;
      lockedCard.innerHTML = '<h2>本机磁盘助手已安全退出</h2><p class="muted">现在可以关闭此页面。下次需要时双击助手程序即可重新启动。</p>';
    } else {
      shutdownBtn.disabled = false;
    }
  });

  activeToken = loadInitialToken();
  void refreshPanel();
})();
