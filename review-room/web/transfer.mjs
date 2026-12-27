export function chunkRange(clip, index) {
  const start = index * clip.chunkSize;
  return [start, Math.min(start + clip.chunkSize, clip.size)];
}

// Queue ownership stays with one tab/worker. Each plan replaces the previous
// plan so deletions and reconnects can cancel obsolete fetches immediately.
export function createChunkQueue(limit, run, onError) {
  let max = Math.max(1, limit);
  let desired = new Map();
  const running = new Map();
  const retries = new Map();
  const attempts = new Map();

  function pump() {
    for (const [key, job] of desired) {
      if (running.size >= max) return;
      if (running.has(key) || retries.has(key)) continue;
      const controller = new AbortController();
      const done = Promise.resolve().then(async () => {
        try {
          controller.signal.throwIfAborted();
          await run(job, controller.signal);
          attempts.delete(key);
          if (!controller.signal.aborted) desired.delete(key);
        } catch (error) {
          if (!controller.signal.aborted && desired.has(key)) {
            const attempt = (attempts.get(key) || 0) + 1;
            attempts.set(key,attempt);
            if (onError(job, error, attempt) === false) {
              attempts.delete(key);
              desired.delete(key);
              return;
            }
            retries.set(key, setTimeout(() => {
              retries.delete(key);
              pump();
            }, 1000));
          }
        } finally {
          running.delete(key);
          pump();
        }
      });
      running.set(key, {controller, done, job});
    }
  }

  function update(jobs, finishRunning) {
    desired = new Map(jobs);
    for (const key of attempts.keys()) if (!desired.has(key)) attempts.delete(key);
    for (const [key, {controller, job}] of running) {
      if (!desired.has(key) && !finishRunning?.(job)) controller.abort();
    }
    for (const [key, timer] of retries) {
      if (desired.has(key)) continue;
      clearTimeout(timer);
      retries.delete(key);
    }
    pump();
  }

  return {
    update,
    setLimit(nextLimit) {
      const clamped = Math.max(1, Math.floor(nextLimit) || 1);
      if (clamped === max) return;
      max = clamped;
      pump();
    },
    hasRunning(key) {
      return running.has(key);
    },
    async waitFor(keys) {
      await Promise.all(keys.map(key => running.get(key)?.done));
    },
    async close() {
      update([]);
      await Promise.all([...running.values()].map(({done}) => done));
    },
  };
}

