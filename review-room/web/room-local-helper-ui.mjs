import {createLocalHelperClient} from "/cut/local-helper-client.mjs";

const byId = id => document.getElementById(id);

export function mountRoomLocalHelperUI({client = createLocalHelperClient(), onNotice} = {}) {
  const toggleBtn = byId("localHelperToggle");
  const toggleText = byId("localHelperToggleText");
  const dialog = byId("localHelperDialog");
  if (!toggleBtn || !dialog) return {client, render: () => {}};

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
        ? `当前缓存目录：${scope.name}（已脱离 C 盘）`
        : "未配置（当前使用浏览器 C 盘）";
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
      case "upgrade_required":
        return "检测到旧版助手，请右键托盘退出旧版后下载最新版（支持免配对码自动连接）。";
      case "lna_blocked_or_not_running":
        return "未检测到运行中的本机助手：请确认已双击启动电脑上的助手程序（右下角出现托盘图标），并允许浏览器的本地网络访问权限。";
      case "timeout":
        return "检测本机助手超时，请确认托盘图标仍在运行。";
      case "origin_rejected":
        return "当前版本的本机助手不支持此页面地址，请下载最新版助手程序。";
      case "unreachable":
        return "未检测到运行中的本机助手，请先双击启动程序后重试。";
      default:
        return state.errorDetail || "";
    }
  }

  function render(state = client.getState()) {
    toggleBtn.dataset.helperState = state.status;
    // Only show topbar pill once auto-connected so casual viewers see zero extra UI.
    toggleBtn.hidden = state.status !== "connected";
    if (toggleText) {
      toggleText.textContent = state.status === "connected" ? "本机磁盘已就绪" : "本机助手";
    }
    if (badge) {
      badge.dataset.state = state.status;
      badge.textContent = state.status === "connected"
        ? `已自动连接 · v${state.version || "0.2"} (${state.platform || "local"})`
        : state.status === "connecting"
          ? "正在自动检测本机助手…"
          : state.status === "error"
            ? "未检测到本机助手"
            : "未连接 · 纯浏览器模式";
    }
    if (feedback) {
      const text = state.status === "connected"
        ? "已自动接管磁盘写入与录像监听；下方可设置非 C 盘复盘缓存目录。"
        : errorMessage(state);
      feedback.textContent = text;
      feedback.hidden = !text;
      feedback.dataset.tone = state.status === "connected"
        ? "ok"
        : state.status === "error"
          ? "error"
          : "info";
    }
    if (lnaGuide) {
      lnaGuide.open = state.errorCode === "lna_blocked_or_not_running";
    }
    if (connectBtn) {
      connectBtn.disabled = state.status === "connecting";
      connectBtn.textContent = state.status === "connecting" ? "检测中…" : "重新检测";
    }
    if (disconnectBtn) {
      disconnectBtn.hidden = state.status !== "connected";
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

  if (connectBtn) {
    connectBtn.onclick = async () => {
      const next = await client.autoConnect();
      if (next.status === "connected") {
        onNotice?.("已自动连接本机磁盘助手");
        void refreshCacheStats();
      }
    };
  }

  if (disconnectBtn) {
    disconnectBtn.onclick = () => {
      lastStats = null;
      client.disconnect();
      onNotice?.("已断开本机磁盘助手，继续使用纯浏览器模式");
      if (dialog.open) dialog.close();
    };
  }

  client.subscribe(render);
  render();
  return {client, render};
}
