// DOM-free coordinator wiring the pure-audio Live Monitor engine (#58) and
// Watch-Folder Auto-Intake / Master Conform service (#60) into the split-pane
// Local Clipping Workspace (#64/#65), with clean hook slots for #62 restore & alerts.

import {
  createLiveMonitorEngine,
  LIVE_MONITOR_STATES,
  AUDIO_SOURCE_KINDS,
} from './live-monitor-engine.mjs';
import {
  createAutoIntakeService,
  AUTO_INTAKE_STATES,
  INTAKE_EVENT_KINDS,
} from './auto-intake-service.mjs';
import { extractBasename } from './recording-library-projection.mjs';
import { dispatchReviewPrimaryAction } from './split-workspace-controller.mjs';
import { identifyFile } from './media-identity.mjs';
import { readBoolPref, writeBoolPref } from './pref-storage.mjs';
import { restorePersistedWatchDirectory as restorePersistedWatchDir } from './watch-dir-store.mjs';

export const AUTO_ANALYZE_UNCOVERED_KEY = 'apex_local_cut_auto_analyze_uncovered';

export function mapLiveEngineStatus(engineStatus) {
  if (engineStatus === LIVE_MONITOR_STATES.IDLE || !engineStatus) return 'off';
  if (
    engineStatus === LIVE_MONITOR_STATES.STARTING
    || engineStatus === LIVE_MONITOR_STATES.LISTENING
    || engineStatus === LIVE_MONITOR_STATES.PAUSED_LOOPBACK
    || engineStatus === LIVE_MONITOR_STATES.DISCONNECTED
    || engineStatus === LIVE_MONITOR_STATES.ERROR
  ) {
    return engineStatus;
  }
  return 'off';
}

export function isUnmutedPlayback(playerState) {
  return Boolean(
    playerState
    && playerState.playing
    && !playerState.muted
    && Number(playerState.volume) > 0,
  );
}

