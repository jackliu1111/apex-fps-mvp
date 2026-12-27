import {loadFileHandle} from "./handle-store.mjs";
import {checkClipSize} from "./media-preflight.mjs";

export async function stageSelection(directory, artifact) {
  try {
    checkClipSize(artifact);
    return {directory, artifact, operationId: crypto.randomUUID()};
  } catch (error) {
    await directory.removeEntry(artifact.fileHandle.name).catch(() => {});
    throw error;
  }
}

const namespace = "apex-review-manual-cuts";
const retention = 10 * 60 * 1000;
const key = room => namespace + "/" + room;
const expiry = room => key(room) + "/expires-at";

export function createCutStaging({room, member}) {
  const handles = new Map();
  let root, current, held, release, heartbeat, error;
  const touch = () => {
    if (!current) return;
    try {
      localStorage.setItem(expiry(room), String(Date.now() + retention));
      return true;
    } catch { return false; }
  };

  async function prune(id, force = false) {
    await navigator.locks.request(key(id), {ifAvailable: true}, async lock => {
      if (!lock || (!force && Number(localStorage.getItem(expiry(id))) > Date.now())) return;
      await root.removeEntry(id, {recursive: true});
      localStorage.removeItem(expiry(id));
    });
  }

  async function open() {
    if (!navigator.storage?.getDirectory || !navigator.locks?.request) {
      throw Error("浏览器不支持临时剪辑，请在 HTTPS 或 localhost 下使用 Chrome 或 Edge");
    }
    root = await (await navigator.storage.getDirectory()).getDirectoryHandle(namespace, {create: true});
    for await (const [id] of root) await prune(id).catch(() => {});
    await new Promise((resolve, reject) => {
      held = navigator.locks.request(key(room), {mode: "shared"}, async () => {
        await new Promise(unlock => { release = unlock; resolve(); });
      }).catch(reject);
    });
    try {
      current = await root.getDirectoryHandle(room);
      touch();
    } catch (cause) {
      if (cause.name !== "NotFoundError") throw cause;
    }
    heartbeat = setInterval(touch, 60_000);
    window.addEventListener("pagehide", touch);
  }
  const ready = open().catch(cause => { error = cause; });

  async function stagedPath(handle) {
    if (!current || handle?.kind !== "file") return null;
    const path = await current.resolve(handle);
    return path?.length === 2 ? path : null;
  }

  return {
    async directory() {
      await ready;
      if (error) throw error;
      current ??= await root.getDirectoryHandle(room, {create: true});
      if (!touch()) throw Error("无法暂存选片，请检查浏览器站点存储权限或可用空间");
      return current.getDirectoryHandle(member, {create: true});
    },
    keep(id, fileHandle) { handles.set(id, fileHandle); },
    async removeClip(id) {
      try {
        const handle = handles.get(id) || await loadFileHandle(room, id);
        handles.delete(id);
        await ready;
        const path = await stagedPath(handle);
        if (path) await (await current.getDirectoryHandle(path[0])).removeEntry(path[1]);
      } catch {}
    },
    async dispose(remove) {
      await ready;
      clearInterval(heartbeat);
      window.removeEventListener("pagehide", touch);
      handles.clear();
      release?.();
      await held;
      if (remove && root) await prune(room, true).catch(() => {});
    },
  };
}
