import {scheduleFileRead} from './media-read-source.mjs';

const valid = value => Number.isFinite(value) && value > 0;
const needsDuration = job => ['unanalyzed', 'queued', 'analyzing'].includes(job.status) && !valid(job.duration);
const version = (job, revision) => [revision, job.id, job.size, job.modTimeMs].join(':');

// A long MP4's sample table can dwarf the duration field. Follow declared
// top-level box sizes to moov, with at most one extra read past mdat.
async function movieHeaderDuration(file, head, signal) {
  let view = head, base = 0;
  for (let offset = 0; offset + 16 <= file.size;) {
    if (offset + 16 > base + view.byteLength) {
      if (base) return;
      base = offset;
      const tail = await scheduleFileRead(file, base, Math.min(file.size, base + head.byteLength), {signal});
      view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
    }
    const pos = offset - base, small = view.getUint32(pos);
    const header = small === 1 ? 16 : 8;
    const size = small === 1 ? Number(view.getBigUint64(pos + 8)) : small;
    if (size < header || size > file.size - offset) return;
    if (view.getUint32(pos + 4) === 0x6d6f6f76) { // moov
      if (offset + size <= head.byteLength) return; // Fully parsed above, but no video.
      const start = pos + header;
      if (view.getUint32(start + 4) !== 0x6d766864) return; // mvhd
      const version = view.getUint8(start + 8), length = view.getUint32(start);
      if (version > 1 || length > size - header || length < (version ? 120 : 108)) return;
      const timescale = view.getUint32(start + (version ? 28 : 20));
      const ticks = version ? Number(view.getBigUint64(start + 32)) : view.getUint32(start + 24);
      if (Number.isSafeInteger(ticks) && (version || ticks !== 0xffffffff)) return ticks / timescale;
      return;
    }
    offset += size;
  }
}

async function probe(MB, file, signal) {
  // Limit both helper I/O and parser allocation. The streaming demuxer can
  // otherwise allocate a whole sample table before it asks us to fetch it.
  const length = Math.min(16 * 1024, Math.floor(file.size / 3));
  const head = await scheduleFileRead(file, 0, length, {signal});
  const source = new MB.BufferSource(head);
  const input = new MB.Input({source, formats: [MB.MP4, MB.QTFF, MB.MATROSKA, MB.WEBM]});
  try {
    const video = await input.getPrimaryVideoTrack();
    if (await input.getFormat() instanceof MB.MatroskaInputFormat) {
      // In the pinned Mediabunny, getFirstTimestamp needs the entire first
      // cluster. Only use the already parsed Segment Info for this label.
      return video?._backing?.internalTrack?.segment?.duration / video?.timeResolution;
    }
    if (!video) return movieHeaderDuration(file, new DataView(head.buffer, head.byteOffset, head.byteLength), signal);
    const origin = Math.max(0, await video.getFirstTimestamp());
    return await video.computeDuration() - origin;
  } finally {
    input.dispose();
  }
}

export function createRecordingDurations({MB, recordings, onChange}) {
  let entries = new Map(), active, disposed = false;

  async function drain() {
    if (active) return;
    while ((active = [...entries.values()].find(entry => !entry.scope))) {
      const {job, revision} = active;
      const scope = active.scope = new AbortController();
      const timer = setTimeout(() => scope.abort(), 4000);
      let seconds;
      try {
        const file = recordings.file(job, revision, {signal: scope.signal});
        seconds = await probe(MB, file, scope.signal);
      } catch {
        // Wait for the helper's authoritative duration. Progress events must
        // not keep probing an unreadable recording.
      } finally {
        clearTimeout(timer);
      }
      if (!scope.signal.aborted && valid(seconds)) {
        active.seconds = seconds;
        onChange();
      }
    }
  }

  return {
    get(job, revision) {
      if (valid(job.duration)) return job.duration;
      if (needsDuration(job)) return entries.get(version(job, revision))?.seconds;
    },
    update({enabled, available, jobs, watchRevision}) {
      if (disposed) return;
      const next = new Map();
      if (available && enabled !== false) {
        for (const job of jobs) {
          if (!needsDuration(job)) continue;
          const key = version(job, watchRevision);
          next.set(key, entries.get(key) ?? {job, key, revision: watchRevision});
        }
      }
      entries = next;
      if (active && !entries.has(active.key)) active.scope.abort();
      void drain();
    },
    dispose() {
      disposed = true;
      entries.clear();
      active?.scope.abort();
    },
  };
}
