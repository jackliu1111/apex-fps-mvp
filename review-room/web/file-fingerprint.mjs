const sliceSize = 4 * 1024 ** 2;
const digestSize = 32;

// Hash every byte using bounded slices. Hash the ordered digests to bind
// the source without reading the entire video into the JS heap.
export async function fingerprintVideo(file, onProgress) {
  if (!globalThis.crypto?.subtle) {
    throw new Error("请通过 HTTPS 打开复盘房以校验原文件");
  }
  const digests = new Uint8Array(Math.ceil(file.size / sliceSize) * digestSize);
  for (let offset = 0; offset < file.size; offset += sliceSize) {
    const bytes = await file.slice(offset, offset + sliceSize).arrayBuffer();
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    onProgress?.(offset + bytes.byteLength);
    digests.set(new Uint8Array(digest), (offset / sliceSize) * digestSize);
  }
  const combined = await crypto.subtle.digest("SHA-256", digests);
  return Array.from(new Uint8Array(combined), byte => byte.toString(16).padStart(2, "0")).join("");
}
