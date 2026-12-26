// Shared with the receiver worker. A tab holds a shared lock for its whole
// session, including periods when the player is paused or has no open files.
export const cacheRootName = "apex-review-room";
export const roomLock = room => cacheRootName + "/" + room;
export const memberLock = (room, member) => roomLock(room) + "/" + member;

export async function inspectBrowserCache({clear = false, storage = navigator.storage, locks = navigator.locks} = {}) {
  if (!storage?.getDirectory || !locks?.request) return null;
  const result = {clips: 0, bytes: 0, busyRooms: 0, removed: 0};
  let root;
  try {
    root = await (await storage.getDirectory()).getDirectoryHandle(cacheRootName);
  } catch (error) {
    if (error.name === "NotFoundError") return result;
    throw error;
  }

  for await (const [room, roomDir] of root) {
    if (roomDir.kind !== "directory") continue;
    await locks.request(roomLock(room), {ifAvailable: true}, async lock => {
      if (!lock) {
        result.busyRooms++;
        return;
      }
      for await (const member of roomDir.values()) {
        if (member.kind !== "directory") continue;
        for await (const [id, clip] of member) {
          if (clip.kind !== "directory") continue;
          const files = [];
          for await (const file of clip.values()) files.push(file);
          // Only a receiver's bitmap and media belong to this cache. Never
          // touch the upload queue, preferences or user-selected directories.
          if (!files.some(file => file.name === "bitmap") || files.length > 2 ||
              files.some(file => file.kind !== "file")) continue;
          if (clear) {
            await member.removeEntry(id, {recursive: true});
            result.removed++;
          } else {
            for (const file of files) result.bytes += (await file.getFile()).size;
            result.clips++;
          }
        }
      }
    });
  }
  return result;
}
