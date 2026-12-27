const pad = n => String(n).padStart(2, "0");
const output = "ApexLocalCut";
const marker = ".apex-local-cut-v1";
const create = {create: true};
const lockRetryDelays = [150, 400, 900, 1800, 3000];

function clock(seconds) {
  return [seconds / 3600, seconds / 60 % 60, seconds % 60].map(n => pad(Math.floor(n))).join("-");
}

export function stem(name) {
  const text = name.replace(/\.[^.]+$/, "").replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, "_")
    .replace(/^\.+/, "_").replace(/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?=\.|$)/i, "_$&");
  // The stem appears twice in Windows paths. Leave room for the date, version and time codes.
  const {read} = new TextEncoder().encodeInto(text, new Uint8Array(80));
  return text.slice(0, read).replace(/[. ]+$/, "") || "Recording";
}

export function clipName(name, index, clip) {
  return stem(name) + "__F" + pad(index + 1) + "__" + clock(clip.start) + "_" + clock(clip.end) + ".mp4";
}

export function clipProblem(result) {
  if (result.verificationError) return result.verificationError;
  if (!result.saved || !result.artifact) return "成片未成功保存";
  if (result.bytes > 2_000_000_000) return "超过 2 GB，仅保存在本地";
  const expected = result.actualEnd - result.actualStart;
  if (!(result.measuredDuration > 0 && Math.abs(result.measuredDuration - expected) <= 1)) return "成片时长校验失败";
  if (result.actualStart > result.start + 1e-6 || result.actualEnd < result.end - 1e-6) return "成片未覆盖完整选片";
  return null;
}

export function cutMetadata(time, requested, clip = requested) {
  const startMs = Math.round(clip.start * 1000), endMs = Math.round(clip.end * 1000);
  const offsetMinutes = -new Date(time.start + startMs).getTimezoneOffset();
  return {autoCut: {taskId: time.id, startMs, endMs, offsetMinutes,
    requestedStartMs: Math.round(requested.start * 1000), requestedEndMs: Math.round(requested.end * 1000)}};
}

// Adapt nested paths to the existing stable-write watcher. Only leaf names go into exports.
export async function* recordings(root, signal, prefix = "") {
  for await (const [name, entry] of root.entries()) {
    signal.throwIfAborted();
    if (name.startsWith(".")) continue;
    if (entry.kind === "directory") {
      if (/^(_recording|_recording_obs|apexlocalcut|highlights|\$recycle.bin|system volume information)$/i.test(name)) continue;
      yield* recordings(entry, signal, prefix + name + "/");
    } else if (!/__F\d+__|_未完成|_(击杀|击倒|剪辑|助攻|助攻击倒|冠军|倒地|被扶起|被复活|成盒|死亡)\d+\./i.test(name)) {
      yield [prefix + name, entry];
    }
  }
}

async function lookup(action) {
  try { return await action(); }
  catch (error) { if (error.name !== "NotFoundError") throw error; }
}

function isLocked(error) {
  return error.code === "file_locked" || error.name === "NoModificationAllowedError" || error.name === "InvalidModificationError";
}

function waitForRetry(ms, signal) {
  return new Promise((resolve, reject) => {
    const cancel = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    signal?.addEventListener("abort", cancel, {once: true});
  });
}

async function writeText(getHandle, text, {signal, delays, probe = false}) {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    let writer;
    try {
      const handle = await getHandle();
      signal?.throwIfAborted();
      writer = await handle.createWritable();
      signal?.throwIfAborted();
      await writer.write(text);
      signal?.throwIfAborted();
      if (probe) await writer.abort();
      else await writer.close();
      return;
    } catch (error) {
      await writer?.abort().catch(() => {});
      signal?.throwIfAborted();
      if (!isLocked(error) || attempt >= delays.length) throw error;
      await waitForRetry(delays[attempt], signal);
    }
  }
}

export async function openOutput(root, {signal, delays = lockRetryDelays.slice(0, 2)} = {}) {
  if (/^(_recording|_recording_obs|apexlocalcut|highlights)$/i.test(root.name)) throw Error("请选原始录像目录，不能监听成片目录");
  signal?.throwIfAborted();
  try {
    const existing = await lookup(() => root.getDirectoryHandle(output));
    signal?.throwIfAborted();
    const dir = existing ?? await root.getDirectoryHandle(output, create);
    // Finish marking a newly created folder even if the watch stopped during creation.
    const handle = existing ? await lookup(() => dir.getFileHandle(marker)) : await dir.getFileHandle(marker, create);
    if (!handle) throw Error("已有同名 ApexLocalCut 目录，未写入。请更换录像目录。");
    // The helper's marker is virtual. Abort a real staged write in both paths, leaving the marker untouched.
    const probeHandle = () => handle.__isLocalHelper ? dir.getFileHandle("write-check.tmp", create) : handle;
    await writeText(probeHandle, "1", {probe: true, signal, delays});
    return dir;
  } catch (error) {
    signal?.throwIfAborted();
    if (isLocked(error) || error.name === "NotAllowedError" || error.code === "dir_not_writable") {
      throw new Error("无法写入 ApexLocalCut 目录。请检查读写权限、文件占用或更换录像目录。", {cause: error});
    }
    throw error;
  }
}

export async function newRecordingDirectory(root, name, time) {
  const date = new Date(time?.start ?? Date.now());
  const day = [date.getFullYear(), pad(date.getMonth()+1), pad(date.getDate())].join("-");
  const parent = await root.getDirectoryHandle(day, create);
  for (let n = 1; n <= 999; n++) {
    const key = stem(name) + (n === 1 ? "" : "__v" + pad(n));
    if (!await lookup(() => parent.getDirectoryHandle(key))) return parent.getDirectoryHandle(key, create);
  }
  throw Error("同名目录过多，无法保存");
}

// On Windows the helper already retries atomic replacement for about 2.3 s per commit.
export async function saveManifest(dir, data, {signal, delays = dir.__isLocalHelper ? [400] : lockRetryDelays} = {}) {
  await writeText(() => dir.getFileHandle("manifest.json", create), JSON.stringify(data, null, 2), {signal, delays});
}
