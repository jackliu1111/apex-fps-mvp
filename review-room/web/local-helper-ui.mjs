import {createLocalHelperClient} from "/cut/local-helper-client.mjs";

const byId = id => document.getElementById(id);

export function mountRoomLocalHelperUI({client = createLocalHelperClient(), onNotice} = {}) {
  const toggleBtn = byId("localHelperToggle");
  const toggleText = byId("localHelperToggleText");
  const dialog = byId("localHelperDialog");
  if (!toggleBtn || !dialog) return {client, render: () => {}};

  const form = byId("localHelperForm");
  const addrInput = byId("localHelperAddr");
  const tokenInput = byId("localHelperToken");
  const connectBtn = byId("localHelperConnect");
  const disconnectBtn = byId("localHelperDisconnect");
  const badge = byId("localHelperBadge");
  const feedback = byId("localHelperFeedback");
  const lnaGuide = byId("localHelperLnaGuide");
  const cacheSection = byId("localHelperCacheSection");
  const cacheDirText = byId("localHelperCacheDir");
  const pickCacheBtn = byId("localHelperPickCache");
  const cacheLimitSelect = byId("localHelperCacheLimit");
  const cacheStatsText = byId("localHelperCacheStats");
  let lastStats = null;

  function formatSize(bytes) {
    const n = Number(bytes) || 0;
    if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
    if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
    if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`;
    return `${n} B`;
  }

  async function refreshCacheStats() {
    if (!client.isConnected() || !client.getState().capabilities.includes("room-cache")) {
      lastStats = null;
      return;
    }
    try {
      lastStats = await client.getRoomCacheStats();
      renderCache(client.getState());
    } catch {
      // Ignore transient errors while dialog is closed.
    }
  }

  function renderCache(state) {
    if (!cacheSection) return;
    const supported = state.status === "connected" && state.capabilities.includes("room-cache");
    cacheSection.hidden = !supported;
    if (!supported) return;
    const scope = state.scopes?.roomCache;
    if (cacheDirText) {
      cacheDirText.textContent = scope?.configured
        ? `当前缓存目录：${scope.name}（已启用本地磁盘缓存）`
        : "未配置（当前使用浏览器 OPFS）";
    }
    if (pickCacheBtn) {
      pickCacheBtn.textContent = scope?.configured ? "更换缓存目录" : "选择缓存目录";
    }
    if (cacheLimitSelect && lastStats?.maxBytes) {
      const valueStr = String(lastStats.maxBytes);
      if ([...cacheLimitSelect.options].some(opt => opt.value === valueStr)) {
        cacheLimitSelect.value = valueStr;
      }
    }
    if (cacheStatsText) {
      if (lastStats?.configured) {
        const pending = lastStats.pendingDeletes > 0 ? ` · 待回收 ${lastStats.pendingDeletes}` : "";
        cacheStatsText.textContent = `已用 ${formatSize(lastStats.usedBytes)} / ${formatSize(lastStats.maxBytes)} · ${lastStats.clipCount} 段${pending}`;
      } else {
        cacheStatsText.textContent = "";
      }
    }
  }

  function errorMessage(state) {
    switch (state.errorCode) {
      case "invalid_origin":
        return "仅允许连接本机地址（127.0.0.1:<端口> 或 localhost:<端口>）。";
      case "token_required":
        return "已检测到本地伴生助手，请输入会话口令（Token），或直接点击助手打印的配对链接。";
      case "invalid_token":
        return "会话口令不匹配，请核对助手终端中的最新 Token 后重试。";
      case "lna_blocked_or_not_running":
        return "连接未成功：可能是本地伴生助手尚未启动，或浏览器拦截了「本地网络访问（LNA）」权限。请按下方步骤放行后重试；不连接助手也可正常使用纯浏览器模式。";
      case "timeout":
        return "连接本地伴生助手超时，请确认助手程序正在运行。";
      case "origin_rejected":
        return "本地伴生助手拒绝了当前页面来源。";
      case "unreachable":
        return "无法连接到该本机地址，请确认本地伴生助手已启动且端口一致。";
      default:
        return state.errorDetail || "";
    }
  }

  function render(state = client.getState()) {
    toggleBtn.dataset.helperState = state.status;
    if (toggleText) {
      toggleText.textContent = state.status === "connected"
        ? "本地助手 · 已连"
        : state.status === "paired_pending"
          ? "本地助手 · 待连接"
          : "本地助手";
    }
    if (addrInput && document.activeElement !== addrInput) {
      addrInput.value = state.addr || "127.0.0.1:18794";
    }
    if (tokenInput && document.activeElement !== tokenInput) {
      tokenInput.value = state.token || "";
    }
    if (badge) {
      badge.dataset.state = state.status;
      badge.textContent = state.status === "connected"
        ? `已连接 · v${state.version || "0.1"} (${state.platform || "local"})`
        : state.status === "connecting"
          ? "正在连接…"
          : state.status === "paired_pending"
            ? "已载入配对凭证 · 点击连接"
            : state.status === "auth_required"
              ? "需要会话口令"
              : state.status === "error"
                ? "连接未就绪"
                : "未连接（纯浏览器模式）";
    }
    if (feedback) {
      const text = state.status === "connected"
        ? "已与本机伴生助手配对成功。后续目录监听、防锁导出与本地缓存将通过此连接提供增强能力。"
        : state.status === "paired_pending"
          ? "已从启动链接读取本机配对信息并清除地址栏凭证。请点击下方「连接本地助手」完成浏览器一次性授权。"
          : errorMessage(state);
      feedback.textContent = text;
      feedback.hidden = !text;
      feedback.dataset.tone = state.status === "connected"
        ? "ok"
        : (state.status === "error" || state.status === "auth_required")
          ? "error"
          : "info";
    }
    if (lnaGuide) {
      lnaGuide.open = state.errorCode === "lna_blocked_or_not_running";
    }
    if (connectBtn) {
      connectBtn.disabled = state.status === "connecting";
      connectBtn.textContent = state.status === "connected"
        ? "重新校验连接"
        : state.status === "connecting"
          ? "连接中…"
          : "连接本地助手";
    }
    if (disconnectBtn) {
      disconnectBtn.hidden = state.status !== "connected" && !state.token;
    }
    renderCache(state);
  }

  toggleBtn.onclick = () => {
    render();
    void refreshCacheStats();
    if (!dialog.open) dialog.showModal();
  };

  if (pickCacheBtn) {
    pickCacheBtn.onclick = async () => {
      pickCacheBtn.disabled = true;
      try {
        const picked = await client.pickDirectory("room-cache");
        onNotice?.(`已启用本地复盘缓存目录：${picked.name}`);
        await refreshCacheStats();
      } catch (error) {
        if (error?.name !== "AbortError") {
          onNotice?.(error?.message || "无法设置复盘缓存目录");
        }
      } finally {
        pickCacheBtn.disabled = false;
      }
    };
  }

  if (cacheLimitSelect) {
    cacheLimitSelect.onchange = async () => {
      const maxBytes = Number(cacheLimitSelect.value);
      if (!Number.isFinite(maxBytes) || maxBytes <= 0) return;
      try {
        lastStats = await client.setRoomCacheMaxBytes(maxBytes);
        renderCache(client.getState());
        onNotice?.(`复盘缓存上限已调整为 ${formatSize(maxBytes)}`);
      } catch (error) {
        onNotice?.(error?.message || "无法更新缓存上限");
      }
    };
  }

  if (form) {
    form.onsubmit = async event => {
      event.preventDefault();
      const next = await client.connect({
        addr: addrInput?.value,
        token: tokenInput?.value,
      });
      if (next.status === "connected") {
        onNotice?.("已连接本地伴生助手");
        void refreshCacheStats();
      }
    };
  }

  if (disconnectBtn) {
    disconnectBtn.onclick = () => {
      lastStats = null;
      client.disconnect();
      onNotice?.("已断开本地伴生助手，继续使用纯浏览器模式");
    };
  }

  client.subscribe(render);
  render();
  return {client, render};
}
