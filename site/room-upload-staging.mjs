import { exportSettings } from './export-policy.mjs';

const CHUNK_BYTES = 4 * 1024 * 1024;
const OPFS_ROOT_DIR = 'apex-room-upload-staging';

function canonical(value) {
  if (value && typeof value === 'object') {
    if (Array.isArray(value)) return value.map(canonical);
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonical(value[k])]));
  }
  return value;
}

export async function computeFileFingerprint(file, onProgress = () => {}, signal) {
  if (!globalThis.crypto?.subtle) {
    throw new Error('当前页面不支持 SHA-256 校验，请在 HTTPS 或 localhost 下使用');
  }
  const chunks = Math.ceil(file.size / CHUNK_BYTES);
  const digests = new Uint8Array(chunks * 32);
  let hashed = 0;
  for (let i = 0; i < chunks; i++) {
    signal?.throwIfAborted();
    const slice = file.slice(i * CHUNK_BYTES, Math.min((i + 1) * CHUNK_BYTES, file.size));
    const buffer = await slice.arrayBuffer();
    signal?.throwIfAborted();
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    digests.set(new Uint8Array(digest), i * 32);
    hashed += buffer.byteLength;
    onProgress(hashed, file.size);
  }
  const finalDigest = await crypto.subtle.digest('SHA-256', digests);
  return Array.from(new Uint8Array(finalDigest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function probeVideoMetadata(file, fallback = {}) {
  const name = fallback.name || file.name || 'clip.mp4';
  const size = file.size;
  let duration = Number(fallback.duration) > 0 ? Number(fallback.duration) : 0;
  let width = Number(fallback.width) > 0 ? Math.round(Number(fallback.width)) : 0;
  let height = Number(fallback.height) > 0 ? Math.round(Number(fallback.height)) : 0;
  const frameRate = Number(fallback.frameRate) > 0 ? Number(fallback.frameRate) : 0;

  if (typeof document !== 'undefined' && typeof URL?.createObjectURL === 'function') {
    try {
      const probed = await new Promise((resolve, reject) => {
        const video = document.createElement('video');
        video.preload = 'metadata';
        video.muted = true;
        const url = URL.createObjectURL(file);
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error('视频元数据探测超时'));
        }, 10000);
        function cleanup() {
          clearTimeout(timer);
          video.onloadedmetadata = video.onerror = null;
          video.removeAttribute('src');
          video.load();
          URL.revokeObjectURL(url);
        }
        video.onloadedmetadata = () => {
          const info = {
            duration: Number.isFinite(video.duration) && video.duration > 0 ? video.duration : duration,
            width: video.videoWidth || width,
            height: video.videoHeight || height,
          };
          cleanup();
          resolve(info);
        };
        video.onerror = () => {
          cleanup();
          reject(new Error('无法读取导出的视频元数据'));
        };
        video.src = url;
      });
      duration = probed.duration || duration;
      width = probed.width || width;
      height = probed.height || height;
    } catch {
      // Fall back to known clip/encoder dimensions if browser metadata probe fails.
    }
  }

  if (!(size > 0) || !(duration > 0) || !(width > 0) || !(height > 0)) {
    throw new Error('导出的片段缺少有效音视频元数据，无法上传至复盘房');
  }
  return {
    name,
    size,
    duration,
    width,
    height,
    ...(frameRate >= 1 && frameRate <= 1000 ? { frameRate } : {}),
  };
}

async function openOpfsStagingDirectory(sessionId) {
  if (!navigator.storage?.getDirectory) {
    throw new Error('当前浏览器不支持 OPFS 本地暂存，请使用 HTTPS 或 localhost 下的 Chrome / Edge');
  }
  const root = await (await navigator.storage.getDirectory()).getDirectoryHandle(OPFS_ROOT_DIR, { create: true });
  // Prune stale temp directories left by previous closed tabs.
  if (navigator.locks?.request) {
    for await (const [entryName] of root.entries()) {
      if (entryName === sessionId) continue;
      await navigator.locks.request(`${OPFS_ROOT_DIR}/${entryName}`, { ifAvailable: true }, async (lock) => {
        if (lock) await root.removeEntry(entryName, { recursive: true }).catch(() => {});
      });
    }
  }
  let releaseLock = () => {};
  if (navigator.locks?.request) {
    await new Promise((resolve) => {
      navigator.locks.request(`${OPFS_ROOT_DIR}/${sessionId}`, { mode: 'exclusive' }, async () => {
        await new Promise((holdResolve) => {
          releaseLock = holdResolve;
          resolve();
        });
      }).catch(() => resolve());
    });
  }
  let dir;
  try { dir = await root.getDirectoryHandle(sessionId, { create: true }); }
  catch (error) { releaseLock(); throw error; }
  return {
    directoryHandle: dir,
    async dispose() {
      try {
        await root.removeEntry(sessionId, { recursive: true }).catch(() => {});
      } finally {
        releaseLock();
      }
    },
  };
}

