// One reliable, ordered channel per pair. Each direction has an independent
// request sequence. A "chunk" header precedes its raw 16 KiB frames, so an
// upload never interleaves two bodies, even during simultaneous downloads.
const LABEL = "apex-review-v1";
const CHUNK = 4 * 1024 * 1024;
const FRAME = 16 * 1024;
const WINDOW = 4;
const BUFFER_LIMIT = 256 * 1024;
const IDLE_MS = 8000;
const DEADLINE_MS = 45000;

// A trickle must not hold a queue indefinitely. Renew each active body
// only after advancing at least one channel window in 45 s.
function bodyBudget(offset, fallback) {
  let last = 0;
  let timer = setTimeout(check, DEADLINE_MS);
  function check() {
    const current = offset();
    if (current - last < BUFFER_LIMIT) return fallback("分片进展过慢");
    last = current;
    timer = setTimeout(check, DEADLINE_MS);
  }
  return () => clearTimeout(timer);
}

const validId = value => Number.isSafeInteger(value) && value > 0;
const validRequest = (clipId, index) => typeof clipId === "string" && clipId.length > 0 && clipId.length <= 128 &&
  Number.isSafeInteger(index) && index >= 0;
const unavailable = () => new Error("直连不可用，改用云中转");

function createTransfers(channel, memberId, {getSource, onBytes, getUploadRate = () => 0, isUploadPaused = () => false}, fallback, metrics) {
  const downloads = new Map(), uploads = new Map();
  let nextId = 0, lastRequest = 0, incoming, closed = false;
  let wake, sending = false, uploadDeadline, lastProgress, idle;
  channel.binaryType = "arraybuffer";
  channel.bufferedAmountLowThreshold = BUFFER_LIMIT / 2;
  channel.onbufferedamountlow = () => wake?.();

  function control(message) {
    if (channel.bufferedAmount > BUFFER_LIMIT * 2) throw unavailable();
    channel.send(JSON.stringify(message));
  }

  function finish(id, error, data) {
    const request = downloads.get(id);
    if (!request) return;
    downloads.delete(id);
    request.stopBudget?.();
    request.signal?.removeEventListener("abort", request.abort);
    if (!downloads.size) clearTimeout(idle);
    if (data === undefined) request.reject(error);
    else request.resolve(data);
  }

  // The idle timer covers the whole ordered stream, including the wait
  // for its first payload. The per-chunk timer only runs on the active body.
  function watch() {
    const remaining = lastProgress + IDLE_MS - Date.now();
    if (remaining <= 0) fallback("接收停滞 8 秒");
    else idle = setTimeout(watch, remaining);
  }

  async function request(clipId, index, signal, progress, maxRate = 0) {
    signal?.throwIfAborted();
    if (closed || downloads.size >= WINDOW || !validRequest(clipId, index)) throw unavailable();
    const id = ++nextId;
    if (!downloads.size) {
      lastProgress = Date.now();
      idle = setTimeout(watch, IDLE_MS);
    }
    return new Promise((resolve, reject) => {
      const abort = () => {
        finish(id, signal.reason);
        if (incoming?.id === id) incoming.body = null;
        try { control({type: "cancel", id}); } catch { fallback(); }
      };
      downloads.set(id, {started: Date.now(), clipId, resolve, reject, signal, abort, progress});
      signal?.addEventListener("abort", abort, {once: true});
      const msg = {type: "get", id, clipId, index};
      if (maxRate > 0) msg.maxRate = Math.round(maxRate);
      try { control(msg); } catch { fallback(); }
    });
  }

  async function upload(job) {
    const {id, clipId, index} = job;
    const {file, chunkSize, size} = getSource(clipId) || {};
    if (!file || !validId(file.size) || (size != null && file.size !== size) ||
        !validId(chunkSize) || chunkSize > CHUNK || index >= Math.ceil(file.size / chunkSize)) {
      control({type: "missing", id});
      return;
    }
    const start = index * chunkSize;
    const length = Math.min(chunkSize, file.size - start);
    const startRead = Date.now();
    metrics.queueMs = startRead - job.queued;
    const body = await file.slice(start, start + length).arrayBuffer();
    metrics.readMs = Date.now() - startRead;
    if (body.byteLength !== length) throw unavailable();
    if (!uploads.has(id)) return;
    if (getSource(clipId)?.file !== file) throw unavailable();
    let paceStart = performance.now(), pacedBytes = 0;
    for (let offset = 0; offset < length; offset += FRAME) {
      while (uploads.has(id) && channel.bufferedAmount >= BUFFER_LIMIT) {
        const before = Date.now();
        await new Promise(resolve => { wake = resolve; });
        metrics.backpressureMs += Date.now() - before;
        wake = null;
        if (uploads.has(id) && getSource(clipId)?.file !== file) throw unavailable();
      }
      if (!uploads.has(id)) return;
      while (isUploadPaused()) {
        if (!uploads.has(id)) return;
        control({type:"paused", id});
        uploadDeadline?.();
        uploadDeadline = bodyBudget(() => job.sent, fallback);
        await new Promise(resolve => setTimeout(resolve, 500));
        paceStart = performance.now();
        pacedBytes = 0;
      }
      if (!uploads.has(id)) return;
      if (offset === 0) control({type: "chunk", id, length});
      const bytes = Math.min(FRAME, length - offset);
      channel.send(new Uint8Array(body, offset, bytes));
      job.sent += bytes;
      metrics.sent += bytes;
      metrics.lastSend = Date.now();
      onBytes({memberId, clipId, direction: "upload", bytes});
      const localCap = Number(getUploadRate?.()) || 0;
      const remoteCap = Number(job.maxRate) || 0;
      const effectiveCap = localCap > 0 && remoteCap > 0 ? Math.min(localCap, remoteCap) : (localCap || remoteCap);
      if (effectiveCap > 0) {
        pacedBytes += bytes;
        const targetMs = (pacedBytes / effectiveCap) * 1000;
        const waitMs = targetMs - (performance.now() - paceStart);
        if (waitMs > 4) {
          await new Promise(resolve => setTimeout(resolve, Math.min(waitMs, 250)));
        }
      }
    }
  }

  async function pump() {
    if (sending) return;
    sending = true;
    try {
      for (const [id, job] of uploads) {
        uploadDeadline = bodyBudget(() => job.sent, fallback);
        try { await upload(job); }
        finally { uploadDeadline(); }
        uploads.delete(id);
      }
    } catch { fallback(); }
    finally { sending = false; }
  }

  function receive(data) {
    if (closed) return;
    if (data instanceof ArrayBuffer) {
      if (!incoming || data.byteLength !== Math.min(FRAME, incoming.length - incoming.offset)) throw unavailable();
      const {id, body, length, offset} = incoming;
      incoming.offset += data.byteLength;
      if (incoming.offset === length) incoming = null;
      // Frames already buffered by the writer can arrive after local abort.
      if (!body) return;
      body.set(new Uint8Array(data), offset);
      lastProgress = metrics.lastReceive = Date.now();
      metrics.received += data.byteLength;
      onBytes({memberId, clipId: downloads.get(id).clipId, direction: "download", bytes: data.byteLength});
      downloads.get(id).progress?.(offset + data.byteLength, length);
      if (!incoming) finish(id, null, body.buffer);
      return;
    }
    if (typeof data !== "string" || data.length > 1024) throw unavailable();
    const message = JSON.parse(data);
    const {type, id, clipId, index, length} = message;
    if (!validId(id)) throw unavailable();
    switch (type) {
      case "paused": {
        const request = downloads.get(id);
        if (!request) break;
        lastProgress = Date.now();
        if (incoming?.id === id) {
          request.stopBudget?.();
          request.stopBudget = bodyBudget(() => incoming?.id === id ? incoming.offset : 0, fallback);
        }
        break;
      }
      case "get":
        if (id <= lastRequest || uploads.size >= WINDOW || !validRequest(clipId, index)) throw unavailable();
        lastRequest = id;
        uploads.set(id, {id, clipId, index, maxRate: Number(message.maxRate) > 0 ? Number(message.maxRate) : 0, queued: Date.now(), sent: 0});
        pump();
        break;
      case "cancel":
        if (id > lastRequest) throw unavailable();
        uploads.delete(id);
        wake?.();
        break;
      case "missing":
        if (id > nextId || incoming?.id === id) throw unavailable();
        finish(id, unavailable());
        break;
      case "chunk": {
        if (id > nextId || incoming?.body || !validId(length) || length > CHUNK) throw unavailable();
        const request = downloads.get(id);
        if (request) {
          // FIFO keeps a later response from extending the queue head's wait.
          if (id !== downloads.keys().next().value) throw unavailable();
          metrics.firstByteMs = Date.now() - request.started;
          request.stopBudget = bodyBudget(() => incoming?.id === id ? incoming.offset : 0, fallback);
        }
        incoming = {id, offset: 0, length, body: request ? new Uint8Array(length) : null};
        break;
      }
      default:
        throw unavailable();
    }
  }

  return {
    request, receive,
    close() {
      closed = true;
      uploadDeadline?.();
      channel.onbufferedamountlow = null;
      uploads.clear();
      wake?.();
      incoming = null;
      for (const id of downloads.keys()) finish(id, unavailable());
    },
  };
}

