const types = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
};

export function mediaType(name) {
  return types[name.slice(name.lastIndexOf(".")).toLowerCase()];
}

const text = new TextDecoder("ascii");

async function* atoms(file, start, end) {
  while (start + 8 <= end) {
    const bytes = await file.slice(start, Math.min(start + 16, end)).arrayBuffer();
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

async function findAtom(file, parent, type) {
  for await (const atom of atoms(file, parent.start, parent.end)) {
    if (atom.type === type) return atom;
  }
}

async function hasH264(file) {
  const movie = await findAtom(file, {start: 0, end: file.size}, "moov");
  if (!movie) return false;
  // Each video track lists its codec with a four-character sample entry.
  for await (const track of atoms(file, movie.start, movie.end)) {
    if (track.type !== "trak") continue;
    let atom = track;
    for (const type of ["mdia", "minf", "stbl", "stsd"]) {
      atom = await findAtom(file, atom, type);
      if (!atom) break;
    }
    if (!atom) continue;
    for await (const entry of atoms(file, atom.start + 8, atom.end)) {
      if (entry.type === "avc1" || entry.type === "avc3") return true;
    }
  }
  return false;
}

export async function inspectVideo(file) {
  const type = mediaType(file.name);
  if (!type) throw new Error("支持 .mp4、.webm 和 .mkv 原画文件");
  if (!file.size) throw new Error("视频文件为空");
  if (file.size > 2 * 1024 ** 3) throw new Error("单个复盘片段不能超过 2 GB");

  const player = document.createElement("video");
  player.preload = "auto";
  const url = URL.createObjectURL(file.slice(0, file.size, type));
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
    return {
      metadata,
      warning: type !== "video/mp4" || !await hasH264(file).catch(() => false),
    };
  } finally {
    player.onloadeddata = player.onerror = null;
    player.removeAttribute("src");
    player.load();
    URL.revokeObjectURL(url);
  }
}
