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
  const advancedDetails = byId("localHelperAdvanced");
  const connectBtn = byId("localHelperConnect");
  const disconnectBtn = byId("localHelperDisconnect");
  const badge = byId("localHelperBadge");
  const feedback = byId("localHelperFeedback");
  const lnaGuide = byId("localHelperLnaGuide");
  const capWrite = byId("localHelperCapWrite");
  const capWatch = byId("localHelperCapWatch");
  const capCache = byId("localHelperCapCache");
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

  function setCap(el, text, active) {
    if (!el) return;
    el.textContent = text;
    const row = el.closest(".helper-cap-item");
    if (row) row.dataset.active = active ? "true" : "false";
  }

  function renderCapabilities(state) {
    const connected = state.status === "connected";
    const autoCutScope = state.scopes?.roomAutoCut;
    const cacheScope = state.scopes?.roomCache;
    setCap(capWrite, connected ? "已接管" : "浏览器默认", connected);
    setCap(
      capWatch,
      connected
        ? (autoCutScope?.configured ? `已接管 · ${autoCutScope.name}` : "已就绪")
        : "需保持前台",
      connected,
    );
    setCap(
      capCache,
      connected
        ? (cacheScope?.configured ? `已接管 · ${cacheScope.name}` : "已就绪 · 待选目录")
        : "浏览器 C 盘",
      connected && Boolean(cacheScope?.configured),
    );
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
      case "invalid_origin":
        return "仅允许连接本机地址（127.0.0.1:<端口> 或 localhost:<端口>）。";
      case "token_required":
        return "已检测到本机磁盘助手，请粘贴黑框里显示的本机配对码。";
      case "invalid_token":
        return "本机配对码不匹配（每次重启助手都会重新生成）。请复制黑框里最新的配对码重试。";
      case "lna_blocked_or_not_running":
        return "还没连上本机助手：请先确认已双击启动电脑上的助手程序（保持黑框不关闭）；如果已启动，请按下方提示允许浏览器的本地网络权限。不连接也能用纯浏览器模式。";
      case "timeout":
        return "连接本机助手超时，请确认助手黑框仍在运行。";
      case "origin_rejected":
        return "当前版本的本机助手不支持此页面地址，请下载最新版助手程序。";
      case "unreachable":
        return "无法连接到该本机端口，请确认助手黑框正在运行且端口一致。";
      default:
        return state.errorDetail || "";
    }
  }

  function render(state = client.getState()) {
    toggleBtn.dataset.helperState = state.status;
    // Keep topbar clean for casual viewers; surface the pill once a helper pairing is loaded or connected.
    toggleBtn.hidden = state.status === "disconnected" && !state.token;
    if (toggleText) {
      toggleText.textContent = state.status === "connected"
        ? "本机助手 · 已启用"
        : state.status === "paired_pending"
          ? "本机助手 · 点此连接"
          : "本机助手";
    }
    if (addrInput && document.activeElement !== addrInput) {
      addrInput.value = state.addr || "127.0.0.1:18794";
    }
    if (tokenInput && document.activeElement !== tokenInput) {
      tokenInput.value = state.token || "";
    }
    if (advancedDetails) {
      const nonDefaultAddr = Boolean(state.addr && state.addr !== "127.0.0.1:18794");
      if (nonDefaultAddr || state.errorCode === "invalid_origin" || state.errorCode === "unreachable") {
        advancedDetails.open = true;
      }
    }
    if (badge) {
      badge.dataset.state = state.status;
      badge.textContent = state.status === "connected"
        ? `已启用 · v${state.version || "0.2"} (${state.platform || "local"})`
        : state.status === "connecting"
          ? "正在连接本机助手…"
          : state.status === "paired_pending"
            ? (state.fromFragment ? "已载入配对码 · 点下方连接" : "已记住本机配对码 · 点下方连接")
            : state.status === "auth_required"
              ? "需要核对本机配对码"
              : state.status === "error"
                ? "未连上本机助手"
                : "未连接 · 纯浏览器模式";
    }
    if (feedback) {
      const text = state.status === "connected"
        ? "本机磁盘助手已接管当前标签页。后续自动剪辑写入、后台目录监听和自选盘缓存都会生效；加入好友房间直接点邀请链接即可。"
        : state.status === "paired_pending"
          ? (state.fromFragment
            ? "已从快捷链接填好本机配对码。点击下方「连接本机助手」即可启用（首次会弹出浏览器本地访问确认）。"
            : "已自动读取本域名记住的本机配对码。确保电脑上的助手黑框正在运行，点击下方「连接本机助手」即可一键重连。")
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
        ? "重新校验"
        : state.status === "connecting"
          ? "连接中…"
          : "连接本机助手";
    }
    if (disconnectBtn) {
      disconnectBtn.hidden = state.status !== "connected" && !state.token;
    }
    renderCapabilities(state);
    renderCache(state);
  }

  toggleBtn.onclick = () => {
    client.syncStoredPairing?.();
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