async function directPath(pc, metrics) {
  const ice = pc.sctp?.transport?.iceTransport;
  const pair = ice?.getSelectedCandidatePair?.();
  const direct = type => ["host", "srflx", "prflx"].includes(type);
  const accept = (a,b) => {
    if (!direct(a) || !direct(b)) return false;
    metrics.path = a + " / " + b;
    return true;
  };
  if (pair) return accept(pair.local.type, pair.remote.type);
  // Some browsers expose the negotiated pair only in RTCStatsReport.
  const stats = await pc.getStats();
  for (const item of stats.values()) {
    if (item.type !== "transport" || !item.selectedCandidatePairId) continue;
    const selected = stats.get(item.selectedCandidatePairId);
    return accept(stats.get(selected?.localCandidateId)?.candidateType,
      stats.get(selected?.remoteCandidateId)?.candidateType);
  }
  return false;
}

function createLink(id, options, urls, changed, generation, metrics) {
  const {memberId, send, createConnection = config => new RTCPeerConnection(config)} = options;
  const caller = memberId < id;
  let status = "connecting", pc, channel, transfers, ice;
  let signaling = Promise.resolve(), queued = 0, described = false;
  const candidates = [];
  let disconnected, sampling;
  const deadline = setTimeout(() => fallback("建连超时"), IDLE_MS);
  async function sample() {
    if (sampling || status !== "direct" || !pc.getStats) return;
    sampling = true;
    try {
      const stats = await pc.getStats();
      if (!active()) return;
      for (const item of stats.values()) {
        if (item.type !== "transport" || !item.selectedCandidatePairId) continue;
        const rtt = stats.get(item.selectedCandidatePairId)?.currentRoundTripTime;
        metrics.rtt = Number.isFinite(rtt) ? Math.round(rtt * 1000) : null;
      }
    } catch { metrics.rtt = null; }
    finally { sampling = false; }
  }
  const active = () => status !== "relay";

  async function emit(signal) {
    if (generation) signal.generation = generation;
    if (await send({type: "rtc_signal", to: id, signal}) === false) throw unavailable();
  }

  function stop(notify, reason) {
    if (!active()) return;
    if (reason) metrics.reason = reason;
    status = "relay";
    clearTimeout(disconnected);
    clearTimeout(deadline);
    transfers?.close();
    if (ice) ice.onselectedcandidatepairchange = null;
    channel?.close();
    pc?.close();
    if (notify) emit({fallback: true}).catch(() => {});
    changed();
  }

  function fallback(reason) {
    stop(true, typeof reason === "string" ? reason : "通道或协商异常");
  }

  // Both SDP work and candidate application must be serialized. Guard each
  // await so a superseded connection cannot signal into a replacement seat.
  function enqueue(task) {
    if (!active()) return;
    if (++queued > 64) return fallback();
    signaling = signaling.then(() => {
      queued--;
      if (active()) return task();
    }).catch(fallback);
  }

  async function describe() {
    await pc.setLocalDescription();
    if (!active()) return;
    const {type, sdp} = pc.localDescription;
    await emit({description: {type, sdp}});
  }

  function signal(message) {
    if (message?.fallback === true) return stop(false, "队友已回退");
    enqueue(async () => {
      const {description, candidate} = message;
      if (description) {
        if (candidate || described || description.type !== (caller ? "answer" : "offer") ||
            typeof description.sdp !== "string" || !description.sdp) throw unavailable();
        await pc.setRemoteDescription(description);
        if (!active()) return;
        described = true;
        for (const item of candidates) {
          await pc.addIceCandidate(item);
          if (!active()) return;
        }
        candidates.length = 0;
        if (!caller) await describe();
      } else {
        if (typeof candidate?.candidate !== "string" || candidates.length >= 64) throw unavailable();
        if (described) await pc.addIceCandidate(candidate);
        else candidates.push(candidate);
      }
    });
  }

  function attach(dc) {
    if (!active() || channel || dc.label !== LABEL || !dc.ordered ||
        dc.maxRetransmits != null || dc.maxPacketLifeTime != null) {
      dc.close();
      return fallback();
    }
    channel = dc;
    transfers = createTransfers(channel, id, options, fallback, metrics);
    channel.onclose = channel.onerror = fallback;
    const early = [];
    channel.onmessage = ({data}) => {
      if (!active()) return;
      try {
        if (status === "direct") transfers.receive(data);
        else if (early.length < WINDOW && typeof data === "string" && data.length <= 1024) early.push(data);
        else fallback();
      } catch { fallback(); }
    };
    async function checkPath() {
      try {
        if (!await directPath(pc, metrics)) return fallback();
        if (!active() || status === "direct") return;
        clearTimeout(deadline);
        status = "direct";
        sample();
        for (const data of early) transfers.receive(data);
        early.length = 0;
        changed();
      } catch { fallback(); }
    }
    channel.onopen = () => {
      ice = pc.sctp?.transport?.iceTransport;
      if (ice) ice.onselectedcandidatepairchange = checkPath;
      checkPath();
    };
    if (dc.readyState === "open") channel.onopen();
  }

  try {
    pc = createConnection({iceServers: urls.length ? [{urls}] : []});
    pc.onconnectionstatechange = pc.oniceconnectionstatechange = () => {
      if (!active()) return;
      const states = [pc.connectionState, pc.iceConnectionState];
      if (states.some(s => s === "failed" || s === "closed")) return fallback("网络连接失败");
      if (states.includes("disconnected")) {
        disconnected ??= setTimeout(() => fallback("网络断开 8 秒"), IDLE_MS);
      } else {
        clearTimeout(disconnected);
        disconnected = null;
      }
    };
    pc.onicecandidate = ({candidate}) => {
      if (!active() || !candidate?.candidate) return;
      enqueue(() => emit({candidate: candidate.toJSON()}));
    };
    if (caller) {
      attach(pc.createDataChannel(LABEL, {ordered: true}));
      enqueue(describe);
    } else {
      pc.ondatachannel = ({channel}) => attach(channel);
    }
  } catch { fallback(); }

  return {
    get status() { return status; },
    request(clipId, index, abort, progress, maxRate = 0) {
      if (status !== "direct") return Promise.reject(unavailable());
      return transfers.request(clipId, index, abort, progress, maxRate);
    },
    signal, fallback, sample,
    get buffered() { return channel?.bufferedAmount ?? 0; },
    close: () => stop(false),
  };
}

