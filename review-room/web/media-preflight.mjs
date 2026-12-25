import {recordingTimeFromName} from "./recording-time.mjs";

const types = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
};

export function mediaType(name) {
  return types[name.slice(name.lastIndexOf(".")).toLowerCase()];
}

const text = new TextDecoder("ascii");

async function* atoms(read, start, end) {
  while (start + 8 <= end) {
    const bytes = await read(start, Math.min(start + 16, end));
    const header = new DataView(bytes);
    const type = text.decode(bytes.slice(4, 8));
    let size = header.getUint32(0);
    let headerSize = 8;
    if (size === 1) {
      if (bytes.byteLength < 16) return;
      size = Number(header.getBigUint64(8));
      headerSize = 16;
    } else if (size === 0) {
      size = end - start;
    }
    if (size < headerSize || start + size > end) return;
    yield {type, start: start + headerSize, end: start + size};
    start += size;
  }
}

async function findAtom(read, parent, type) {
  for await (const atom of atoms(read, parent.start, parent.end)) {
    if (atom.type === type) return atom;
  }
}

// Read the video track's time scale and decoding-time runs, not the movie
// duration (which can include audio padding). VFR gets the average cadence.
async function mp4Rate(read, media, table) {
  const mdhd = await findAtom(read, media, "mdhd");
  const stts = await findAtom(read, table, "stts");
  if (!mdhd || !stts || stts.end - stts.start < 16 || stts.end - stts.start > 1024 * 1024) return;
  const header = new DataView(await read(mdhd.start, Math.min(mdhd.end, mdhd.start + 24)));
  if (!header.byteLength || header.getUint8(0) > 1) return;
  const scaleOffset = header.getUint8(0) === 1 ? 20 : 12;
  if (header.byteLength < scaleOffset + 4) return;
  const scale = header.getUint32(scaleOffset);
  return frameRateFromSampleTimes(scale, new DataView(await read(stts.start, stts.end)));
}

export function frameRateFromSampleTimes(scale, runs) {
  if (!scale || runs.byteLength < 16 || runs.getUint8(0) !== 0) return;
  const count = runs.getUint32(4);
  if (8 + count * 8 > runs.byteLength) return;
  let frames = 0, ticks = 0;
  for (let i = 0; i < count; i++) {
    const samples = runs.getUint32(8 + i * 8);
    const delta = runs.getUint32(12 + i * 8);
    if (!samples || !delta) return;
    frames += samples;
    ticks += samples * delta;
  }
  if (ticks && Number.isSafeInteger(ticks)) return scale * frames / ticks;
}

async function mp4Info(file) {
  // Cap header seeks even if a file has a long chain of empty atoms.
  let budget = 512;
  const read = (start, end) => {
    if (--budget < 0) throw new Error("视频元数据过多");
    return file.slice(start, end).arrayBuffer();
  };
  const movie = await findAtom(read, {start: 0, end: file.size}, "moov");
  if (!movie) return {};
  for await (const track of atoms(read, movie.start, movie.end)) {
    if (track.type !== "trak") continue;
    const media = await findAtom(read, track, "mdia");
    const handler = media && await findAtom(read, media, "hdlr");
    if (!handler || handler.end - handler.start < 12 ||
        text.decode(await read(handler.start + 8, handler.start + 12)) !== "vide") continue;
    const info = await findAtom(read, media, "minf");
    const table = info && await findAtom(read, info, "stbl");
    if (!table) continue;
    const description = await findAtom(read, table, "stsd");
    let h264 = false;
    if (description) {
      for await (const entry of atoms(read, description.start + 8, description.end)) {
        if (entry.type === "avc1" || entry.type === "avc3") h264 = true;
      }
    }
    return {h264, frameRate: await mp4Rate(read, media, table)};
  }
  return {};
}

