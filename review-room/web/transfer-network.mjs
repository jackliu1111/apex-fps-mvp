import {formatBytes} from "./clip-status.mjs";

const byId = id => document.getElementById(id);
const labels = {direct: "P2P 直连", relay: "服务器中转", connecting: "正在连接"};
const windowMs = 3000;

// Count application payload only. A single HTTP upload may feed several
// receivers, so relay bytes belong to the server, not to each teammate.
export function createTrafficMeter(now = () => performance.now()) {
  const started = now();
  const observations = [];
  function prune(time) {
    while (observations.length && observations[0].at <= time - windowMs) observations.shift();
  }
  return {
    record({direction, bytes, memberId = ""}) {
      if (!(bytes > 0)) return;
      const time = now();
      prune(time);
      let bucket = observations.at(-1);
      if (!bucket || time - bucket.at >= 100) {
        bucket = {at: time, peers: new Map()};
        observations.push(bucket);
      }
      if (!bucket.peers.has(memberId)) bucket.peers.set(memberId, {upload: 0, download: 0});
      bucket.peers.get(memberId)[direction] += bytes;
    },
    read(memberId, helperUpload = 0) {
      let upload = 0, download = 0;
      const time = now();
      prune(time);
      for (const bucket of observations) {
        for (const [id, bytes] of bucket.peers) {
          if (memberId !== undefined && id !== memberId) continue;
          upload += bytes.upload;
          download += bytes.download;
        }
      }
      const seconds = Math.max(0.25, Math.min(windowMs, time - started) / 1000);
      const relay = memberId ? 0 : helperUpload;
      return {upload: upload / seconds + relay, download: download / seconds};
    },
  };
}

export function downloadRoute(clip, self, status) {
  if (!clip.preferDirect || clip.uploader === self || (!clip.hasSource && clip.ready.some(Boolean))) {
    return "relay";
  }
  // The clip registration response can precede the uploader's source
  // announcement. Never request a file before the owning tab attaches it.
  if (!clip.hasSource) return "connecting";
  return status(clip.uploader);
}

export function downloadFocus(state, plans, progress, receiving = "") {
  // A lease only controls relay requests. A direct peer can still fill its
  // next useful gap while another room is using the server.
  const eligible = new Set();
  for (const {id, route, ready} of plans) {
    const local = progress.get(id);
    if (local?.progress === 1 || (local?.deferred && id !== state.activeClip)) continue;
    // The relay may reserve the download lane before the first PUT finishes.
    // There is no useful HTTP work until at least one chunk is available.
    if (route === "direct" || (route === "relay" && id === state.downloadFocus &&
        (!ready || ready.some(Boolean)))) eligible.add(id);
  }
  if (eligible.has(state.activeClip)) return state.activeClip;
  // Keep the first in-flight batch until a durable boundary. Playback,
  // loss of a route and eviction always take precedence.
  if (eligible.has(receiving)) return receiving;
  return state.preloadOrder?.find(id => eligible.has(id)) ||
    (eligible.has(state.downloadFocus) ? state.downloadFocus : eligible.values().next().value || "");
}

function speedText({upload, download}) {
  return "↑ " + formatBytes(upload) + "/s   ↓ " + formatBytes(download) + "/s";
}

function setText(node, value) {
  if (node.textContent !== value) node.textContent = value;
}

// Build a fresh allowlist. Never serialize members, session, RTCStats or ICE.
export function diagnosis(stats, now = Date.now()) {
  const number = n => Number.isFinite(n) ? Math.round(n) : "未知";
  const age = at => at ? number((now - at) / 1000) + " 秒前" : "未知";
  const connection = globalThis.navigator?.connection?.effectiveType;
  const type = ["slow-2g", "2g", "3g", "4g"].includes(connection) ? connection : "未知";
  return ["网络估计 " + type, ...stats.map((s, i) => [
    "队友 " + (i+1) + " · " + labels[s.mode] + " · 重试 " + number(s.generation || 0) + " 次",
    "候选 " + (/^(host|srflx|prflx) \/ (host|srflx|prflx)$/.test(s.path) ? s.path : "未知") +
      " · P2P RTT " + number(s.rtt) + " ms · 缓冲 " + number(s.buffered) + " B",
    "排队 " + number(s.queueMs) + " ms · 读取 " + number(s.readMs) + " ms · 等待发送 " + number(s.backpressureMs) + " ms",
    "首包 " + number(s.firstByteMs) + " ms · 发送 " + number(s.sent) + " B · 接收 " + number(s.received) + " B",
    "上次发送 " + age(s.lastSend) + " · 上次接收 " + age(s.lastReceive),
    "最近回退 " + (["建连超时","队友已回退","通道或协商异常","接收停滞 8 秒","分片进展过慢",
      "网络断开 8 秒","网络连接失败","分享者暂时无法读取原文件","分片长度异常"].includes(s.reason) ? s.reason : "无"),
  ].join("\n"))].join("\n\n");
}