const delays = [2000, 8000, 30000];

export function createPeerTransport({onChange = () => {}, onBytes = () => {}, ...options}) {
  const pairs = new Map();
  let closed = false, scheduled = false;
  function changed() {
    if (closed || scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (!closed) onChange();
    });
  }

  function schedule(pair) {
    if (!pair.capable || pair.timer || pair.attempts >= delays.length ||
        pair.link.status !== "relay" || globalThis.navigator?.onLine === false) return;
    pair.timer = setTimeout(() => {
      pair.timer = null;
      if (globalThis.navigator?.onLine !== false) retry(pair.id, true);
    }, delays[pair.attempts]);
  }

  function start(pair, generation) {
    clearTimeout(pair.timer);
    pair.timer = null;
    pair.link?.close();
    pair.generation = generation;
    const metrics = pair.metrics = {sent: 0, received: 0, backpressureMs: 0};
    const update = () => {
      if (pair.link !== link || pairs.get(pair.id) !== pair) return;
      if (link.status === "direct") pair.recover = true;
      if (link.status === "relay") {
        pair.reason = metrics.reason;
        // Initial ICE failures used to stay on relay until a network event.
        // Probe once in the background. A retry generation still uses relay
        // until the data channel has actually opened and passed directPath.
        if (pair.recover || (!generation && (metrics.reason === "建连超时" ||
            metrics.reason === "队友已回退" || metrics.reason === "网络连接失败"))) schedule(pair);
      }
      changed();
    };
    // A browser may reject construction synchronously.
    const link = createLink(pair.id, {...options, onBytes}, pair.urls, () => queueMicrotask(update), generation, metrics);
    pair.link = link;
    update();
  }

  function retry(id, automatic = false) {
    const pair = pairs.get(id);
    if (!pair?.capable || pair.link.status !== "relay") return false;
    const generation = pair.generation + 1;
    if (automatic) pair.attempts++;
    try {
      if (options.send({type: "rtc_signal", to: id, signal: {retry: true, generation}}) === false) return false;
    } catch { return false; }
    start(pair, generation);
    return true;
  }

  function recover() {
    for (const pair of pairs.values()) {
      if (pair.link.status !== "relay") continue;
      pair.recover = true;
      schedule(pair);
    }
  }
  globalThis.addEventListener?.("online", recover);
  globalThis.navigator?.connection?.addEventListener?.("change", recover);

  return {
    update({members, stunUrls}) {
      if (closed) return;
      const online = new Map(members.filter(m => m.id !== options.memberId && m.online && m.p2p === true)
        .map(m => [m.id, m.retryP2P === true]));
      for (const [id, pair] of pairs) {
        if (online.has(id)) continue;
        pairs.delete(id);
        clearTimeout(pair.timer);
        pair.link.close();
      }
      const urls = (Array.isArray(stunUrls) ? stunUrls : []).filter(url => typeof url === "string" && /^stuns?:[^\s]+$/i.test(url));
      for (const [id, capable] of online) {
        const existing = pairs.get(id);
        if (existing) {
          existing.capable = capable;
          continue;
        }
        const pair = {id, capable, urls, attempts: 0};
        pairs.set(id, pair);
        start(pair, 0);
      }
    },
    signal({from, signal}) {
      const pair = pairs.get(from);
      if (!pair || !signal) return;
      const generation = signal.generation ?? 0;
      // Both ends may advance to the same generation. Only the lower ID
      // creates an offer. A missed retry can be superseded by a later one.
      if (signal.retry) {
        if (pair.capable && validId(generation) && generation > pair.generation &&
            pair.link.status !== "direct") start(pair, generation);
      } else if (generation === pair.generation) pair.link.signal(signal);
    },
    retry, recover,
    status(id) {
      const pair = pairs.get(id);
      if (pair?.generation && pair.link.status === "connecting") return "relay";
      return pair?.link.status ?? "relay";
    },
    details(id) {
      const pair = pairs.get(id);
      if (!pair) return {};
      const {link, metrics, generation, reason, capable} = pair;
      return {...metrics, reason, generation, buffered: link.buffered,
        retrying: !!generation && link.status === "connecting",
        canRetry: capable && link.status === "relay"};
    },
    sample() { for (const {link} of pairs.values()) link.sample(); },
    async request(id, clipId, index, signal, progress, expected, maxRate = 0) {
      const link = pairs.get(id)?.link;
      if (!link || link.status !== "direct") throw unavailable();
      const bytes = await link.request(clipId, index, signal, progress, maxRate).catch(error => {
        if (expected != null && !signal?.aborted && pairs.get(id)?.link === link)
          link.fallback("分享者暂时无法读取原文件");
        throw error;
      });
      if (expected != null && bytes.byteLength !== expected) {
        link.fallback("分片长度异常");
        throw unavailable();
      }
      return bytes;
    },
    fallback(id) { pairs.get(id)?.link.fallback(); },
    close() {
      closed = true;
      globalThis.removeEventListener?.("online", recover);
      globalThis.navigator?.connection?.removeEventListener?.("change", recover);
      for (const pair of pairs.values()) {
        clearTimeout(pair.timer);
        pair.link.close();
      }
      pairs.clear();
    },
  };
}
