import {chunkRange, createDownloadPipeline} from "./transfer.mjs";
import {cacheRootName, memberLock, reserveMemberCache, roomLock} from "./browser-room-cache.mjs";

function holdLock(name, mode, ifAvailable = false) {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  return new Promise((resolve, reject) => {
    navigator.locks.request(name, {mode, ifAvailable}, async lock => {
      if (!lock) return resolve(null);
      resolve(release);
      await held;
    }).catch(reject);
  });
}

async function openStore(room, member) {
  const root = await (await navigator.storage.getDirectory())
    .getDirectoryHandle(cacheRootName, {create: true});
  const unlockRoom = await holdLock(roomLock(room), "shared");
  let unlockMember;
  try {
    const roomDir = await root.getDirectoryHandle(room, {create: true});
    const cache = await reserveMemberCache(roomDir, room, member, name => holdLock(name, "exclusive", true));
    unlockMember = cache.release;
    const dir = await roomDir.getDirectoryHandle(cache.name, {create: true});

    // Other tabs may use a different room or a different seat in this room.
    // Their active locks keep their files out of this cleanup pass.
    async function prune(parent, name, lockFor) {
      for await (const [other] of parent.entries()) {
        if (other === name) continue;
        await navigator.locks.request(lockFor(other), {ifAvailable: true}, async lock => {
          if (lock) await parent.removeEntry(other, {recursive: true}).catch(() => {});
        });
      }
    }
    await prune(root, room, roomLock);
    await prune(roomDir, cache.name, other => memberLock(room, other));

    return {
      async open(clip) { return openClip(dir, clip); },
      async remove(id) { await dir.removeEntry(id, {recursive: true}); },
      async close(remove) {
        try {
          if (remove) await roomDir.removeEntry(cache.name, {recursive: true});
        } finally {
          unlockMember();
          unlockRoom();
        }
      },
    };
  } catch (error) {
    unlockMember?.();
    unlockRoom();
    throw error;
  }
}

export function safeMediaExt(name) {
  const text = typeof name === "string" ? name : "";
  const dot = text.lastIndexOf(".");
  if (dot < 0) return "";
  const ext = text.slice(dot).toLowerCase();
  return /^\.[a-z0-9]{1,8}$/.test(ext) ? ext : "";
}

export function opfsMediaFileName(name) {
  return "media" + safeMediaExt(name);
}

async function openMediaHandle(dir, clipName) {
  const targetName = opfsMediaFileName(clipName);
  let existing = null;
  if (typeof dir.entries === "function") {
    for await (const [name, entry] of dir.entries()) {
      if (entry.kind !== "file" || name === "bitmap") continue;
      if (name === targetName) return entry;
      if (!existing) existing = entry;
    }
  }
  if (existing) return existing;
  return dir.getFileHandle(targetName, {create: true});
}

export async function openClip(parent, clip) {
  const dir = await parent.getDirectoryHandle(clip.id, {create: true});
  const media = await openMediaHandle(dir, clip.name);
  const bitmap = await dir.getFileHandle("bitmap", {create: true});
  const flags = new Uint8Array(clip.ready.length);
  const cachedAt = (await media.getFile()).lastModified;
  let allocated = false;
  let data, state;

  function close() {
    try {
      data?.close();
      data = null;
    } finally {
      state?.close();
      state = null;
    }
  }

  try {
    data = await media.createSyncAccessHandle();
    state = await bitmap.createSyncAccessHandle();
    if (data.getSize() === clip.size && state.getSize() === flags.length) {
      state.read(flags);
      allocated = true;
    } else if (state.getSize() !== 0) {
      state.truncate(0);
      state.flush();
    }
  } catch (error) {
    close();
    throw error;
  }

  return {
    ready: Array.from(flags, Boolean),
    get allocated() { return allocated; },
    cachedAt,
    close,
    prepare() {
      if (allocated) return;
      state.truncate(flags.length);
      data.truncate(clip.size);
      allocated = true;
    },
    async write(index, stream, signal) {
      const [start, end] = chunkRange(clip, index);
      const reader = stream.getReader();
      let offset = start;
      try {
        while (true) {
          signal.throwIfAborted();
          const {done, value} = await reader.read();
          if (done) break;
          signal.throwIfAborted();
          if (offset + value.byteLength > end) throw new Error("收到的分片超出预期大小");
          if (data.write(value, {at: offset}) !== value.byteLength) throw new Error("分片未完整写入");
          offset += value.byteLength;
        }
        if (offset !== end) throw new Error("收到的分片不完整");
        signal.throwIfAborted();
        data.flush();
        if (state.write(Uint8Array.of(1), {at: index}) !== 1) throw new Error('缓存位图写入失败');
        state.flush();
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    },
    async file() {
      close();
      return media.getFile();
    },
  };
}

// RTCPeerConnection lives in the window. Only complete bounded chunks
// cross the worker boundary. Both paths commit through the same OPFS writer.
const directReads = new Map();
let serial = 0;

function readDirect(clip, index, signal, receive) {
  signal.throwIfAborted();
  const token = ++serial;
  let cancel;
  return new Promise((resolve, reject) => {
    cancel = () => {
      self.postMessage({type: "cancel_direct", token});
      reject(signal.reason);
    };
    signal.addEventListener("abort", cancel, {once: true});
    directReads.set(token, {resolve, reject, receive});
    self.postMessage({type: "read_direct", token, id: clip.id, index});
  }).then(bytes => new Response(bytes).body).finally(() => {
    signal.removeEventListener("abort", cancel);
    directReads.delete(token);
  });
}

function measureDownload(stream, receive) {
  let total = 0;
  let bytes = 0, since = performance.now();
  function report() {
    if (bytes) self.postMessage({type: "relay_bytes", bytes});
    bytes = 0;
    since = performance.now();
  }
  return stream.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      receive(total += chunk.byteLength);
      if (performance.now() - since >= 180) report();
      controller.enqueue(chunk);
    },
    flush: report,
  }));
}

