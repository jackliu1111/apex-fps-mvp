export function chunkRange(clip, index) {
  const start = index * clip.chunkSize;
  return [start, Math.min(start + clip.chunkSize, clip.size)];
}

// Queue ownership stays with one tab/worker. Each plan replaces the previous
// plan so deletions and reconnects can cancel obsolete fetches immediately.
export function createChunkQueue(limit, run, onError) {
  let desired = new Map();
  const running = new Map();
  const retries = new Map();

  function pump() {
    for (const [key, job] of desired) {
      if (running.size >= limit) return;
      if (running.has(key) || retries.has(key)) continue;
      const controller = new AbortController();
      const done = Promise.resolve().then(async () => {
        try {
          controller.signal.throwIfAborted();
          await run(job, controller.signal);
          if (!controller.signal.aborted) desired.delete(key);
        } catch (error) {
          if (!controller.signal.aborted) {
            onError(job, error);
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
      running.set(key, {controller, done});
    }
  }

  function update(jobs) {
    desired = new Map(jobs);
    for (const [key, {controller}] of running) {
      if (!desired.has(key)) controller.abort();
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
    async waitFor(keys) {
      await Promise.all(keys.map(key => running.get(key)?.done));
    },
    async close() {
      update([]);
      await Promise.all([...running.values()].map(({done}) => done));
    },
  };
}

export function createDownloadPipeline({store, fetchChunk, onProgress, onFile, onError, onEvict = () => {}}) {
  let paused = false;
  let closed = false;
  let active = "", focus = "", recovering, storageVersion = 0;
  const evicted = new Set();
  const entries = new Map();
  const retired = new Map();
  const keyFor = (id, index) => id + ":" + index;
  const queue = createChunkQueue(4, async ({entry, index}, signal) => {
    while (true) {
      signal.throwIfAborted();
      try {
        entry.cache.prepare?.();
        const stream = await fetchChunk(entry.clip, index, signal);
        await entry.cache.write(index, stream, signal);
        entry.ready[index] = true;
        await report(entry);
        return;
      } catch (error) {
        if (error.name !== "QuotaExceededError" || signal.aborted) throw error;
        if (!await recoverQuota(entry, signal)) return;
      }
    }
  }, ({entry}, error) => onError(entry.clip.id, error));

  async function recoverQuota(entry, signal) {
    const version = storageVersion;
    recovering ??= evictOldest(entry, signal).finally(() => { recovering = null; });
    signal.throwIfAborted();
    const cancelled = Promise.withResolvers();
    const cancel = () => cancelled.reject(signal.reason);
    signal.addEventListener("abort", cancel, {once: true});
    let freed;
    try {
      freed = await Promise.race([recovering, cancelled.promise]);
    } finally {
      signal.removeEventListener("abort", cancel);
    }
    if (freed || storageVersion !== version) return true;
    entry.blocked = true;
    onProgress(entry.clip.id, progress(entry), true);
    onError(entry.clip.id, new Error("本地缓存空间不足，无法保存此复盘片段"));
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
        const file = await entry.cache.file();
        if (entries.get(id) !== entry) return;
        entry.complete = true;
        onFile(id, file);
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
    return entry.clip.id !== active && entry.cache &&
      (entry.cache.allocated || entry.ready.some(Boolean));
  }

  function storageChanged() {
    storageVersion++;
    const entry = entries.get(focus);
    if (closed || !entry?.blocked) return;
    entry.blocked = false;
    if (entry.opening) entry.opening.finally(() => {
      if (entries.get(focus) === entry) open(entry);
    });
    else open(entry);
    plan();
  }

  function cancelEntry(entry) {
    entry.openController?.abort();
    clearTimeout(entry.openRetry);
    clearTimeout(entry.finalizeRetry);
  }

  function plan() {
    const jobs = [];
    const entry = entries.get(focus);
    if (!paused && entry?.cache && !entry.complete && !entry.blocked) {
      entry.clip.ready.forEach((ready, index) => {
        if (ready && !entry.ready[index]) jobs.push([keyFor(entry.clip.id, index), {entry, index}]);
      });
    }
    queue.update(jobs);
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
      await queue.waitFor(ready.map((_, index) => keyFor(id, index)));
      if (signal.aborted) return false;
      if (id === active || entries.get(id) !== candidate) continue;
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
    if (active !== selection.active || focus !== selection.focus) {
      const upcoming = entries.get(selection.focus);
      if (upcoming) upcoming.blocked = false;
    }
    active = selection.active;
    focus = selection.focus;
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
      if (evicted.has(clip.id) || !clip.ready.some(Boolean)) continue;
      const entry = {clip, cache: null, ready: [], complete: false};
      entries.set(clip.id, entry);
      open(entry);
    }
    plan();
  }

  return {
    update,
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
