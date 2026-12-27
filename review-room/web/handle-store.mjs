const DB_NAME = "apex-review-room-handles-v1";
const STORE_NAME = "handles";

function openDB() {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

const keyFor = (roomId, clipId) => `${roomId}:${clipId}`;

export async function readSavedFile(handle, {prompt = false, timeoutMs = 2000} = {}) {
  let timer;
  try {
    if (prompt && await handle.requestPermission({mode: "read"}) !== "granted") return {};
    const expired = new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); });
    if (!prompt) {
      const access = await Promise.race([handle.queryPermission({mode: "read"}), expired]);
      if (access === "prompt") return {needsPermission: true};
      if (access !== "granted") return {};
    }
    const file = await Promise.race([handle.getFile(), expired]);
    return file ? {file} : {};
  } catch {
    return {};
  } finally {
    clearTimeout(timer);
  }
}

export async function saveFileHandle(roomId, clipId, handle) {
  if (!roomId || !clipId || !handle) return;
  const db = await openDB();
  if (!db) return;
  await new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put({roomId, clipId, handle, savedAt: Date.now()}, keyFor(roomId, clipId));
      tx.oncomplete = tx.onerror = tx.onabort = () => { db.close(); resolve(); };
    } catch {
      db.close();
      resolve();
    }
  });
}

export async function loadFileHandle(roomId, clipId) {
  if (!roomId || !clipId) return null;
  const db = await openDB();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(keyFor(roomId, clipId));
      req.onsuccess = () => { const h = req.result?.handle || null; db.close(); resolve(h); };
      req.onerror = () => { db.close(); resolve(null); };
    } catch {
      db.close();
      resolve(null);
    }
  });
}

export async function loadRoomHandles(roomId) {
  const db = await openDB();
  const handles = new Map();
  if (!db) return handles;
  try {
    const tx = db.transaction(STORE_NAME, "readonly");
    const range = IDBKeyRange.bound(roomId + ":", roomId + ":\uffff");
    const req = tx.objectStore(STORE_NAME).getAll(range);
    await new Promise(resolve => {
      req.onsuccess = () => {
        for (const row of req.result) handles.set(row.clipId, row.handle);
        resolve();
      };
      req.onerror = resolve;
    });
  } catch {
    return handles;
  } finally {
    db.close();
  }
  return handles;
}

export async function removeFileHandle(roomId, clipId) {
  if (!roomId || !clipId) return;
  const db = await openDB();
  if (!db) return;
  await new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(keyFor(roomId, clipId));
      tx.oncomplete = tx.onerror = tx.onabort = () => { db.close(); resolve(); };
    } catch {
      db.close();
      resolve();
    }
  });
}

export async function clearRoomHandles(roomId) {
  if (!roomId) return;
  const db = await openDB();
  if (!db) return;
  await new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const req = store.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        if (String(cursor.key).startsWith(`${roomId}:`)) cursor.delete();
        cursor.continue();
      };
      tx.oncomplete = tx.onerror = tx.onabort = () => { db.close(); resolve(); };
    } catch {
      db.close();
      resolve();
    }
  });
}