// Reuse the workspace's immutable Blob only for committed relay chunks.
// Still write through the normal OPFS bitmap so a reload or closing the
// workspace never loses an already cached chunk. One lookup per clip.
const workspaceCopies = new Map();
function lookupCopy(room, clip) {
  if (!workspaceCopies.has(clip.id)) {
    const lookup = new Promise(resolve => {
      const channel = new BroadcastChannel("apex-upload/" + room);
      function finish(blob) {
        clearTimeout(timeout);
        channel.close();
        resolve(blob);
      }
      const timeout = setTimeout(() => finish(null), 150);
      channel.onmessage = ({data}) => {
        if (data?.type === "copy" && data.id === clip.id &&
            data.blob instanceof Blob && data.blob.size === clip.size) finish(data.blob);
      };
      channel.postMessage({type: "lookup", id: clip.id, size: clip.size});
    }).catch(() => null);
    workspaceCopies.set(clip.id, lookup);
  }
  return workspaceCopies.get(clip.id);
}

async function openHelperCacheStore(helperCache, room) {
  const {origin, token} = helperCache;
  const headers = {"X-Helper-Token": token};

  async function requestJSON(path, options = {}) {
    const res = await fetch(`${origin}${path}`, {
      mode: "cors",
      cache: "no-store",
      ...options,
      headers: {...headers, ...(options.headers || {})},
    });
    if (res.status === 507) {
      throw new DOMException("Disk cache quota exceeded", "QuotaExceededError");
    }
    let body = null;
    try { body = await res.json(); } catch {}
    if (!res.ok || body?.ok === false) {
      throw new Error(body?.error || `本地缓存请求失败 (${res.status})`);
    }
    return body || {ok: true};
  }

  return {
    async open(clip) {
      const opened = await requestJSON("/local-api/cache/clips/open", {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({
          roomId: room,
          clipId: clip.id,
          name: clip.name,
          size: clip.size,
          chunkSize: clip.chunkSize,
          chunks: clip.ready.length,
        }),
      });
      const ready = Array.isArray(opened.ready)
        ? opened.ready.map(Boolean)
        : Array(clip.ready.length).fill(false);
      const cachedAt = Number(opened.cachedAtMs) || Date.now();
      return {
        ready,
        allocated: true,
        cachedAt,
        close() {},
        prepare() {},
        async write(index, stream, signal) {
          const [start, end] = chunkRange(clip, index);
          const expected = end - start;
          const buf = new Uint8Array(expected);
          const reader = stream.getReader();
          let offset = 0;
          try {
            while (true) {
              signal.throwIfAborted();
              const {done, value} = await reader.read();
              if (done) break;
              signal.throwIfAborted();
              if (offset + value.byteLength > expected) throw new Error("收到的分片超出预期大小");
              buf.set(value, offset);
              offset += value.byteLength;
            }
            if (offset !== expected) throw new Error("收到的分片不完整");
            signal.throwIfAborted();
            await requestJSON(
              `/local-api/cache/rooms/${encodeURIComponent(room)}/clips/${encodeURIComponent(clip.id)}/chunks/${index}`,
              {method: "PUT", body: buf, signal},
            );
          } finally {
            await reader.cancel().catch(() => {});
            reader.releaseLock();
          }
        },
        async file() {
          await requestJSON(
            `/local-api/cache/rooms/${encodeURIComponent(room)}/clips/${encodeURIComponent(clip.id)}/finalize`,
            {method: "POST"},
          );
          return {
            __isLocalHelperCache: true,
            roomId: room,
            clipId: clip.id,
            name: clip.name,
            size: clip.size,
          };
        },
      };
    },
    async remove(id) {
      await fetch(
        `${origin}/local-api/cache/rooms/${encodeURIComponent(room)}/clips/${encodeURIComponent(id)}`,
        {method: "DELETE", mode: "cors", cache: "no-store", headers},
      ).catch(() => {});
    },
    // The tab owns the viewer ID and releases the room once the worker stops.
    async close() {},
  };
}