export function createDownloadPipeline({store, fetchChunk, onReceive = () => {}, onProgress, onFile, onError, onEvict = () => {}, onRelayNeed = () => {}}) {
  let paused = false;
  let closed = false;
  let budgetLimit = 4;
  let rateLimit = 4;
  let autoDownloadPaused = false;
  let manualPullIds = new Set();
  let active = "", focus = "", parallel = [], drain = false, recovering, storageVersion = 0;
  const evicted = new Set();
  const entries = new Map();
  const relayRequests = new Map();
  const retired = new Map();
  const keyFor = (id, index) => id + ":" + index;
  // Only this worker owns the durable bitmap and current request attempts.
  // The main thread never has to reconcile a delayed frame with a commit.
  function publish(entry, immediate = false) {
    const {clip, partial} = entry;
    if (closed || entries.get(clip.id) !== entry) return;
    if (!immediate && entry.tick) return;
    const emit = () => {
      entry.tick = null;
      const cached = Math.round(progress(entry) * clip.size);
      let received = cached;
      for (const [index, attempt] of partial) {
        if (!entry.ready[index]) received += attempt.bytes;
      }
      onReceive(clip.id, {cached, received}, {writeMs: entry.writeMs, fileMs: entry.fileMs});
    };
    if (!immediate) entry.tick = setTimeout(emit, 180);
    else {
      clearTimeout(entry.tick);
      emit();
    }
  }

  const queue = createChunkQueue(4, async ({entry, index}, signal) => {
    while (true) {
      signal.throwIfAborted();
      if (entry.ready[index]) return;
      const attempt = {bytes: 0};
      const [start, end] = chunkRange(entry.clip, index);
      entry.partial.set(index, attempt);
      const receive = bytes => {
        if (signal.aborted || entry.partial.get(index) !== attempt ||
            !Number.isSafeInteger(bytes) || bytes <= attempt.bytes || bytes > end - start) return;
        attempt.bytes = bytes;
        publish(entry);
      };
      try {
        entry.cache.prepare?.();
        const stream = await fetchChunk(entry.clip, index, signal, receive);
        const writeStart = performance.now();
        await entry.cache.write(index, stream, signal);
        entry.writeMs = performance.now() - writeStart;
        entry.ready[index] = true;
        entry.partial.delete(index);
        publish(entry, true);
        updateRelay(entry);
        await report(entry);
        return;
      } catch (error) {
        entry.partial.delete(index);
        publish(entry, true);
        if (error.name !== "QuotaExceededError" || signal.aborted) throw error;
        if (!await recoverQuota(entry, signal)) return;
      }
    }
  }, ({entry}, error) => onError(entry.clip.id, error));

  async function recoverQuota(entry, signal) {
    const version = storageVersion;
    recovering ??= evictOldest(entry, signal).finally(() => { recovering = null; });
    signal.throwIfAborted();
    let cancel;
    const cancelled = new Promise((_, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener("abort", cancel, {once: true});
    });
    let freed;
    try {
      freed = await Promise.race([recovering, cancelled]);
    } finally {
      signal.removeEventListener("abort", cancel);
    }
    if (freed || storageVersion !== version) return true;
    entry.blocked = true;
    onProgress(entry.clip.id, progress(entry), true);
    onError(entry.clip.id, new Error("本地缓存空间不足，已保留完整片段。请释放空间后重试，或改用普通窗口"));
    plan();
    return false;
  }

  function progress({clip, ready}) {
    let bytes = 0;
    ready.forEach((loaded, index) => {
      if (!loaded) return;
      const [start, end] = chunkRange(clip, index);
      bytes += end - start;
    });
    return bytes / clip.size;
  }

  async function report(entry) {
    const {id} = entry.clip;
    if (entries.get(id) !== entry) return;
    const fraction = progress(entry);
    if (fraction < 1) {
      onProgress(id, fraction);
      return;
    }
    if (entry.complete || entry.finalizing || entry.finalizeRetry) return;
    entry.finalizing = (async () => {
      try {
        const start = performance.now();
        const file = await entry.cache.file();
        entry.fileMs = performance.now() - start;
        publish(entry, true);
        if (entries.get(id) !== entry) return;
        entry.complete = true;
        onFile(id, file, entry.reused);
        onProgress(id, 1);
      } catch (error) {
        if (entries.get(id) !== entry) return;
        onError(id, error);
        // The final bitmap is already durable. Only retry materializing the
        // local File, since the store may have closed its write handles.
        entry.finalizeRetry = setTimeout(() => {
          entry.finalizeRetry = null;
          report(entry);
        }, 1000);
      }
    })().finally(() => { entry.finalizing = null; });
    await entry.finalizing;
  }

  function isEvictable(entry) {
    // Once the bitmap is complete, the relay may purge its copy as soon
    // as playback validation finishes. Protect it even during finalization
    // and before the next cloudPurged snapshot reaches this worker.
    return entry.clip.id !== active && entry.cache && progress(entry) < 1 &&
      (entry.cache.allocated || entry.ready.some(Boolean));
  }

  function unblock(id) {
    const entry = entries.get(id);
    if (closed || !entry?.blocked) return;
    entry.blocked = false;
    if (entry.cache) onProgress(id, progress(entry), false);
    else if (entry.opening) entry.opening.finally(() => {
      if (entries.get(id) === entry) open(entry);
    });
    else open(entry);
  }

  function storageChanged() {
    storageVersion++;
    // A quota failure releases the relay lease. Retrying the active clip
    // must not depend on obtaining that same lease first.
    unblock(active);
    unblock(focus);
    plan();
  }

  function cancelEntry(entry) {
    entry.openController?.abort();
    clearTimeout(entry.tick);
    clearTimeout(entry.openRetry);
    clearTimeout(entry.finalizeRetry);
  }

  function allowDownload(id) {
    return !autoDownloadPaused || manualPullIds.has(id);
  }

  // A direct clip may have no server chunks. Only ask the relay for holes
  // in our durable bitmap, including after a transport change or reload.
  function updateRelay(entry) {
    const {clip} = entry;
    if (!clip.preferDirect) return;
    const indices = [];
    if (!paused && !closed && entry.cache && !entry.blocked && clip.route === "relay" && allowDownload(clip.id)) {
      clip.ready.forEach((_, i) => { if (!entry.ready[i]) indices.push(i); });
    }
    const signature = indices.join(",");
    if ((relayRequests.get(clip.id) || "") === signature) return;
    if (signature) relayRequests.set(clip.id, signature);
    else relayRequests.delete(clip.id);
    onRelayNeed(clip.id, indices);
  }

  function plan() {
    const jobs = [];
    for (const entry of entries.values()) updateRelay(entry);
    for (const id of relayRequests.keys()) {
      if (!entries.has(id)) {
        relayRequests.delete(id);
        if (evicted.has(id)) onRelayNeed(id, []);
      }
    }
    // Interleave senders inside the same four-request budget. A stalled
    // primary clip must not leave other senders' committed chunks idle.
    const lanes = [];
    for (const id of new Set([focus, ...parallel])) {
      const entry = entries.get(id);
      if (paused || !entry?.cache || entry.complete || entry.blocked || entry.clip.cloudPurged || !allowDownload(id)) continue;
      const batch = [];
      entry.clip.ready.forEach((ready, index) => {
        const available = entry.clip.route === "direct" || (entry.clip.route !== "connecting" && ready);
        const key = keyFor(id, index);
        if (available && !entry.ready[index] && (!drain || id !== focus || queue.hasRunning(key))) {
          batch.push([key, {entry, index, route: entry.clip.route}]);
        }
      });
      if (batch.length) lanes.push(batch);
    }
    for (let i = 0; lanes.some(lane => i < lane.length); i++) {
      for (const lane of lanes) if (lane[i]) jobs.push(lane[i]);
    }
    // On a background reorder the bounded set of outstanding direct reads
    // can finish. Never keep a removed clip, a revoked relay lease, or a
    // stale transport alive. Foreground seeks still take over immediately.
    queue.update(jobs, job => !paused && !closed && allowDownload(job.entry.clip.id) && focus !== active && job.route === "direct" &&
      job.entry.clip.route === "direct" && entries.get(job.entry.clip.id) === job.entry && !job.entry.blocked);
  }

  function drop(id, entry, remove) {
    entries.delete(id);
    cancelEntry(entry);
    const closing = (async () => {
      await entry.opening;
      if (entry.cache) {
        await queue.waitFor(entry.clip.ready.map((_, index) => keyFor(id, index)));
        await entry.finalizing;
        await entry.cache.close();
      }
      if (remove) {
        await store.remove(id);
        // Deferred background clips have already surrendered their relay
        // leases. Report them unblocked so the server can reschedule them.
        for (const pending of entries.keys()) unblock(pending);
        storageChanged();
      }
    })().catch(error => onError(id, error));
    retired.set(id, closing);
    closing.finally(() => { if (retired.get(id) === closing) retired.delete(id); });
  }

  async function evictOldest(target, signal) {
    const candidates = [...entries.values()].filter(entry =>
      entry !== target && isEvictable(entry)
    ).sort((a, b) => (a.cache.cachedAt ?? 0) - (b.cache.cachedAt ?? 0));
    for (const candidate of candidates) {
      const {id, ready} = candidate.clip;
      // A draining background write may itself be waiting on this quota
      // recovery. Only evict an idle cache, never wait on that write here.
      if (ready.some((_, index) => queue.hasRunning(keyFor(id, index)))) continue;
      if (signal.aborted) return false;
      // A previous removal may have failed while this candidate finished.
      if (entries.get(id) !== candidate || !isEvictable(candidate)) continue;
      entries.delete(id);
      cancelEntry(candidate);
      evicted.add(id);
      const removing = (async () => {
        await candidate.finalizing;
        await candidate.cache.close();
        await store.remove(id);
      })();
      retired.set(id, removing);
      try {
        await removing;
        onEvict(id);
        onProgress(id, 0, true);
        return true;
      } catch (error) {
        evicted.delete(id);
        onError(id, error);
      } finally {
        if (retired.get(id) === removing) retired.delete(id);
      }
    }
    return false;
  }

  function open(entry) {
    if (entry.cache || entry.opening || entry.openRetry || entry.blocked) return;
    const {id} = entry.clip;
    const controller = new AbortController();
    const {signal} = controller;
    entry.openController = controller;
    entry.opening = (async () => {
      if (retired.has(id)) await retired.get(id);
      while (!signal.aborted) {
        try {
          entry.cache = await store.open(entry.clip);
          break;
        } catch (error) {
          if (error.name !== "QuotaExceededError" || signal.aborted) throw error;
          if (!await recoverQuota(entry, signal)) return;
        }
      }
      if (signal.aborted) return;
      entry.ready = [...entry.cache.ready];
      entry.reused = entry.ready.some(Boolean);
      publish(entry, true);
      if (isEvictable(entry)) storageChanged();
      await report(entry);
      plan();
    })().catch(async error => {
      if (signal.aborted) return;
      const cache = entry.cache;
      entry.cache = null;
      try {
        await cache?.close();
      } catch {
        // Retry reopening the stored bitmap after the failed operation.
      }
      if (signal.aborted) return;
      onError(id, error);
      entry.openRetry = setTimeout(() => {
        entry.openRetry = null;
        open(entry);
      }, 1000);
    }).finally(() => {
      entry.opening = null;
      entry.openController = null;
    });
  }

  function update(clips, localIds, selection) {
    if (closed) return;
    if (active !== selection.active) unblock(selection.active);
    if (focus !== selection.focus) unblock(selection.focus);
    active = selection.active;
    focus = selection.focus;
    parallel = selection.parallel ?? [];
    drain = !!selection.drain;
    evicted.delete(active);
    const known = new Set(clips.map(clip => clip.id));
    for (const [id, entry] of entries) {
      if (!known.has(id)) drop(id, entry, true);
    }
    for (const id of evicted) if (!known.has(id)) evicted.delete(id);
    for (const clip of clips) {
      if (localIds.has(clip.id)) {
        const entry = entries.get(clip.id);
        if (entry) drop(clip.id, entry, false);
        continue;
      }
      const existing = entries.get(clip.id);
      if (existing) {
        existing.clip = clip;
        open(existing);
        continue;
      }
      if (evicted.has(clip.id) || (!clip.preferDirect && !clip.recoverable && !clip.cloudPurged && !clip.ready.some(Boolean))) continue;
      const entry = {clip, cache: null, ready: [], partial: new Map(), complete: false};
      entries.set(clip.id, entry);
      open(entry);
    }
    plan();
  }

  function applyLimit() {
    if (!closed) queue.setLimit(Math.min(budgetLimit, rateLimit));
  }

  return {
    update,
    setConcurrency(limit) {
      budgetLimit = Math.max(1, Math.floor(limit) || 1);
      applyLimit();
    },
    setRateControl({concurrency = 4, pauseAutoDownload = false, manualIds = []} = {}) {
      autoDownloadPaused = !!pauseAutoDownload;
      manualPullIds = new Set(manualIds);
      rateLimit = Math.max(1, Math.floor(concurrency) || 1);
      applyLimit();
      plan();
    },
    retry(id) { unblock(id); plan(); },
    discard(id) {
      const entry = entries.get(id);
      if (entry?.complete && entry.reused) drop(id, entry, true);
    },
    pause() { paused = true; plan(); },
    resume() { if (!closed) { paused = false; plan(); } },
    async close() {
      closed = paused = true;
      await queue.close();
      for (const [id, entry] of entries) drop(id, entry, false);
      await Promise.all(retired.values());
    },
  };
}
