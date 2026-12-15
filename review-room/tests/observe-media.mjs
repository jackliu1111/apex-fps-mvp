// Reconstruct the wire state independently of the UI and OPFS for assertions.
export function observeMedia(snapshot, frame) {
  if (frame.members) return frame;
  if (!snapshot) return snapshot;
  if (frame.type === "media_progress") {
    for (const clip of snapshot.clips) {
      if (frame.progress[clip.id]) clip.progress = frame.progress[clip.id];
    }
  } else if (frame.type === "chunk_ready") {
    const clip = snapshot.clips.find(c => c.id === frame.clipId);
    if (clip) clip.ready[frame.index] = true;
  }
  return snapshot;
}
