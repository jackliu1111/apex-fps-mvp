import {inspectBrowserCache} from "./browser-room-cache.mjs";
import {createLocalHelperClient, HELPER_RELEASES_URL} from "/cut/local-helper-client.mjs";

const byId = id => document.getElementById(id);
const windowsVersion = "0.5.0";

const connectionErrors = {
  upgrade_required: "请先从任务栏托盘退出旧版助手，再下载并运行新版。",
  origin_rejected: "助手不支持这个网站，请更新助手后重试。",
  lna_blocked_or_not_running: "没连上。请确认助手已打开，并允许浏览器访问本地网络。",
  unreachable: "没找到桌面助手。请先在电脑上打开助手，再重试。",
  timeout: "连接超时，请重试。",
  unsupported: "这个浏览器无法连接助手，请用 Chrome 或 Edge。",
};

export function renderHelperConnection(state, button, feedback) {
  const connecting = state.status === "connecting";
  const failed = state.status === "error" || state.status === "auth_required";
  button.disabled = connecting;
  button.textContent = connecting ? "连接中…" : failed ? "重新连接" : "连接助手";
  feedback.hidden = !connecting && !failed;
  feedback.dataset.tone = failed ? "error" : "info";
  feedback.textContent = connecting
    ? "如果浏览器询问是否允许访问本地网络，请点「允许」。"
    : failed ? connectionErrors[state.errorCode] || "连接失败，请重新打开桌面助手后再试。" : "";
}

