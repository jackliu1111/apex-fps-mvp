import {createNotice} from './ui-feedback.mjs';
import {normalizeHelperOrigin} from './local-helper-client.mjs';
import {normalizeRoomId} from './review-room-links.mjs';
import {bindDesktopMenus} from './desktop-menus.mjs';

export function desktopLink(location) {
  const params = new URLSearchParams(location.search);
  const id = params.get('recording');
  return {
    recordingId: /^[0-9a-f]{32}$/.test(id || '') ? id : null,
    origin: normalizeHelperOrigin(params.get('helper') || ''),
    roomId: normalizeRoomId(params.get('room') || ''),
  };
}

export function createDesktopEntry({
  client,
  MB,
  onOpen,
  onClose,
  locationObj = globalThis.location,
  loadWorkspace = () => import('./recording-workspace.mjs'),
  loadSharing = () => import('./desktop-sharing.mjs'),
}) {
  const $ = id => document.getElementById(id);
  const root = $('desktop-local'), folder = $('desktop-folder');
  const folderToggle = $('desktop-folder-toggle'), folderChange = $('desktop-folder-change');
  const closeMenus = bindDesktopMenus(folder, $('desktop-room-toggle'));
  const errorBox = $('desktop-error'), errorText = $('desktop-error-text');
  const errorRetry = $('desktop-error-retry'), errorFallback = $('desktop-error-fallback');
  const link = desktopLink(locationObj);
  const fragment = new URLSearchParams(locationObj.hash?.slice(1));
  let launchControl;
  if (fragment.has('control')) {
    launchControl = fragment.get('control');
    fragment.delete('control');
    history.replaceState(history.state, '', locationObj.pathname + locationObj.search + (fragment.size ? '#' + fragment : ''));
  }
  let workspace, sharing, connection, generation = 0, recovery, opened = false;
  let watchRevision = null, folderPaused = false;
  const notice = createNotice($('desktop-notice'), 6500);
  const action = (button, operation) => {
    if (!button) return;
    button.addEventListener('click', async () => {
      if (button.disabled) return;
      button.disabled = true;
      try {
        await operation();
      } catch (error) {
        if (error.name !== 'AbortError') notice(error.message);
      } finally {
        button.disabled = false;
      }
    });
  };
  action(folderChange, () => client.pickDirectory('watch'));
  action(folderToggle, async () => {
    if (!Number.isSafeInteger(watchRevision) || watchRevision < 1) return;
    const nextPause = !folderPaused;
    await (nextPause ? client.recordings.pause(watchRevision) : client.recordings.resume(watchRevision));
    notice(nextPause ? '已暂停监听录像目录' : '已继续监听录像目录');
  });
  action($('desktop-manage'), () => $('local-helper-toggle')?.click());
  const uiToggle = $('desktop-ui-toggle');
  function syncUiToggle(mode) {
    if (!uiToggle) return;
    const sourceBtn = $('ui-mode-toggle');
    const currentMode = mode || document.documentElement?.dataset?.ui
      || (sourceBtn?.getAttribute?.('aria-pressed') === 'true' ? 'raster' : 'classic');
    const raster = currentMode === 'raster';
    const sourceText = sourceBtn?.textContent?.trim();
    uiToggle.textContent = sourceText === '经典版' || sourceText === '新版界面'
      ? sourceText
      : (raster ? '经典版' : '新版界面');
    uiToggle.setAttribute('aria-pressed', String(raster));
    uiToggle.title = raster ? '切换到经典浅色界面' : '切换到新版暗色界面';
  }
  if (uiToggle) {
    syncUiToggle();
    uiToggle.addEventListener('click', () => {
      $('ui-mode-toggle')?.click();
      syncUiToggle();
    });
    globalThis.window?.addEventListener?.('workspace-ui-change', event => {
      syncUiToggle(event?.detail?.mode);
    });
  }
  action(errorRetry, async () => {
    if (errorBox) errorBox.hidden = true;
    connection = null;
    await sync(client.getState());
  });
  action(errorFallback, async () => {
    client.disconnect();
  });

  function setFolder(snapshot) {
    const enabled = Boolean(snapshot.enabled && snapshot.folder);
    watchRevision = Number.isSafeInteger(snapshot.watchRevision) && snapshot.watchRevision >= 1 ? snapshot.watchRevision : null;
    folderPaused = enabled && Boolean(snapshot.paused);
    const unavailable = !enabled && Boolean(snapshot.folder || snapshot.error);
    const status = unavailable ? '目录不可用' : folderPaused ? '已暂停' : enabled ? '正在监听' : '未设置';
    folder.textContent = enabled ? snapshot.folder + (folderPaused ? ' · 已暂停' : '') :
      unavailable ? status : '选择监听目录';
    folder.dataset.state = unavailable ? 'error' : folderPaused ? 'paused' : enabled ? 'active' : 'unset';
    folder.setAttribute('aria-label', '录像监听目录 · ' + folder.textContent);
    $('desktop-folder-status').textContent = status;
    $('desktop-folder-name').textContent = snapshot.error || snapshot.folder || '请选择录像所在的文件夹';
    folderToggle.hidden = !enabled;
    folderToggle.disabled = !watchRevision;
    folderToggle.textContent = folderPaused ? '继续监听' : '暂停监听';
    folderChange.textContent = snapshot.folder ? '更换监听目录' : '选择监听目录';
    folderChange.hidden = false;
  }

  function close(resumeBrowser = true) {
    ++generation;
    const wasOpened = opened;
    opened = false;
    closeMenus();
    setFolder({});
    if (errorBox) errorBox.hidden = true;
    if (errorText) errorText.textContent = '';
    workspace?.dispose();
    workspace = null;
    sharing?.dispose();
    sharing = null;
    connection = null;
    notice('');
    root.hidden = true;
    delete document.body.dataset.desktop;
    $('desktop-workspace').replaceChildren();
    if (resumeBrowser && wasOpened) onClose();
  }

  async function sync(state) {
    const enabled = state.status === 'connected' && state.capabilities.includes('recording-watch');
    if (!enabled) {
      if (state.status === 'connecting') return;
      recovery = null;
      if (connection) close();
      return;
    }
    if (connection?.origin === state.origin && connection?.token === state.token) return;
    if (connection) close(false);
    const current = ++generation;
    connection = state;
    const resume = recovery?.origin === state.origin ? recovery.review : null;
    recovery = null;
    // A helper restart rotates the pairing token. Restore only this tab's
    // edits, never the delivery queue, a previous invitation or a binding.
    function reconnect(error) {
      if (current !== generation || error?.status !== 401 || !client.isConnected()) return;
      recovery = {origin: state.origin, review: workspace?.currentReview()};
      void client.autoConnect({candidates: [state.origin]});
    }
    try {
      const {mountRecordingWorkspace} = await loadWorkspace();
      const sharingModule = state.capabilities.includes('auto-upload') ? await loadSharing() : null;
      if (current !== generation) return;
      if (!opened) {
        onOpen();
        opened = true;
      }
      if (errorBox) errorBox.hidden = true;
      notice('');
      $('local-helper-dialog')?.close();
      syncUiToggle();
      document.body.dataset.desktop = 'active';
      root.hidden = false;
      sharing = sharingModule?.connectDesktopSharing({
        client, MB, notice, helperOrigin: state.origin, roomId: link.roomId, launchControl,
        onConnectionError: reconnect, update: value => workspace?.setDeliveries(value),
      });
      launchControl = undefined;
      workspace = mountRecordingWorkspace({
        root: $('desktop-workspace'), actions: $('desktop-actions'), client, MB, mode: 'local',
        recordingId: resume ? null : link.recordingId, resume, onConnectionError: reconnect,
        onSnapshot: setFolder, onNotice: notice, onUpload: sharing?.upload,
        onActiveRecording: sharing?.setActiveRecording,
        onPickFolder: () => client.pickDirectory('watch'),
        onDisconnect: () => client.disconnect(),
      });
    } catch (error) {
      if (current !== generation) return;
      workspace?.dispose();
      workspace = null;
      sharing?.dispose();
      sharing = null;
      $('desktop-workspace')?.replaceChildren();
      document.body.dataset.desktop = 'active';
      root.hidden = false;
      const message = '无法打开本地选片：' + (error?.message || '请重试或返回普通浏览器模式');
      if (errorBox) {
        if (errorText) errorText.textContent = message;
        errorBox.hidden = false;
      } else {
        notice(message, 0);
      }
      console.error('无法打开本地选片', error);
    }
  }

  client.subscribe(state => { void sync(state); });
  async function start() {
    const prior = client.getState();
    client.followHelper?.(link.origin);
    if (link.origin) await client.autoConnect({candidates: [link.origin]});
    else if (prior.fromFragment && prior.token) await client.connect();
    else if (client.hasPreviousConnection()) await client.autoConnect({candidates: [prior.origin]});
    else if (link.recordingId || prior.fromFragment) await client.autoConnect();
  }
  return {start, get active() { return Boolean(connection); }};
}