export function mountNetwork({memberId, memberRows, status, setMode, details, retry, sample, localTiming, helperRate}) {
  const button = byId("network"), dialog = byId("networkDialog");
  const connection = byId("connectionDetails");
  const checkbox = byId("useDirect");
  setText(byId("relayHost"), "中转地址 · " + location.host);
  const alert = byId("routeAlert");
  let traffic = createTrafficMeter(), peers = [], timer;
  const copy = byId("copyDiagnostic");
  button.onclick = () => {
    for (const section of dialog.querySelectorAll("details[open]")) section.open = false;
    setText(copy, "复制诊断信息");
    dialog.showModal();
  };
  connection.ontoggle = render;
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(byId("diagnosticText").textContent);
      setText(copy, "已复制");
    } catch { setText(copy, "请选中上方文字复制"); }
  };
  checkbox.onchange = () => setMode(checkbox.checked);

  function render() {
    const helperUpload = timer ? helperRate?.() : 0;
    setText(byId("transferSpeed"), speedText(traffic.read(undefined, helperUpload)));
    if (!dialog.open || !connection.open) return;
    sample();
    const stats = peers.map(({id, mode}) => ({mode, ...details(id)}));
    const ms = n => Number.isFinite(n) ? Math.round(n) + " ms" : "未知";
    const timing = localTiming();
    const local = timing ? "本机写入（含等流） " + ms(timing.writeMs) + " · 文件可读 " + ms(timing.fileMs) +
      " · 解码 " + ms(timing.decodeMs) + "\n" : "";
    setText(byId("diagnosticText"), local + diagnosis(stats));
    setText(byId("relaySpeed"), speedText(traffic.read("", helperUpload)));
    for (const {speed, id, mode} of peers) {
      const d = details(id);
      const rtt = d.rtt == null ? "未知" : d.rtt + " ms";
      setText(speed, [mode === "direct" ? speedText(traffic.read(id)) + " · P2P RTT " + rtt : "",
        d.reason && "上次回退 · " + d.reason].filter(Boolean).join("\n"));
    }
  }

  let signature;
  return {
    record: sample => traffic.record(sample),
    update(state, enabled) {
      checkbox.checked = enabled;
      const users = state.members.filter(m => m.online && m.id !== memberId);
      const clip = state.clips.find(c => c.id === state.activeClip);
      const current = users.map(({id, name}) => ({
        id, name, mode: status(id), retrying: details(id).retrying, canRetry: details(id).canRetry,
      }));
      const attention = current.filter(p => p.canRetry || p.retrying);
      alert.hidden = !attention.length;
      setText(alert, attention.length ? attention.length + " 人中转" : "");
      for (const {id, mode, retrying, canRetry} of current) {
        const entry = memberRows.get(id);
        if (!entry) continue;
        setText(entry.route, retrying ? "中转中，正在重试直连" : labels[mode]);
        entry.retry.hidden = !canRetry;
        entry.retry.onclick = canRetry ? () => retry(id) : null;
      }
      const channels = new Set(current.map(p => p.mode));
      // A relay-only clip stays relay-only even if P2P is enabled afterwards.
      let label = !enabled ? labels.relay : !users.length ? "等待队友" :
        channels.size === 1 ? labels[current[0].mode] :
        channels.has("connecting") ? "正在连接" : "直连 + 中转";
      if (clip && (!clip.preferDirect || (!clip.hasSource && clip.ready.every(Boolean)))) label = labels.relay;
      else if (clip?.uploader !== memberId && clip?.hasSource) label = labels[status(clip.uploader)];
      const activeMode = label;
      if (channels.size > 1) {
        const count = mode => current.filter(p => p.mode === mode).length;
        label += " · " + ["direct", "relay", "connecting"].filter(count).map(mode =>
          ({direct:"直连", relay:"中转", connecting:"连接中"})[mode] + " " + count(mode) + " 人").join(" / ");
      }
      setText(byId("networkMode"), label);
      button.dataset.mode = activeMode === labels.direct ? "direct" : activeMode === labels.relay ? "relay" : "";
      const key = JSON.stringify(current);
      if (signature !== key) {
        signature = key;
        peers = current.map(({id, name, mode, retrying, canRetry}) => {
          const row = document.createElement("li");
          const user = document.createElement("strong"), route = document.createElement("span");
          const speed = document.createElement("small");
          user.textContent = name;
          route.textContent = retrying ? "中转中，正在重试直连" : labels[mode];
          row.append(user, route, speed);
          if (canRetry) {
            const action = document.createElement("button");
            action.textContent = "重新尝试直连";
            action.onclick = () => retry(id);
            row.append(action);
          }
          return {id, row, speed, mode};
        });
        byId("peerRoutes").replaceChildren(...peers.map(p => p.row));
        byId("noPeers").hidden = !!peers.length;
      }
      timer ??= setInterval(render, 400);
      render();
    },
    stop() {
      clearInterval(timer);
      timer = undefined;
      traffic = createTrafficMeter();
      peers = [];
      alert.hidden = true;
      for (const entry of memberRows.values()) {
        setText(entry.route, "");
        entry.retry.hidden = true;
        entry.retry.onclick = null;
      }
      signature = undefined;
      byId("peerRoutes").replaceChildren();
      byId("noPeers").hidden = false;
      setText(byId("networkMode"), "已断开");
      render();
    },
    close() {
      this.stop();
      button.onclick = checkbox.onchange = copy.onclick = connection.ontoggle = null;
      setText(byId("diagnosticText"), "");
    },
  };
}
