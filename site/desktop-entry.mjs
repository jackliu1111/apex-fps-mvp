import {createNotice} from './ui-feedback.mjs';
import {normalizeHelperOrigin} from './local-helper-client.mjs';
import {normalizeRoomId} from './review-room-links.mjs';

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
  action(folder, () => client.pickDirectory('watch'));
  action(folderChange, () => client.pickDirectory('watch'));
  action(folderToggle, async () => {
    if (!Number.isSafeInteger(watchRevision) || watchRevision < 1) return;
    const nextPause = !folderPaused;
    await (nextPause ? client.recordings.pause(watchRevision) : client.recordings.resume(watchRevision));
    notice(nextPause ? '已暂停监听录像目录' : '已继续监听录像目录');
  });
  action($('desktop-manage'), () => $('local-helper-toggle').click());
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
    folderPaused = Boolean(snapshot.paused);
    folder.textContent = snapshot.folder || '选择监听目录';
    folder.dataset.state = snapshot.paused ? 'paused' : snapshot.enabled ? 'active' : 'unset';
    folder.title = snapshot.paused ? '监听已暂停，点击可更换录像监听目录' : enabled ? '当前监听目录，点击可更换' : '选择录像监听目录';
    if (folderToggle) {
      folderToggle.hidden = !enabled;
      folderToggle.disabled = !watchRevision;
      folderToggle.textContent = folderPaused ? '继续' : '暂停';
      folderToggle.title = folderPaused ? '继续监听录像目录' : '暂停监听录像目录';
      folderToggle.setAttribute('aria-label', folderToggle.title);
      folderToggle.setAttribute('aria-pressed', String(folderPaused));
    }
    if (folderChange) {
      folderChange.hidden = !enabled;
      folderChange.title = '更换录像监听目录';
      folderChange.setAttribute('aria-label', '更换录像监听目录');
    }
  }

  function close(resumeBrowser = true) {
    ++generation;
    const wasOpened = opened;
    opened = false;
    watchRevision = null;
    folderPaused = false;
    if (folderToggle) folderToggle.hidden = true;
    if (folderChange) folderChange.hidden = true;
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