// Matroska and WebM declare the default frame duration in nanoseconds.
// Walk EBML headers only within the first MiB, never the media clusters.
function* elements(bytes) {
  for (let pos = 0; pos < bytes.length;) {
    // Each variable-length integer starts with (length − 1) zero bits.
    const idLength = Math.clz32(bytes[pos]) - 23;
    if (idLength > 4 || pos + idLength >= bytes.length) return;
    let id = 0;
    for (let i = 0; i < idLength; i++) id = id * 256 + bytes[pos++];
    const sizeLength = Math.clz32(bytes[pos]) - 23;
    if (sizeLength > 8 || pos + sizeLength > bytes.length) return;
    let size = bytes[pos++] & (255 >> sizeLength);
    for (let i = 1; i < sizeLength; i++) size = size * 256 + bytes[pos++];
    // A Segment can have unknown size (all value bits are 1).
    const end = size === 2 ** (sizeLength * 7) - 1 ? bytes.length : Math.min(bytes.length, pos + size);
    if (pos + size > bytes.length && id !== 0x18538067 && id !== 0x1654ae6b) return;
    yield {id, data: bytes.subarray(pos, end)};
    pos = end;
  }
}

function matroskaRate(bytes) {
  const child = (parent, id) => {
    for (const element of elements(parent)) {
      if (element.id === id) return element.data;
    }
  };
  const unsigned = data => data?.length && data.length <= 8
    ? data.reduce((n, b) => n * 256 + b, 0)
    : 0;
  const segment = child(bytes, 0x18538067);
  const tracks = segment && child(segment, 0x1654ae6b);
  if (!tracks) return;
  for (const {id, data} of elements(tracks)) {
    if (id !== 0xae || unsigned(child(data, 0x83)) !== 1) continue;
    const duration = unsigned(child(data, 0x23e383));
    if (duration) return 1e9 / duration;
  }
}

export async function videoTrackInfo(file, type) {
  try {
    const info = type === "video/mp4" ? await mp4Info(file) : {
      frameRate: matroskaRate(new Uint8Array(await file.slice(0, 1024 * 1024).arrayBuffer())),
    };
    if (!(info.frameRate >= 1 && info.frameRate <= 1000)) delete info.frameRate;
    return info;
  } catch {
    // Unrecognized metadata must not reject media the browser can decode.
    return {};
  }
}

export async function inspectVideo(file) {
  const type = mediaType(file.name);
  if (!type) throw new Error("支持 .mp4、.webm 和 .mkv 原画文件");
  if (!file.size) throw new Error("视频文件为空");
  if (file.size > 2_000_000_000) throw new Error("单个复盘片段不能超过 2 GB");

  const player = document.createElement("video");
  player.preload = "auto";
  const isHelperUrl = Boolean(file.__isLocalHelperCache && file.url);
  if (isHelperUrl) player.crossOrigin = "anonymous";
  const url = isHelperUrl ? file.url : URL.createObjectURL(file.slice(0, file.size, type));
  try {
    const metadata = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("读取视频信息超时")), 12000);
      player.onerror = () => {
        clearTimeout(timer);
        reject(new Error("当前浏览器无法解码此视频"));
      };
      // loadeddata verifies that the browser can decode the first frame.
      player.onloadeddata = () => {
        clearTimeout(timer);
        const {duration, videoWidth: width, videoHeight: height} = player;
        if (!Number.isFinite(duration) || duration <= 0 || !width || !height) {
          reject(new Error("未找到可播放的视频轨道"));
          return;
        }
        resolve({name: file.name, size: file.size, duration, width, height});
      };
      player.src = url;
    });
    const {frameRate, h264} = await videoTrackInfo(file, type);
    const recordingTime = recordingTimeFromName(file.name);
    return {metadata: {...metadata, frameRate, recordingTime}, warning: !h264};
  } finally {
    player.onloadeddata = player.onerror = null;
    player.removeAttribute("src");
    player.load();
    if (!isHelperUrl) URL.revokeObjectURL(url);
  }
}
