const STORAGE_KEY = "review-room.rate-control";
const BYTES_PER_MB = 1024 * 1024;
const MIN_MBPS = 0.25;
const MAX_MBPS = 200;

export const DEFAULT_RATE_CONTROL = Object.freeze({
  downloadRateMBps: 0,
  pauseAutoDownload: false,
  uploadRateMBps: 0,
  pauseUpload: false,
});

export function normalizeRateMBps(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(Math.min(MAX_MBPS, Math.max(MIN_MBPS, n)) * 100) / 100;
}

export function rateMBpsToBytesPerSec(mbps) {
  const clean = normalizeRateMBps(mbps);
  return clean > 0 ? Math.round(clean * BYTES_PER_MB) : 0;
}

export function loadRateControl(storage = globalThis.localStorage) {
  try {
    const raw = storage?.getItem(STORAGE_KEY);
    if (!raw) return {...DEFAULT_RATE_CONTROL};
    const parsed = JSON.parse(raw);
    return {
      downloadRateMBps: normalizeRateMBps(parsed?.downloadRateMBps),
      pauseAutoDownload: Boolean(parsed?.pauseAutoDownload),
      uploadRateMBps: normalizeRateMBps(parsed?.uploadRateMBps),
      pauseUpload: Boolean(parsed?.pauseUpload),
    };
  } catch {
    return {...DEFAULT_RATE_CONTROL};
  }
}

export function saveRateControl(state, storage = globalThis.localStorage) {
  const clean = {
    downloadRateMBps: normalizeRateMBps(state?.downloadRateMBps),
    pauseAutoDownload: Boolean(state?.pauseAutoDownload),
    uploadRateMBps: normalizeRateMBps(state?.uploadRateMBps),
    pauseUpload: Boolean(state?.pauseUpload),
  };
  try {
    storage?.setItem(STORAGE_KEY, JSON.stringify(clean));
  } catch {}
  return clean;
}

export function rateControlBadge(state) {
  const parts = [];
  if (state.pauseAutoDownload) parts.push("暂停自动下载");
  else if (state.downloadRateMBps > 0) parts.push(`↓${state.downloadRateMBps}MB/s`);
  if (state.pauseUpload) parts.push("暂停上传");
  else if (state.uploadRateMBps > 0) parts.push(`↑${state.uploadRateMBps}MB/s`);
  return parts.join(" · ");
}

const PRESETS = new Set(["0", "2", "5", "10"]);

export function mountRateControl(onChange) {
  let state = loadRateControl();
  let dlEditing = false, ulEditing = false;
  const dlSelect = document.getElementById("downloadRatePreset");
  const dlCustom = document.getElementById("downloadRateCustom");
  const dlPause = document.getElementById("pauseAutoDownload");
  const ulSelect = document.getElementById("uploadRatePreset");
  const ulCustom = document.getElementById("uploadRateCustom");
  const ulPause = document.getElementById("pauseUpload");
  const badge = document.getElementById("rateControlBadge");

  function syncUI() {
    if (dlSelect) {
      const key = String(state.downloadRateMBps);
      dlSelect.value = !dlEditing && PRESETS.has(key) ? key : "custom";
      if (dlCustom) {
        dlCustom.hidden = dlSelect.value !== "custom";
        if (!dlCustom.hidden) dlCustom.value = String(state.downloadRateMBps || 2);
      }
    }
    if (dlPause) dlPause.checked = state.pauseAutoDownload;
    if (ulSelect) {
      const key = String(state.uploadRateMBps);
      ulSelect.value = !ulEditing && PRESETS.has(key) ? key : "custom";
      if (ulCustom) {
        ulCustom.hidden = ulSelect.value !== "custom";
        if (!ulCustom.hidden) ulCustom.value = String(state.uploadRateMBps || 2);
      }
    }
    if (ulPause) ulPause.checked = state.pauseUpload;
    if (badge) {
      const label = rateControlBadge(state);
      badge.textContent = label;
      badge.hidden = !label;
    }
  }

  function update(patch) {
    state = saveRateControl({...state, ...patch});
    syncUI();
    onChange(state);
  }

  if (dlSelect) {
    dlSelect.onchange = () => {
      dlEditing = dlSelect.value === "custom";
      if (dlEditing) {
        if (dlCustom) {
          dlCustom.hidden = false;
          const next = normalizeRateMBps(dlCustom.value || 2) || 2;
          dlCustom.value = String(next);
          update({downloadRateMBps: next});
          dlCustom.focus();
        }
      } else {
        update({downloadRateMBps: Number(dlSelect.value)});
      }
    };
  }
  if (dlCustom) {
    dlCustom.onchange = () => update({downloadRateMBps: normalizeRateMBps(dlCustom.value)});
  }
  if (dlPause) {
    dlPause.onchange = () => update({pauseAutoDownload: dlPause.checked});
  }
  if (ulSelect) {
    ulSelect.onchange = () => {
      ulEditing = ulSelect.value === "custom";
      if (ulEditing) {
        if (ulCustom) {
          ulCustom.hidden = false;
          const next = normalizeRateMBps(ulCustom.value || 2) || 2;
          ulCustom.value = String(next);
          update({uploadRateMBps: next});
          ulCustom.focus();
        }
      } else {
        update({uploadRateMBps: Number(ulSelect.value)});
      }
    };
  }
  if (ulCustom) {
    ulCustom.onchange = () => update({uploadRateMBps: normalizeRateMBps(ulCustom.value)});
  }
  if (ulPause) {
    ulPause.onchange = () => update({pauseUpload: ulPause.checked});
  }

  syncUI();
  return {
    get state() { return state; },
    get downloadBytesPerSec() { return rateMBpsToBytesPerSec(state.downloadRateMBps); },
    get uploadBytesPerSec() { return rateMBpsToBytesPerSec(state.uploadRateMBps); },
    update,
  };
}