export function mountRoomLocalHelperUI({client = createLocalHelperClient(), onNotice} = {}) {
  const toggleBtn = byId("localHelperToggle");
  const dialog = byId("localHelperDialog");
  if (!toggleBtn || !dialog) return {client, render: () => {}};

  const connectBtn = byId("localHelperConnect");
  const disconnectBtn = byId("localHelperDisconnect");
  const download = byId("localHelperDownload");
  for (const link of [download, byId("cutHelperDownload")]) {
    link.href = `${HELPER_RELEASES_URL}/download/local-helper-v${windowsVersion}/Apex-Local-Helper-Windows-x64.exe`;
    link.title = `下载桌面助手 v${windowsVersion}（Windows x64）`;
  }
  const status = byId("localHelperStatus");
  const intro = byId("localHelperIntro");
  const feedback = byId("localHelperFeedback");
  const lnaGuide = byId("localHelperLnaGuide");
  const cacheSection = byId("localHelperCacheSection");
  const cacheDirText = byId("localHelperCacheDir");
  const pickCacheBtn = byId("localHelperPickCache");
  const cacheControls = byId("localHelperCacheControls");
  const cacheLimitSelect = byId("localHelperCacheLimit");
  const cacheStatsText = byId("localHelperCacheStats");
  const clearDisk = byId("localHelperClearCache");
  const diskHint = byId("localHelperCacheHint");
  const retention = byId("localHelperRetention");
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
    browserStats.textContent = clear ? "正在清理…" : "正在计算可清理的空间…";
    try {
      const stats = await inspectBrowserCache({clear});
      if (!stats) {
        browserStats.textContent = "这个浏览器不支持单独清理视频缓存。";
        return;
      }
      const active = stats.busyRooms ? ` · 已跳过 ${stats.busyRooms} 个使用中的房间` : "";
      browserStats.textContent = `可清理 ${formatSize(stats.bytes)} · ${stats.clips} 段${active}`;
      clearBrowser.disabled = !stats.clips;
      if (clear) report(browserResult, `已清理 ${stats.removed} 段浏览器缓存。`);
    } catch {
      browserStats.textContent = "暂时无法读取缓存，请关闭其他复盘页再试。";
      if (clear) report(browserResult, "清理未完成，请稍后再试。", true);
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
      report(diskResult, "无法读取缓存。请确认桌面助手仍在运行，再重新连接。", true);
      connectBtn.hidden = false;
      connectBtn.textContent = "重新连接";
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
      : "目前用浏览器缓存。";
    pickCacheBtn.textContent = scope?.configured ? "更换目录" : "选择目录";
    diskHint.hidden = scope?.configured && canClear;
    diskHint.textContent = !scope?.configured
      ? "选好目录后，新收到的片段会存进其中的 ApexRoomCache 文件夹。"
      : "更新桌面助手后，就能在这里清理缓存。";
    retention.hidden = !scope?.configured || !canClear;
    cacheControls.hidden = !scope?.configured || !lastStats?.configured;
    clearDisk.hidden = !canClear;
    clearDisk.disabled = clearingDisk || !lastStats?.configured ||
      (lastStats.clipCount <= lastStats.activeClips && !lastStats.pendingDeletes);
    cacheStatsText.hidden = !scope?.configured || !lastStats;
    if (!scope?.configured || !lastStats) return;
    if (!lastStats.configured) {
      cacheStatsText.textContent = "这个目录暂时不可用，请检查磁盘或更换目录。";
      return;
    }
    const value = String(lastStats.maxBytes);
    if (![...cacheLimitSelect.options].some(option => option.value === value)) {
      cacheLimitSelect.add(new Option(formatSize(lastStats.maxBytes), value));
    }
    cacheLimitSelect.value = value;
    const pending = lastStats.pendingDeletes ? ` · ${lastStats.pendingDeletes} 个文件待清理` : "";
    const active = lastStats.activeClips ? ` · 使用中 ${lastStats.activeClips} 段` : "";
    cacheStatsText.textContent = `已用 ${formatSize(lastStats.usedBytes)} · ${lastStats.clipCount} 段${active}${pending}`;
  }

  const keep = "会跳过使用中的房间，保留原录像、成片和复盘清单。再看这些片段时，可能需要队友补传。";
  clearBrowser.onclick = () => {
    if (confirm("清理这个网站在浏览器里的闲置缓存？\n" + keep)) {
      void refreshBrowserCache(true);
    }
  };

  clearDisk.onclick = async () => {
    if (!confirm("清理桌面助手保存的闲置缓存？如有旧版复盘页，请先关闭。\n" + keep)) return;
    clearingDisk = true;
    clearDisk.disabled = true;
    report(diskResult, "正在清理…");
    try {
      lastStats = await client.clearIdleCache();
      const pending = lastStats.pendingDeletes > 0;
      report(diskResult, pending ? "部分文件被占用，助手会自动重试。" : `已清理 ${lastStats.removed} 段助手缓存。`, pending);
    } catch {
      report(diskResult, "清理未完成。请确认桌面助手仍在运行，再重试。", true);
    } finally {
      clearingDisk = false;
      renderCache(client.getState());
    }
  };

  function render(state = client.getState()) {
    const connected = state.status === "connected";
    const needsUpdate = connected && !state.capabilities.includes("room-cache");
    toggleBtn.dataset.helperState = state.status;
    toggleBtn.hidden = false;
    status.textContent = connected ? "已连接" + (state.version ? ` · v${state.version}` : "") : "未连接";
    status.hidden = state.status === "connecting";
    intro.hidden = connected;
    download.hidden = connected && !needsUpdate && state.capabilities.includes("room-cache-lifetime");
    connectBtn.hidden = connected;
    disconnectBtn.hidden = !connected;
    renderHelperConnection(state, connectBtn, feedback);
    if (needsUpdate) {
      feedback.textContent = "要自选缓存目录，请先更新桌面助手。";
      feedback.hidden = false;
    }
    lnaGuide.hidden = state.errorCode !== "lna_blocked_or_not_running";
    renderCache(state);
  }

  toggleBtn.onclick = async () => {
    report(browserResult);
    report(diskResult);
    lastStats = null;
    retention.open = false;
    render();
    if (!dialog.open) dialog.showModal();
    void refreshBrowserCache();
    if (client.hasPreviousConnection() && !client.isConnected()) await client.autoConnect();
    await refreshCacheStats();
  };

  pickCacheBtn.onclick = async () => {
    pickCacheBtn.disabled = true;
    try {
      await client.pickDirectory("room-cache");
      report(diskResult);
      await refreshCacheStats();
    } catch (error) {
      if (error?.name !== "AbortError") {
        report(diskResult, "无法设置缓存目录，请选择可写的文件夹。", true);
      }
    } finally {
      pickCacheBtn.disabled = false;
    }
  };

  cacheLimitSelect.onchange = async () => {
    const maxBytes = Number(cacheLimitSelect.value);
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) return;
    cacheLimitSelect.disabled = true;
    try {
      lastStats = await client.setRoomCacheMaxBytes(maxBytes);
      report(diskResult, "已更新缓存上限。");
    } catch {
      report(diskResult, "未能更改缓存上限，请稍后再试。", true);
    } finally {
      cacheLimitSelect.disabled = false;
      renderCache(client.getState());
    }
  };

  connectBtn.onclick = async () => {
    report(diskResult);
    const next = await client.autoConnect();
    if (next.status === "connected") await refreshCacheStats();
  };

  disconnectBtn.onclick = () => {
    client.disconnect();
    onNotice?.("已断开桌面助手，继续用浏览器复盘。");
    if (dialog.open) dialog.close();
  };

  client.subscribe(render);
  render();
  return {client, render};
}