let initialized, store;
let downloadRateBytesPerSec = 0;
if (typeof self !== "undefined") self.onmessage = async ({data}) => {
  try {
    if (data.type === "direct_progress") {
      directReads.get(data.token)?.receive(data.received);
      return;
    }
    if (data.type === "direct_result") {
      const pending = directReads.get(data.token);
      if (data.bytes) pending?.resolve(data.bytes);
      else pending?.reject(new Error("直连中断，切换至服务器中转"));
      return;
    }
    if (data.type === "init") {
      const {session, helperCache} = data;
      initialized = (async () => {
        store = helperCache?.origin && helperCache?.token
          ? await openHelperCacheStore(helperCache, session.room)
          : await openStore(session.room, session.member);
        return createDownloadPipeline({
          store,
          onRelayNeed: (id, indices) => self.postMessage({type: "relay_need", id, indices}),
          onReceive: (id, sample, timing) => self.postMessage({type: "received", id, ...sample, timing}),
          async fetchChunk(clip, index, signal, receive) {
            if (clip.route === "direct") return readDirect(clip, index, signal, receive);
            if (!clip.preferDirect) {
              const blob = await lookupCopy(session.room, clip);
              signal.throwIfAborted();
              if (blob) {
                const [start, end] = chunkRange(clip, index);
                try {
                  // Resolve a bounded slice before committing. Staging can be
                  // evicted while this tab is open, so fall back on read error.
                  const bytes = await blob.slice(start, end).arrayBuffer();
                  if (bytes.byteLength === end - start) return new Response(bytes).body;
                } catch { /* The workspace file is no longer available. */ }
                workspaceCopies.set(clip.id, null);
              }
            }
            const rateQuery = downloadRateBytesPerSec > 0 ? `?rate=${Math.round(downloadRateBytesPerSec)}` : "";
            const response = await fetch(`/api/rooms/${session.room}/clips/${clip.id}/chunks/${index}${rateQuery}`, {
              signal, headers: {Authorization: "Bearer " + session.token},
            });
            if (!response.ok) throw new Error(`分片下载失败 (${response.status})`);
            return measureDownload(response.body, receive);
          },
          onProgress: (id, progress, deferred = false) => self.postMessage({type: "progress", id, progress, deferred}),
          onEvict: id => self.postMessage({type: "evicted", id}),
          onFile: (id, file, reused) => {
            workspaceCopies.delete(id);
            self.postMessage({type: "file", id, file, reused});
          },
          onError: (id, error) => self.postMessage({type: "error", id, error: error.message}),
        });
      })();
      await initialized;
      return;
    }

    const pipeline = await initialized;
    switch (data.type) {
      case "state":
        for (const id of workspaceCopies.keys()) {
          if (!data.clips.some(clip => clip.id === id)) workspaceCopies.delete(id);
        }
        if (Number.isInteger(data.limit)) pipeline.setConcurrency(data.limit);
        pipeline.update(data.clips, new Set(data.localIds), data);
        break;
      case "rate_control":
        downloadRateBytesPerSec = Math.max(0, Number(data.downloadBytesPerSec) || 0);
        pipeline.setRateControl({
          concurrency: downloadRateBytesPerSec > 0 ? 1 : 4,
          pauseAutoDownload: !!data.pauseAutoDownload,
          manualIds: data.manualIds || [],
        });
        break;
      case "retry":
        pipeline.retry(data.id);
        break;
      case "discard":
        pipeline.discard(data.id);
        break;
      case "pause":
        pipeline.pause();
        break;
      case "resume":
        pipeline.resume();
        break;
      case "close":
        await pipeline.close();
        await store.close(data.remove);
        break;
    }
  } catch (error) {
    if (data.type === "init") self.postMessage({type: "error", error: "无法打开本地视频缓存，请使用 HTTPS 下的 Chrome 或 Edge"});
    else if (data.type !== "close" && data.type !== "state") self.postMessage({type: "error", error: error.message});
  } finally {
    if (data.type === "close") self.postMessage({type: "closed"});
  }
};
