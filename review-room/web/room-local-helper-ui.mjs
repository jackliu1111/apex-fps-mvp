import {cacheCleanupMessage} from "/cut/ui-feedback.mjs";
import {inspectBrowserCache} from "./browser-room-cache.mjs";
import {createLocalHelperClient, helperDownload, normalizeHelperOrigin, usePreviewDownload} from "/cut/local-helper-client.mjs";

const byId = id => document.getElementById(id);
const UNSET_CACHE_HINT = "设置目录后可清理闲置缓存";

const connectionErrors = {
  upgrade_required: "请先退出旧版助手，再下载并运行新版。",
  origin_rejected: "助手不支持这个网站，请更新助手后重试。",
  lna_blocked_or_not_running: "请打开助手，并允许浏览器访问本地网络。",
  unreachable: "没找到桌面助手，请先在电脑上打开助手。",
  timeout: "连接超时，请重试。",
  unsupported: "请使用 Chrome 或 Edge 连接助手。",
};

function formatSize(bytes = 0) {
  if (bytes >= 1000 ** 3) return (bytes / 1000 ** 3).toFixed(2) + " GB";
  if (bytes >= 1000 ** 2) return (bytes / 1000 ** 2).toFixed(1) + " MB";
  if (bytes >= 1000) return (bytes / 1000).toFixed(0) + " KB";
  return bytes + " B";
}

function report(target, message = "", error = false) {
  target.textContent = message;
  target.hidden = !message;
  target.dataset.error = String(error);
}