export function createWorkspaceEngineBridge({
  MB,
  queue,
  uxController = null,
  identified = null,
  identify = identifyFile,
  liveMonitor: providedLiveMonitor = null,
  autoIntake: providedAutoIntake = null,
  liveMonitorOptions = {},
  autoIntakeOptions = {},
  watchDirStore = null,
  storage,
  heartbeatPollIntervalMs = autoIntakeOptions.pollIntervalMs ?? 2000,
  now = () => Date.now(),
  isSecureContext = () => Boolean(globalThis.window?.isSecureContext ?? globalThis.isSecureContext),
  showDirectoryPicker = null,
  getActiveSourceId = () => null,
  isLibraryEmpty = () => true,
  translate = null,
  onStateChange = () => {},
  onIntake = () => {},
  onWatchDirectoryChange = () => {},
  onNotice = () => {},
  onError = () => {},
} = {}) {
  const ownsLiveMonitor = !providedLiveMonitor;
  const ownsAutoIntake = !providedAutoIntake;
  const subscribers = new Set();
  const pendingIntakeIds = new Set();
  const intakeWasEmptyById = new Map();

  let disposed = false;
  let autoAnalyzeUncovered = autoIntakeOptions.autoAnalyzeUncovered !== undefined
    ? Boolean(autoIntakeOptions.autoAnalyzeUncovered)
    : readBoolPref(AUTO_ANALYZE_UNCOVERED_KEY, storage);

  // A new browser session invalidates work started before a desktop takeover.
  // Keep the last confirmed browser handle even when IndexedDB is unavailable.
  let browserSession = {};
  let browserHandle = null;
  let watchDirHandle = null;
  let watchDirRestorePending = false;
  let watchDirName = null;
  let watchDirError = null;
  let watchDirStatusOverride = null; // 'needs-permission' | 'error' | null

  let lastLiveStatus = 'off';
  let lastSilenceWarning = false;
  let lastEnvelopeEpochMs = 0;
  let lastEnvelopeBucketCount = 0;
  let lastHeartbeatPollMs = 0;

  const msg = (key, fallback, params = {}) => {
    if (typeof translate === 'function') return translate(key, params);
    let out = fallback;
    for (const [k, v] of Object.entries(params)) {
      out = out.replaceAll(`{${k}}`, v !== undefined && v !== null ? String(v) : '');
    }
    return out;
  };

  const liveMonitor = providedLiveMonitor || createLiveMonitorEngine({
    now,
    ...liveMonitorOptions,
  });

  function clearPendingIntakes() {
    for (const id of pendingIntakeIds) {
      if (!queue?.records?.some((rec) => rec.sourceId === id)) {
        uxController?.clearRecordingNew?.(id);
      }
    }
    pendingIntakeIds.clear();
    intakeWasEmptyById.clear();
  }

  const autoIntake = providedAutoIntake || createAutoIntakeService({
    MB,
    queue,
    liveMonitor,
    identify,
    now,
    ...autoIntakeOptions,
    autoAnalyzeUncovered,
    async beforeImport(file, identity) {
      if (identified && file && identity) identified.set(file, identity);
      if (identity?.id) {
        const wasEmpty = Boolean(isLibraryEmpty());
        intakeWasEmptyById.set(identity.id, wasEmpty);
        pendingIntakeIds.add(identity.id);
        if (!wasEmpty) {
          uxController?.markRecordingNew?.(identity.id, { activeSourceId: getActiveSourceId() });
        }
      }
      if (typeof autoIntakeOptions.beforeImport === 'function') {
        await autoIntakeOptions.beforeImport(file, identity);
      }
    },
    onIntake(event) {
      const sourceId = event?.sourceId || null;
      const wasEmpty = sourceId ? Boolean(intakeWasEmptyById.get(sourceId)) : false;
      if (sourceId) {
        pendingIntakeIds.delete(sourceId);
        intakeWasEmptyById.delete(sourceId);
        if (!wasEmpty && sourceId !== getActiveSourceId()) {
          uxController?.markRecordingNew?.(sourceId, { activeSourceId: getActiveSourceId() });
        }
      }
      const basename = extractBasename(event?.name || event?.file?.name || '');
      if (event?.kind === INTAKE_EVENT_KINDS.CONFORMED_EXACT) {
        onNotice(msg('note_intake_exact', `Auto-ingested & ready: ${basename}`, { name: basename }), 'info');
      } else if (event?.kind === INTAKE_EVENT_KINDS.CONFORMED_COARSE) {
        onNotice(msg('note_intake_coarse', `Auto-ingested (coarse alignment): ${basename}`, { name: basename }), 'info');
      } else if (event?.kind === INTAKE_EVENT_KINDS.QUEUED_OFFLINE) {
        onNotice(msg('note_intake_queued_offline', `Auto-ingested & queued for analysis: ${basename}`, { name: basename }), 'info');
      } else if (event?.kind === INTAKE_EVENT_KINDS.UNANALYZED) {
        onNotice(msg('note_intake_unanalyzed', `Auto-ingested (unanalyzed): ${basename}`, { name: basename }), 'info');
      }
      emit();
      onIntake({ ...event, wasEmpty });
      if (typeof autoIntakeOptions.onIntake === 'function') {
        autoIntakeOptions.onIntake(event);
      }
    },
    onError(err) {
      clearPendingIntakes();
      watchDirError = err?.message || String(err);
      onError(err);
      emit();
      if (typeof autoIntakeOptions.onError === 'function') {
        autoIntakeOptions.onError(err);
      }
    },
  });

  function resolvePicker() {
    if (typeof showDirectoryPicker === 'function') return showDirectoryPicker;
    if (typeof globalThis.window?.showDirectoryPicker === 'function') {
      return (...args) => globalThis.window.showDirectoryPicker(...args);
    }
    return null;
  }

  function buildLiveState() {
    const raw = liveMonitor.getState();
    const status = mapLiveEngineStatus(raw.status);
    const active = status === 'listening' || status === 'paused-loopback' || status === 'starting';
    const watchActive = Boolean(autoIntake.getState().watching);
    return Object.freeze({
      status,
      active,
      canToggle: active || watchActive,
      requiresWatchDir: !watchActive,
      sourceKind: raw.sourceKind || AUDIO_SOURCE_KINDS.SYSTEM,
      audioLabel: raw.audioLabel || null,
      gateActive: Boolean(raw.gateActive),
      gateReason: raw.gateReason || null,
      silentSeconds: Number(raw.silentSeconds) || 0,
      silenceWarning: Boolean(raw.silenceWarning),
      disconnectReason: raw.disconnectReason || null,
      error: raw.error || null,
      modelStatus: raw.modelStatus || null,
      inferenceCount: Number(raw.inferenceCount) || 0,
      historyDurationSec: Number(raw.historyDurationSec) || 0,
    });
  }

  function buildWatchDirState() {
    const raw = autoIntake.getState();
    const activeBasename = extractBasename(raw.directoryName || '');
    const name = activeBasename || watchDirName || null;
    let status = 'unset';
    if (raw.watching && name) {
      status = 'watching';
    } else if (watchDirRestorePending && name) {
      status = 'needs-permission';
    } else if (watchDirStatusOverride === 'error' || raw.status === AUTO_INTAKE_STATES.ERROR) {
      status = 'error';
    }
    return Object.freeze({
      status,
      name,
      watching: Boolean(raw.watching),
      needsRestore: status === 'needs-permission',
      canChoose: true,
      autoAnalyzeUncovered: Boolean(raw.autoAnalyzeUncovered ?? autoAnalyzeUncovered),
      error: watchDirError || raw.error || null,
      processingCount: Number(raw.processingCount) || 0,
      intakeCount: Number(raw.intakeCount) || 0,
      lastIntake: raw.lastIntake || null,
    });
  }

  function snapshot() {
    return Object.freeze({
      liveMonitor: buildLiveState(),
      watchDirectory: buildWatchDirState(),
    });
  }

  function emit() {
    if (disposed) return;
    const next = snapshot();
    onStateChange(next);
    for (const listener of [...subscribers]) listener(next);
  }

  const unsubLive = liveMonitor.subscribe((raw) => {
    const mapped = mapLiveEngineStatus(raw.status);
    if (mapped === 'disconnected' && lastLiveStatus !== 'disconnected') {
      onNotice(raw.disconnectReason || msg('note_live_disconnected', 'Audio stream disconnected; Live Audio Analysis stopped.'), 'error');
    } else if (mapped === 'error' && lastLiveStatus !== 'error' && raw.error) {
      onNotice(raw.error, 'error');
    } else if (raw.silenceWarning && !lastSilenceWarning && mapped === 'listening') {
      onNotice(msg('note_live_silence_warning', 'No game audio detected for 10+ seconds. Check shared system audio.'), 'info');
    }
    const latestEpochMs = Number(raw.latestEpochMs) || 0;
    const bucketCount = Number(raw.envelopeBucketCount) || 0;
    const hasAudioHistory = raw.envelopeBucketCount === undefined ? latestEpochMs > 0 : bucketCount > 0;
    const envelopeAdvanced = hasAudioHistory && (
      latestEpochMs > lastEnvelopeEpochMs
      || bucketCount > lastEnvelopeBucketCount
    );
    lastEnvelopeEpochMs = latestEpochMs;
    lastEnvelopeBucketCount = bucketCount;
    lastLiveStatus = mapped;
    lastSilenceWarning = Boolean(raw.silenceWarning);
    emit();

    // AudioWorklet runs on the unthrottled audio thread, so envelope frames provide a
    // reliable background heartbeat for watch-directory polling when Chrome throttles setInterval.
    if (
      envelopeAdvanced
      && Number.isFinite(heartbeatPollIntervalMs)
      && heartbeatPollIntervalMs > 0
      && (mapped === 'listening' || mapped === 'paused-loopback')
      && autoIntake.getState().watching
    ) {
      const currentMs = now();
      if (lastHeartbeatPollMs === 0) {
        lastHeartbeatPollMs = currentMs;
      } else if (currentMs - lastHeartbeatPollMs >= heartbeatPollIntervalMs) {
        lastHeartbeatPollMs = currentMs;
        void autoIntake.pollNow().catch(() => {});
      }
    }
  });

  let cascadeStopPromise = null;
  function cascadeStopLiveIfActive() {
    if (disposed) return;
    if (buildLiveState().active && !cascadeStopPromise) {
      cascadeStopPromise = stopLiveMonitor()
        .catch(() => {})
        .finally(() => { cascadeStopPromise = null; });
    }
  }

  const unsubIntake = autoIntake.subscribe((raw) => {
    if (raw.watching) {
      if (lastHeartbeatPollMs === 0) lastHeartbeatPollMs = now();
      watchDirRestorePending = false;
      watchDirStatusOverride = null;
      watchDirError = raw.error || null;
      const base = extractBasename(raw.directoryName || '');
      if (base) watchDirName = base;
    } else {
      lastHeartbeatPollMs = 0;
      if (raw.status === AUTO_INTAKE_STATES.NEEDS_PERMISSION && watchDirHandle) {
        watchDirName = watchDirName || extractBasename(watchDirHandle?.name || '') || null;
        watchDirRestorePending = Boolean(watchDirName);
        watchDirStatusOverride = watchDirRestorePending ? AUTO_INTAKE_STATES.NEEDS_PERMISSION : null;
      }
      cascadeStopLiveIfActive();
    }
    emit();
  });

  async function startLiveMonitor() {
    if (disposed) return snapshot().liveMonitor;
    if (!autoIntake.getState().watching) {
      throw new Error(msg('err_live_requires_watch_dir', 'Choose or restore a Watch Folder before starting Live Audio Analysis.'));
    }
    await liveMonitor.start({ sourceKind: AUDIO_SOURCE_KINDS.SYSTEM });
    emit();
    return snapshot().liveMonitor;
  }

  async function stopLiveMonitor() {
    if (disposed) return snapshot().liveMonitor;
    await liveMonitor.stop();
    emit();
    return snapshot().liveMonitor;
  }

  async function toggleLiveMonitor() {
    const current = buildLiveState();
    if (current.active) {
      return stopLiveMonitor();
    }
    return startLiveMonitor();
  }

  function setAutoAnalyzeUncovered(enabled) {
    if (disposed) return autoAnalyzeUncovered;
    autoAnalyzeUncovered = Boolean(enabled);
    writeBoolPref(AUTO_ANALYZE_UNCOVERED_KEY, autoAnalyzeUncovered, storage);
    if (typeof autoIntake.setAutoAnalyzeUncovered === 'function') {
      autoIntake.setAutoAnalyzeUncovered(autoAnalyzeUncovered);
    }
    emit();
    return autoAnalyzeUncovered;
  }

  function notifyPlayerState(playerState) {
    if (disposed) return null;
    const unmuted = isUnmutedPlayback(playerState);
    const reason = msg('live_gate_playback_reason', 'Paused during unmuted playback');
    return liveMonitor.setPlaybackGate(unmuted, reason);
  }

  // Explicit selection takes precedence over an unfinished automatic restore.
  function setWatchDirectoryHandle(dirHandle, options) {
    if (browserSession) browserSession = {};
    return startWatchDirectory(dirHandle, options);
  }

  async function startWatchDirectory(dirHandle, { requestPermission = false, persist = true } = {}) {
    const session = browserSession;
    if (!session) return snapshot().watchDirectory;
    if (!dirHandle) {
      return stopWatchingDirectory();
    }
    const base = extractBasename(dirHandle.name || '');
    const isRestoringSameHandle = watchDirRestorePending && watchDirHandle === dirHandle;
    watchDirHandle = dirHandle;
    watchDirName = base || null;
    watchDirError = null;
    watchDirStatusOverride = null;
    try {
      await autoIntake.startWatching(dirHandle, { requestPermission });
      if (session !== browserSession) return snapshot().watchDirectory;
      if (!dirHandle.__isLocalHelper) browserHandle = dirHandle;
      watchDirRestorePending = false;
      watchDirStatusOverride = null;
      watchDirError = null;
      if (persist && !dirHandle.__isLocalHelper && watchDirStore && typeof watchDirStore.save === 'function') {
        await watchDirStore.save(dirHandle);
        if (session !== browserSession) return snapshot().watchDirectory;
      }
      emit();
      onWatchDirectoryChange({ handle: dirHandle, state: snapshot().watchDirectory });
      return snapshot().watchDirectory;
    } catch (err) {
      if (session !== browserSession) return snapshot().watchDirectory;
      watchDirError = err?.message || String(err);
      if (!autoIntake.getState().watching) {
        if (isRestoringSameHandle) {
          watchDirRestorePending = true;
          watchDirStatusOverride = 'needs-permission';
        } else {
          watchDirRestorePending = false;
          watchDirStatusOverride = 'error';
        }
      }
      emit();
      throw err;
    }
  }

  function setWatchDirectoryRestoreNeeded(dirHandle, nameOverride = null) {
    if (!browserSession) return snapshot().watchDirectory;
    watchDirHandle = dirHandle || null;
    if (!dirHandle?.__isLocalHelper) browserHandle = watchDirHandle;
    watchDirName = extractBasename(nameOverride || dirHandle?.name || '') || null;
    watchDirRestorePending = Boolean(watchDirName);
    watchDirStatusOverride = watchDirRestorePending ? 'needs-permission' : null;
    watchDirError = null;
    if (autoIntake.getState().watching) {
      autoIntake.stopWatching();
    }
    cascadeStopLiveIfActive();
    emit();
    return snapshot().watchDirectory;
  }

  async function restoreWatchDirectory() {
    if (!browserSession) return snapshot().watchDirectory;
    const handle = watchDirHandle;
    if (!handle) return chooseWatchDirectory();
    try {
      return await setWatchDirectoryHandle(handle, { requestPermission: true });
    } catch (err) {
      if (handle === watchDirHandle && err?.name === 'NotFoundError') {
        browserHandle = null;
        detachWatchDirectory();
        await watchDirStore?.clear?.();
      }
      throw err;
    }
  }

  async function chooseWatchDirectory() {
    const session = browserSession;
    if (!session) return null;
    if (!isSecureContext()) {
      const err = new Error(msg('err_watch_dir_secure', 'Choosing a Watch Folder requires HTTPS or localhost.'));
      watchDirError = err.message;
      if (!autoIntake.getState().watching) watchDirStatusOverride = 'error';
      emit();
      throw err;
    }
    const picker = resolvePicker();
    if (!picker) {
      const err = new Error(msg('err_watch_dir_support', 'This browser does not support folder watching. Use desktop Chrome or Edge.'));
      watchDirError = err.message;
      if (!autoIntake.getState().watching) watchDirStatusOverride = 'error';
      emit();
      throw err;
    }
    let picked;
    try {
      picked = await picker({ id: 'apex-watch-recordings', mode: 'read' });
    } catch (err) {
      if (session !== browserSession) return null;
      if (err?.name === 'AbortError') {
        onNotice(msg('note_watch_dir_aborted', 'Watch Folder selection cancelled.'), 'quiet');
        return null;
      }
      watchDirError = err?.message || String(err);
      if (!autoIntake.getState().watching) watchDirStatusOverride = 'error';
      emit();
      throw err;
    }
    if (!picked || session !== browserSession) return null;
    const state = await setWatchDirectoryHandle(picked, { requestPermission: true });
    if (watchDirHandle !== picked || !state.watching) return null;
    onNotice(msg('note_watch_dir_started', `Watching folder: ${state.name}`, { name: state.name }), 'info');
    return state;
  }

  async function activateWatchDirectory(dirHandle = null, options = {}) {
    if (dirHandle) {
      return setWatchDirectoryHandle(dirHandle, options);
    }
    if (watchDirRestorePending && watchDirHandle) {
      return restoreWatchDirectory();
    }
    return chooseWatchDirectory();
  }

  function detachWatchDirectory() {
    watchDirHandle = null;
    watchDirName = null;
    watchDirRestorePending = false;
    watchDirStatusOverride = null;
    watchDirError = null;
    clearPendingIntakes();
    autoIntake.stopWatching();
    cascadeStopLiveIfActive();
    emit();
    onWatchDirectoryChange({ handle: null, state: snapshot().watchDirectory });
    return snapshot().watchDirectory;
  }

  function stopWatchingDirectory() {
    if (!browserSession) return snapshot().watchDirectory;
    browserSession = {};
    if (!watchDirHandle?.__isLocalHelper) {
      browserHandle = null;
      void watchDirStore?.clear?.();
    }
    return detachWatchDirectory();
  }

  async function suspendForDesktop() {
    if (browserSession) {
      browserSession = null;
      detachWatchDirectory();
    }
    if (cascadeStopPromise) await cascadeStopPromise;
    return snapshot().watchDirectory;
  }

  async function resumeAfterDesktop() {
    if (!disposed && !browserSession) {
      browserSession = {};
      const handle = browserHandle;
      await restorePersistedWatchDirectory(handle ? { load: () => handle } : watchDirStore);
    } else if (browserSession?.restoring) {
      await browserSession.restoring;
    }
    return snapshot().watchDirectory;
  }

  async function pollWatchDirectory() {
    if (!browserSession) return null;
    const result = await autoIntake.pollNow();
    if (cascadeStopPromise) await cascadeStopPromise;
    return result;
  }

  function registerExportedFilename(name) {
    if (disposed || !name) return;
    autoIntake.registerExportedFilename(name);
  }

  async function dispatchPrimaryAction({ item, record, action = null } = {}) {
    return dispatchReviewPrimaryAction({ item, record, queue, autoIntake, action });
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('listener must be a function');
    if (disposed) return () => {};
    subscribers.add(listener);
    return () => { subscribers.delete(listener); };
  }

  async function dispose() {
    if (disposed) return;
    disposed = true;
    browserSession = null;
    unsubLive();
    unsubIntake();
    pendingIntakeIds.clear();
    intakeWasEmptyById.clear();
    subscribers.clear();
    if (ownsAutoIntake) autoIntake.dispose();
    if (ownsLiveMonitor) await liveMonitor.dispose();
  }

  async function restorePersistedWatchDirectory(storeOverride = watchDirStore) {
    const session = browserSession;
    if (!session || !storeOverride) return { outcome: 'empty', handle: null, state: buildWatchDirState() };
    session.restoring ??= restoreForSession(session, storeOverride).finally(() => { session.restoring = null; });
    return session.restoring;
  }

  async function restoreForSession(session, storeOverride) {
    // A late permission reply can also ask to clear a supposedly missing folder.
    // Scope every effect of the store's restore routine to its original session.
    const current = () => session === browserSession;
    const result = await restorePersistedWatchDir({
      store: {
        async load() {
          const handle = await storeOverride.load();
          return current() && !handle?.__isLocalHelper ? handle : null;
        },
        clear: () => current() && storeOverride.clear?.(),
      },
      engineBridge: {
        get watchDirState() { return buildWatchDirState(); },
        activateWatchDirectory: (handle, options) => current() && startWatchDirectory(handle, options),
        setWatchDirectoryRestoreNeeded: handle => current() && setWatchDirectoryRestoreNeeded(handle),
        stopWatchingDirectory: () => current() && stopWatchingDirectory(),
      },
    });
    if (!current()) return { outcome: 'empty', handle: null, state: buildWatchDirState() };
    if (result.outcome === 'restored' && result.state?.name) {
      onNotice(msg('note_watch_dir_restored', `Watch Folder restored automatically: ${result.state.name}`, { name: result.state.name }), 'quiet');
    } else if (result.outcome === 'needs-permission' && result.state?.name) {
      onNotice(msg('note_watch_dir_restore_needed', `Click "Restore Watch" in the top bar to resume watching: ${result.state.name}`, { name: result.state.name }), 'quiet');
    }
    return result;
  }

  const api = {
    liveMonitor,
    autoIntake,
    getState: snapshot,
    get watchDirState() { return buildWatchDirState(); },
    getWatchDirectoryHandle: () => watchDirHandle,
    getPendingIntakeIds: () => [...pendingIntakeIds],
    subscribe,
    startLiveMonitor,
    stopLiveMonitor,
    toggleLiveMonitor,
    setAutoAnalyzeUncovered,
    notifyPlayerState,
    chooseWatchDirectory,
    activateWatchDirectory,
    setWatchDirectoryHandle,
    setWatchDirectoryRestoreNeeded,
    restoreWatchDirectory,
    restorePersistedWatchDirectory,
    suspendForDesktop,
    resumeAfterDesktop,
    stopWatchingDirectory,
    pollWatchDirectory,
    registerExportedFilename,
    dispatchPrimaryAction,
    dispose,
  };
  return api;
}