export function createUploadStager({
  convert,
  findSavedClip = async () => null,
  getStagingDirectory,
  probe = probeVideoMetadata,
  fingerprint = computeFileFingerprint,
  maxEntries = 16,
} = {}) {
  const sessionId = typeof crypto?.randomUUID === 'function' ? crypto.randomUUID() : `sess-${Date.now()}`;
  const opfsCache = new Map();
  const fileIds = new WeakMap();
  let fileSeq = 0;
  let stagingPromise = null;

  function cacheKey(batch, clip, source) {
    if (source?.file && !fileIds.has(source.file)) fileIds.set(source.file, ++fileSeq);
    const identity = batch.source?.fingerprint ? batch.source : { sourceId: batch.sourceId, fileId: fileIds.get(source?.file) || 0 };
    return JSON.stringify(canonical({
      identity,
      origin: source?.origin || 0,
      start: clip.start,
      end: clip.end,
      audio: batch.audio || {},
      output: exportSettings(batch.output),
    }));
  }

  async function ensureStagingDir() {
    if (!stagingPromise) {
      stagingPromise = Promise.resolve(
        getStagingDirectory ? getStagingDirectory(sessionId) : openOpfsStagingDirectory(sessionId)
      );
    }
    return stagingPromise;
  }

  const slots = new Set();
  function acquire(entry, result) {
    entry.readers++;
    let released = false;
    return {...result, release() {
      if (released) return;
      released = true;
      entry.readers--;
      if (!entry.readers) for (const wake of slots) wake();
    }};
  }

  async function reserveSlot(dir, signal) {
    while (opfsCache.size >= maxEntries) {
      signal?.throwIfAborted();
      const idle = [...opfsCache].find(([,entry]) => !entry.readers);
      if (idle) {
        const [key, entry] = idle;
        await dir.removeEntry(entry.opfsName);
        opfsCache.delete(key);
        continue;
      }
      // The serial encoder may use one extra slot while the upload drains.
      if (opfsCache.size === maxEntries) return;
      await new Promise((resolve, reject) => {
        const cleanup = () => { slots.delete(wake); signal?.removeEventListener('abort', abort); };
        const wake = () => { cleanup(); resolve(); };
        const abort = () => { cleanup(); reject(signal.reason); };
        slots.add(wake);
        signal?.addEventListener('abort', abort, {once:true});
      });
    }
  }

  async function stage({ batch, clip, source, index = 0, signal, onEncodeProgress = () => {} }) {
    signal?.throwIfAborted();
    const key = cacheKey(batch, clip, source);
    const fallbackMeta = {
      duration: Math.max(0.1, clip.end - clip.start),
      width: batch.output?.width || source?.video?.displayWidth || source?.video?.codedWidth || 0,
      height: batch.output?.height || source?.video?.displayHeight || source?.video?.codedHeight || 0,
    };

    // 1. Prefer an already saved clip from the local export directory reuse index.
    const saved = await findSavedClip({ batch, clip, source });
    if (saved?.file) {
      signal?.throwIfAborted();
      const metadata = await probe(saved.file, { ...fallbackMeta, name: saved.name, duration: saved.measuredDuration || fallbackMeta.duration });
      const digest = await fingerprint(saved.file, () => {}, signal);
      return { file: saved.file, name: metadata.name, metadata, fingerprint: digest, reused: 'disk' };
    }

    // 2. Next check the in-session OPFS staging cache.
    const cached = opfsCache.get(key);
    if (cached?.fileHandle) {
      try {
        const file = await cached.fileHandle.getFile();
        if (file.size === cached.size && file.lastModified === cached.lastModified) {
          // Refresh LRU order.
          opfsCache.delete(key);
          opfsCache.set(key, cached);
          return acquire(cached, {
            file,
            name: cached.metadata.name,
            metadata: cached.metadata,
            fingerprint: cached.fingerprint,
            reused: 'opfs',
          });
        }
      } catch {
        opfsCache.delete(key);
      }
    }

    // 3. Encode via Mediabunny streaming directly into OPFS (bounded 64 MiB write buffer).
    const staging = await ensureStagingDir();
    signal?.throwIfAborted();
    await reserveSlot(staging.directoryHandle, signal);
    signal?.throwIfAborted();
    let result;
    try {
      result = await convert({
        batch,
        clip,
        index,
        source: { ...source, directoryHandle: staging.directoryHandle },
        signal,
        onProgress: onEncodeProgress,
      });
      signal?.throwIfAborted();
      if (!result?.artifact?.fileHandle) {
        throw new Error('临时成片未能写入 OPFS 暂存区');
      }
      const file = await result.artifact.fileHandle.getFile();
      const metadata = await probe(file, {
        ...fallbackMeta,
        name: result.name || file.name,
        duration: result.measuredDuration || fallbackMeta.duration,
      });
      const digest = await fingerprint(file, () => {}, signal);
      signal?.throwIfAborted();
      opfsCache.set(key, {
        readers: 0,
        opfsName: result.name,
        fileHandle: result.artifact.fileHandle,
        size: file.size,
        lastModified: file.lastModified,
        metadata,
        fingerprint: digest,
      });
      return acquire(opfsCache.get(key), { file, name: metadata.name, metadata, fingerprint: digest, reused: false });
    } catch (error) {
      if (result?.artifact?.fileHandle && result.name) {
        await staging.directoryHandle.removeEntry(result.name);
      }
      throw error;
    }
  }

  async function dispose() {
    opfsCache.clear();
    if (stagingPromise) {
      const staging = await stagingPromise.catch(() => null);
      await staging?.dispose?.();
      stagingPromise = null;
    }
  }

  return { stage, dispose };
}
