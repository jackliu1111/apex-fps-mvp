import {inspectBrowserCache} from "./browser-room-cache.mjs";
import {createLocalHelperClient} from "/cut/local-helper-client.mjs";

const byId = id => document.getElementById(id);

export function mountRoomLocalHelperUI({client = createLocalHelperClient(), onNotice} = {}) {
  const toggleBtn = byId("localHelperToggle");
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
  const clearDisk = byId("localHelperClearCache");
  const diskHint = byId("localHelperCacheHint");
  const diskResult = byId("localHelperCacheResult");
  const clearBrowser = byId("browserCacheClear");
  const browserStats = byId("browserCacheStats");
  const browserResult = byId("browserCacheResult");
  let lastStats = null;
  let clearingDisk = false;

  function formatSize(bytes) {
    const n = Number(bytes) || 0;
    if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
    if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
    if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`;
    return `${n} B`;
  }

  function report(target, message = "", error = false) {
    target.textContent = message;
    target.hidden = !message;
    target.dataset.error = String(error);
  }

  async function refreshBrowserCache(clear = false) {
    clearBrowser.disabled = true;
    browserStats.textContent = clear ? "正在清理…" : "正在检查当前站点…";
    try {
      const stats = await inspectBrowserCache({clear});
      if (!stats) {
        browserStats.textContent = "此浏览器不支持单独管理复盘缓存。";
        return;
      }
      const active = stats.busyRooms ? ` · 已跳过 ${stats.busyRooms} 个使用中的房间` : "";
      browserStats.textContent = `可清理 ${formatSize(stats.bytes)} · ${stats.clips} 段${active}`;
      clearBrowser.disabled = !stats.clips;
      if (clear) report(browserResult, `已清理本站 ${stats.removed} 段浏览器缓存。`);
    } catch {
      browserStats.textContent = "暂时无法读取缓存，请关闭其他复盘页再试。";
      if (clear) report(browserResult, "清理未完成，请重新检查。", true);
    }
  }

  async function refreshCacheStats() {
    const state = client.getState();
    if (state.status !== "connected" || !state.capabilities.includes("room-cache")) return;
    try {
      const stats = await client.getRoomCacheStats();
      if (!client.isConnected()) return;
      lastStats = stats;
    } catch {
      lastStats = null;
      report(diskResult, "无法读取磁盘缓存，请重新检测助手。", true);
    }
    renderCache(client.getState());
  }

  function renderCache(state) {
    const supported = state.status === "connected" && state.capabilities.includes("room-cache");
    cacheSection.hidden = !supported;
    if (!supported) {
      lastStats = null;
      return;
    }
    const scope = state.scopes?.roomCache;
    const canClear = state.capabilities.includes("room-cache-lifetime");
    const drive = lastStats?.drive ? `${lastStats.drive[0]} 盘 · ` : "";
    cacheDirText.textContent = scope?.configured
      ? `${drive}${scope.name} / ApexRoomCache`
      : "未选择目录，默认使用浏览器缓存";
    pickCacheBtn.textContent = scope?.configured ? "更换缓存目录" : "选择缓存目录";
    diskHint.textContent = !scope?.configured ? "选择目录后，接收的复盘片段会存到该目录下的 ApexRoomCache。"
      : canClear ? "主动离开即清理，其他标签页仍在使用的房间会保留。直接关页保留 10 分钟，旧缓存闲置 24 小时后清理。助手退出期间到期的副本会在下次启动时清理。"
      : "旧版助手不支持一键清理。关闭复盘页并退出助手后，可手动删除所选目录下的 ApexRoomCache 文件夹。";
    clearDisk.hidden = !canClear || !scope?.configured;
    clearDisk.disabled = clearingDisk || !lastStats?.configured ||
      (lastStats.clipCount <= lastStats.activeClips && !lastStats.pendingDeletes);
    cacheStatsText.textContent = "";
    if (lastStats?.configured) {
      const valueStr = String(lastStats.maxBytes);
      if ([...cacheLimitSelect.options].some(opt => opt.value === valueStr)) cacheLimitSelect.value = valueStr;
      const pending = lastStats.pendingDeletes ? ` · 待重试 ${lastStats.pendingDeletes} 个文件` : "";
      const active = lastStats.activeClips ? ` · 使用中 ${lastStats.activeClips} 段` : "";
      cacheStatsText.textContent = `已用 ${formatSize(lastStats.usedBytes)} / ${formatSize(lastStats.maxBytes)} · ${lastStats.clipCount} 段${active}${pending}`;
    } else if (scope?.configured && lastStats) {
      cacheStatsText.textContent = "无法使用已选目录，请检查磁盘或重新选择目录。";
    }
  }

  clearBrowser.onclick = () => {
    if (confirm("清空当前站点的闲置复盘缓存？仅删除本浏览器的副本，保留正在使用的房间。")) {
      void refreshBrowserCache(true);
    }
  };

  clearDisk.onclick = async () => {
    if (!confirm("如有旧版复盘网页，请先关闭。清空磁盘助手管理的闲置复盘缓存？原录像和成片都会保留。")) return;
    clearingDisk = true;
    clearDisk.disabled = true;
    report(diskResult, "正在清理…");
    try {
      lastStats = await client.clearIdleCache();
      const pending = lastStats.pendingDeletes > 0;
      report(diskResult, pending ? "部分文件被占用，助手将自动重试。" : `已清理 ${lastStats.removed} 段磁盘缓存。`, pending);
    } catch {
      report(diskResult, "清理未完成，请确认磁盘助手仍在运行并重新检测。", true);
    } finally {
      clearingDisk = false;
      renderCache(client.getState());
    }
  };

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
    toggleBtn.hidden = false;
    if (badge) {
      badge.dataset.state = state.status;
      badge.textContent = state.status === "connected"
        ? `已连接 · v${state.version || "0.2"}`
        : state.status === "connecting"
          ? "正在自动检测本机助手…"
          : state.status === "error"
            ? "未检测到本机助手"
            : "未连接";
    }
    if (feedback) {
      const text = state.status === "connected"
        ? ""
        : errorMessage(state) || (state.status === "disconnected" ? "用过磁盘助手？启动助手后点击「检测助手」查看磁盘缓存。" : "");
      feedback.textContent = text;
      feedback.hidden = !text;
      feedback.dataset.tone = state.status === "connected"
        ? "ok"
        : state.status === "error"
          ? "error"
          : "info";
    }
    if (lnaGuide) {
      lnaGuide.hidden = state.status === "connected";
      lnaGuide.open = state.errorCode === "lna_blocked_or_not_running";
    }
    if (connectBtn) {
      connectBtn.disabled = state.status === "connecting";
      connectBtn.textContent = state.status === "connecting" ? "检测中…" : state.status === "disconnected" ? "检测助手" : "重新检测";
    }
    if (disconnectBtn) {
      disconnectBtn.hidden = state.status !== "connected";
    }
    renderCache(state);
  }

  toggleBtn.onclick = async () => {
    report(browserResult);
    report(diskResult);
    lastStats = null;
    render();
    if (!dialog.open) dialog.showModal();
    void refreshBrowserCache();
    if (client.hasPreviousConnection() && !client.isConnected()) await client.autoConnect();
    await refreshCacheStats();
  };

  if (pickCacheBtn) {
    pickCacheBtn.onclick = async () => {
      pickCacheBtn.disabled = true;
      try {
        const picked = await client.pickDirectory("room-cache");
        report(diskResult);
        onNotice?.(`已启用本地复盘缓存目录：${picked.name}`);
        await refreshCacheStats();
      } catch (error) {
        if (error?.name !== "AbortError") {
          report(diskResult, "无法设置缓存目录，请选择可写的文件夹并检查原有缓存目录。", true);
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
      report(diskResult);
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