function parseHttpUrl(raw, base) {
  if (!raw || typeof raw !== "string") return null;
  try {
    const parsed = base ? new URL(raw, base) : new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function getHelperMode(state) {
  const connected = state?.status === "connected";
  const capabilities = connected && Array.isArray(state.capabilities) ? state.capabilities : [];
  const hasWatch = capabilities.includes("recording-watch");
  const hasStaging = capabilities.includes("staging");
  const canPickRecordings = connected && hasWatch && hasStaging;
  const canAutoUpload = canPickRecordings && capabilities.includes("auto-upload");
  const canCache = connected && capabilities.includes("room-cache");
  const canClearCache = canCache && capabilities.includes("room-cache-lifetime");
  return {
    connected,
    hasWatch,
    hasStaging,
    canPickRecordings,
    canAutoUpload,
    canCache,
    canClearCache,
    needsUpgrade: connected && !canPickRecordings,
  };
}

export function buildWorkspaceUrl({
  state = null,
  roomId = "", member = "",
  loc = globalThis.location,
  backHref = "",
} = {}) {
  const originBase = loc?.origin && loc.origin !== "null" ? loc.origin : undefined;
  const pathname = typeof loc?.pathname === "string" ? loc.pathname : "";
  const pairedViewer = member && state?.status === "connected" && state.capabilities?.includes("room-viewer");
  const publicRoom = originBase === "https://review.fpslocalcut.top" || originBase === "https://www.fpslocalcut.top:8443";
  const url =
    (pairedViewer && publicRoom ? new URL("https://www.fpslocalcut.top/") : null) ||
    (pairedViewer && originBase === "https://112.126.89.38" ? new URL("/", originBase) : null) ||
    parseHttpUrl(state?.workspaceUrl) ||
    (pathname.startsWith("/review/") && originBase ? parseHttpUrl("/", originBase) : null) ||
    parseHttpUrl(backHref, originBase);
  if (!url) return "";
  if (roomId) url.searchParams.set("room", roomId);
  if (state?.status === "connected" && state.addr) {
    url.searchParams.set("helper", state.addr);
    if (pairedViewer) {
      url.searchParams.set("seat", member);
      url.searchParams.set("reviewRoomOrigin", loc.origin);
      if (pathname.startsWith("/review/")) url.searchParams.set("roomPath", "/review");
    }
  }
  return url.href;
}

export function mountRoomLocalHelperUI({
  client = createLocalHelperClient({rememberedPairTimeoutMs: 15000}),
  search = globalThis.location?.search,
} = {}) {
  const toggle = byId("localHelperToggle"), dialog = byId("localHelperDialog");
  const statusEl = byId("localHelperStatus"), intro = byId("localHelperIntro");
  const lnaGuide = byId("localHelperLnaGuide"), footer = byId("localHelperFooter");
  const connect = byId("localHelperConnect"), disconnect = byId("localHelperDisconnect");
  const feedback = byId("localHelperFeedback");
  const download = byId("localHelperDownload"), watch = byId("localHelperPickWatch");
  const pickCache = byId("localHelperPickCache"), clearDisk = byId("localHelperClearCache");
  const diskResult = byId("localHelperCacheResult"), diskStats = byId("localHelperCacheStats");
  const clearBrowser = byId("browserCacheClear"), browserResult = byId("browserCacheResult");
  const browserPanel = byId("browserCachePanel"), browserStats = byId("browserCacheStats");
  const cacheDialog = byId("cacheDialog");
  const cacheDialogClear = byId("cacheDialogClear"), cacheDialogResult = byId("cacheDialogResult");
  const cacheDialogStats = byId("cacheDialogStats");
  const browserViews = [
    {stats: browserStats, clear: clearBrowser, result: browserResult},
    ...(cacheDialogStats && cacheDialogClear && cacheDialogResult
      ? [{stats: cacheDialogStats, clear: cacheDialogClear, result: cacheDialogResult}]
      : []),
  ];
  const {mac, url} = helperDownload();
  download.href = url;
  download.title = mac ? "下载 Mac 版（Apple 芯片）" : "下载 Windows 版（x64）";

  const address = new URLSearchParams(search).get("helper");
  const candidate = /^127\.0\.0\.1:\d{1,5}$/.test(address) && normalizeHelperOrigin(address);
  client.followHelper?.(candidate);
  let diskCacheConfigured = false;
  let manuallyDisconnected = false;
  let pairing;
  const pair = () => {
    const preferred = candidate || (client.hasPreviousConnection() && client.getState().origin);
    return pairing ??= client.autoConnect(preferred ? {candidates: [preferred]} : undefined)
      .finally(() => { pairing = null; });
  };
  function reconnect() {
    if (manuallyDisconnected || client.isConnected() || pairing) return pairing;
    if (candidate || client.hasPreviousConnection()) return pair();
  }

  async function refreshBrowserCache(clear = false) {
    for (const view of browserViews) {
      view.clear.disabled = true;
      view.stats.textContent = clear ? "正在清理…" : "正在计算可清理的空间…";
    }
    try {
      const stats = await inspectBrowserCache({clear});
      if (!stats) {
        for (const view of browserViews) {
          view.stats.textContent = "这个浏览器不支持单独清理视频缓存。";
        }
        return;
      }
      const active = stats.busyRooms ? " · 已跳过使用中的房间" : "";
      const summary = "可清理 " + formatSize(stats.bytes) + " · " + stats.clips + " 段" + active;
      for (const view of browserViews) {
        view.stats.textContent = summary;
        view.clear.disabled = !stats.clips;
        if (clear) report(view.result, "已清理 " + stats.removed + " 段浏览器缓存。");
      }
    } catch {
      for (const view of browserViews) {
        view.stats.textContent = "暂时无法读取缓存，请稍后再试。";
        if (clear) report(view.result, "清理未完成，请稍后再试。", true);
      }
    }
  }

  async function refreshCache() {
    if (!getHelperMode(client.getState()).canCache) return;
    diskStats.textContent = diskCacheConfigured ? "" : UNSET_CACHE_HINT;
    try {
      const stats = await client.getRoomCacheStats();
      if (!client.isConnected()) return;
      diskCacheConfigured = Boolean(stats.configured);
      const dirName = client.getState().scopes?.roomCache?.name;
      byId("localHelperCacheDir").textContent = diskCacheConfigured
        ? (dirName || "磁盘") + " / ApexRoomCache"
        : "未设置助手缓存目录";
      pickCache.textContent = diskCacheConfigured ? "更换缓存目录" : "选择缓存目录";
      clearDisk.disabled = !diskCacheConfigured;
      diskStats.textContent = diskCacheConfigured ? "已用 " + formatSize(stats.usedBytes) +
        (stats.activeClips ? " · 使用中 " + stats.activeClips + " 段" : "") : UNSET_CACHE_HINT;
    } catch {
      report(diskResult, "暂时无法读取助手缓存。", true);
    }
  }

  function showWatch(name) {
    byId("localHelperWatchDir").textContent = name || "未选择";
    watch.textContent = name ? "更换监听目录" : "选择监听目录";
  }

  function render(state = client.getState()) {
    const mode = getHelperMode(state);
    const {connected} = mode;
    const pairing = state.status === "connecting";
    const supported = mode.canPickRecordings;
    const failed = state.status === "error" || state.status === "auth_required";
    const version = typeof state.version === "string" ? state.version.trim().replace(/^v/i, "") : "";
    toggle.dataset.helperState = state.status;
    toggle.hidden = false;
    statusEl.dataset.state = state.status;
    statusEl.textContent = connected
      ? (version ? "已连接 · v" + version : "已连接")
      : pairing ? "连接中…" : "未连接";
    if (intro) intro.hidden = supported;
    byId("localHelperSetup").hidden = supported;
    connect.hidden = connected;
    connect.disabled = pairing;
    connect.textContent = pairing ? "连接中…" : failed ? "重新连接" : "连接助手";
    if (disconnect) disconnect.hidden = !connected;
    if (footer) footer.hidden = !connected;
    const message = failed ? connectionErrors[state.errorCode] || "连接失败，请重新打开助手后再试。"
      : mode.needsUpgrade ? "更新助手后可选片并自动上传。" : "";
    feedback.dataset.tone = failed ? "error" : "info";
    report(feedback, message, failed);
    if (lnaGuide) {
      lnaGuide.hidden = connected;
      lnaGuide.open = !connected && state.errorCode === "lna_blocked_or_not_running";
    }
    byId("localHelperWatch").hidden = !supported;
    showWatch(state.scopes?.watch?.name);
    byId("localHelperCacheSection").hidden = !mode.canCache;
    clearDisk.hidden = !mode.canClearCache;
    const directory = state.scopes?.roomCache;
    diskCacheConfigured = Boolean(directory?.configured);
    byId("localHelperCacheDir").textContent = diskCacheConfigured ? directory.name + " / ApexRoomCache" : "未设置助手缓存目录";
    pickCache.textContent = diskCacheConfigured ? "更换缓存目录" : "选择缓存目录";
    clearDisk.disabled = !diskCacheConfigured;
    if (!diskCacheConfigured) diskStats.textContent = UNSET_CACHE_HINT;
    else if (diskStats.textContent === UNSET_CACHE_HINT) diskStats.textContent = "";
    browserPanel.hidden = false;
  }

  for (const view of browserViews) {
    view.clear.onclick = () => refreshBrowserCache(true);
  }
  clearDisk.onclick = async () => {
    if (!diskCacheConfigured) return;
    clearDisk.disabled = true;
    report(diskResult, "正在清理…");
    try {
      const stats = await client.clearIdleCache();
      report(diskResult, cacheCleanupMessage(stats), Boolean(stats.cleanupFailed));
      await refreshCache();
    } catch {
      report(diskResult, "清理未完成，请确认助手仍在运行。", true);
    } finally {
      clearDisk.disabled = !diskCacheConfigured;
    }
  };

  for (const [button, scope] of [[watch, "watch"], [pickCache, "room-cache"]]) {
    button.onclick = async () => {
      button.disabled = true;
      report(feedback);
      report(diskResult);
      try {
        await client.pickDirectory(scope);
        if (scope === "room-cache") await refreshCache();
      } catch (error) {
        if (error.name !== "AbortError") report(feedback, scope === "watch"
          ? "无法读取录像目录，请重新选择。" : "请选择可写的缓存目录。", true);
      } finally {
        button.disabled = false;
      }
    };
  }

  byId("openBrowserCache").onclick = () => {
    for (const view of browserViews) report(view.result);
    cacheDialog.showModal();
    void refreshBrowserCache();
  };
  toggle.onclick = async () => {
    for (const view of browserViews) report(view.result);
    report(diskResult);
    render();
    if (!dialog.open) dialog.showModal();
    if (!byId("localHelperSetup").hidden) {
      const preview = globalThis.location?.origin === "http://127.0.0.1:18811" ? new URL("http://127.0.0.1:8793") : globalThis.location;
      void usePreviewDownload(download, parseHttpUrl(client.getState().workspaceUrl) || preview);
    }
    await reconnect();
    await refreshBrowserCache();
    if (!client.isConnected()) return;
    if (getHelperMode(client.getState()).canPickRecordings) {
      void client.recordings.list().then(({folder}) => showWatch(folder)).catch(() => {});
    }
    await refreshCache();
  };
  connect.onclick = async () => {
    manuallyDisconnected = false;
    await pair();
    if (client.isConnected()) await refreshCache();
  };
  if (disconnect) {
    disconnect.onclick = () => {
      manuallyDisconnected = true;
      report(diskResult);
      client.disconnect();
    };
  }
  client.subscribe(render);
  render();
  if (candidate) void pair();
  return {client, render, pair, reconnect, showWatch};
}
