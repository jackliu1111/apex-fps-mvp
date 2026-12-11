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

export function createDownloadPipeline({store, fetchChunk, onProgress, onFile, onError}) {
  let paused = false;
  let closed = false;
  const entries = new Map();
  const retired = new Map();
  const keyFor = (id, index) => id + ":" + index;
  const queue = createChunkQueue(4, async ({entry, index}, signal) => {
    const stream = await fetchChunk(entry.clip, index, signal);
    await entry.cache.write(index, stream, signal);
    entry.ready[index] = true;
    await report(entry);
  }, ({entry}, error) => onError(entry.clip.id, error));

  async function report(entry) {
    const {clip, ready} = entry;
    let bytes = 0;
    ready.forEach((loaded, index) => {
      if (!loaded) return;
      const [start, end] = chunkRange(clip, index);
      bytes += end - start;
    });
    if (bytes === clip.size) {
      if (!entry.complete) {
        entry.complete = true;
        try {
          const file = await entry.cache.file();
          if (entries.get(clip.id) !== entry) return;
          onFile(clip.id, file);
        } catch (error) {
          entry.complete = false;
          throw error;
        }
      } else {
        return;
      }
    }
    if (entries.get(clip.id) === entry) onProgress(clip.id, bytes / clip.size);
  }

  function plan() {
    const jobs = [];
    if (!paused) for (const entry of entries.values()) {
      if (!entry.cache || entry.complete) continue;
      entry.clip.ready.forEach((ready, index) => {
        if (ready && !entry.ready[index]) jobs.push([keyFor(entry.clip.id, index), {entry, index}]);
      });
    }
    queue.update(jobs);
  }

  function drop(id, entry, remove) {
    entries.delete(id);
    const closing = (async () => {
      await entry.opening;
      if (entry.cache) {
        await queue.waitFor(entry.clip.ready.map((_, index) => keyFor(id, index)));
        await entry.cache.close();
      }
      if (remove) await store.remove(id);
    })().catch(error => onError(id, error));
    retired.set(id, closing);
    closing.finally(() => { if (retired.get(id) === closing) retired.delete(id); });
  }

  function update(clips, localIds) {
    if (closed) return;
    const known = new Set(clips.map(clip => clip.id));
    for (const [id, entry] of entries) {
      if (!known.has(id)) drop(id, entry, true);
    }
    for (const clip of clips) {
      if (localIds.has(clip.id)) {
        const entry = entries.get(clip.id);
        if (entry) drop(clip.id, entry, false);
        continue;
      }
      const existing = entries.get(clip.id);
      if (existing) {
        existing.clip = clip;
        continue;
      }
      if (!clip.ready.some(Boolean)) continue;
      const entry = {clip, cache: null, ready: [], complete: false};
      entries.set(clip.id, entry);
      entry.opening = (async () => {
        if (retired.has(clip.id)) await retired.get(clip.id);
        if (entries.get(clip.id) !== entry) return;
        entry.cache = await store.open(clip);
        entry.ready = [...entry.cache.ready];
        if (entries.get(clip.id) !== entry) return;
        await report(entry);
        plan();
      })().catch(error => {
        if (entries.get(clip.id) === entry) onError(clip.id, error);
      });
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
