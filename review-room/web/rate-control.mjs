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

function normalizeRateControl(state) {
  return {
    downloadRateMBps: normalizeRateMBps(state?.downloadRateMBps),
    pauseAutoDownload: Boolean(state?.pauseAutoDownload),
    uploadRateMBps: normalizeRateMBps(state?.uploadRateMBps),
    pauseUpload: Boolean(state?.pauseUpload),
  };
}

export function loadRateControl(storage = globalThis.localStorage) {
  try {
    const raw = storage?.getItem(STORAGE_KEY);
    if (raw) return normalizeRateControl(JSON.parse(raw));
  } catch {}
  return {...DEFAULT_RATE_CONTROL};
}

export function saveRateControl(state, storage = globalThis.localStorage) {
  const clean = normalizeRateControl(state);
  try {
    storage?.setItem(STORAGE_KEY, JSON.stringify(clean));
  } catch {}
  return clean;
}

const DIRECTIONS = [
  {direction: "download", name: "自动下载", arrow: "↓", rateKey: "downloadRateMBps", pauseKey: "pauseAutoDownload"},
  {direction: "upload", name: "上传", arrow: "↑", rateKey: "uploadRateMBps", pauseKey: "pauseUpload"},
];

export function rateControlBadge(state) {
  const parts = [];
  for (const {name, arrow, rateKey, pauseKey} of DIRECTIONS) {
    if (state[pauseKey]) parts.push("暂停" + name);
    else if (state[rateKey] > 0) parts.push(arrow + state[rateKey] + "MB/s");
  }
  return parts.join(" · ");
}

export function mountRateControl(onChange) {
  let state = loadRateControl();
  const badge = document.getElementById("rateControlBadge");
  const rows = DIRECTIONS.map(({direction, name, rateKey, pauseKey}) => {
    const select = document.getElementById(direction + "RatePreset");
    const custom = document.getElementById(direction + "RateCustom");
    const pause = document.getElementById(pauseKey);
    const status = document.getElementById(direction + "Status");
    let editing = false;

    pause.onclick = () => update({[pauseKey]: !state[pauseKey]});
    select.onchange = () => {
      editing = select.value === "custom";
      update({[rateKey]: editing ? state[rateKey] || 2 : select.value});
      if (editing) custom.focus();
    };
    custom.onchange = () => {
      editing = custom.valueAsNumber > 0;
      update({[rateKey]: custom.value});
    };

    return () => {
      const paused = state[pauseKey], rate = state[rateKey];
      const action = paused ? "恢复" : "暂停";
      const text = (paused ? "已暂停" : "已开启") + (rate ? " · 限速 " + rate + " MB/s" : "");
      if (status.textContent !== text) status.textContent = text;
      status.dataset.paused = String(paused);
      pause.textContent = action;
      pause.setAttribute("aria-label", action + name);
      select.value = editing ? "custom" : String(rate);
      if (!select.value) select.value = "custom";
      custom.hidden = select.value !== "custom";
      if (!custom.hidden) custom.value = String(rate);
    };
  });

  function syncUI() {
    for (const render of rows) render();
    const label = rateControlBadge(state);
    badge.textContent = label;
    badge.hidden = !label;
  }

  function update(patch) {
    state = saveRateControl({...state, ...patch});
    syncUI();
    onChange(state);
  }

  syncUI();
  return {
    get state() { return state; },
    get downloadBytesPerSec() { return rateMBpsToBytesPerSec(state.downloadRateMBps); },
    get uploadBytesPerSec() { return rateMBpsToBytesPerSec(state.uploadRateMBps); },
    update,
  };
}
