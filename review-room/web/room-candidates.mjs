const mergeGapSeconds = 25;
const maxExtendedSeconds = 90;
const searchSeconds = 10;
const extraSeconds = 15;
const minExplosionScore = 0.05;
const minSignalSeconds = 0.2;
// A frame index converted to seconds and back can land just above an integer.
const roundingTolerance = 1e-9;

function hasExplosionSignal({grenadeScores, frameSeconds, scoreFrames, audioOffset = 0}, start, end) {
  if (!grenadeScores) return false;
  const frameAt = time => Math.ceil((time - audioOffset) / frameSeconds - roundingTolerance);
  const first = Math.max(0, frameAt(start));
  const limit = Math.min(scoreFrames, frameAt(end));
  let consecutive = 0;
  for (let i = first; i < limit; i++) {
    consecutive = grenadeScores[i] > minExplosionScore ? consecutive + 1 : 0;
    if (consecutive * frameSeconds >= minSignalSeconds) return true;
  }
  return false;
}

export function roomCandidates(record) {
  const clips = [];
  for (const {start, end} of record.candidates) {
    const last = clips.at(-1);
    if (last && start - last.end <= mergeGapSeconds + roundingTolerance &&
        end - last.start <= maxExtendedSeconds + roundingTolerance) {
      last.end = end;
    } else clips.push({start, end});
  }

  return clips.map(({start, end}, index) => {
    const before = clips[index - 1], after = clips[index + 1];
    const left = before ? (before.end + start) / 2 : 0;
    const right = after ? (end + after.start) / 2 : record.duration;
    const padding = Math.min(extraSeconds, (maxExtendedSeconds - (end - start)) / 2);
    if (padding <= 0) return {start, end};
    const head = hasExplosionSignal(record, Math.max(left, start - searchSeconds), start);
    const tail = hasExplosionSignal(record, end, Math.min(right, end + searchSeconds));
    return {
      start: head ? Math.max(left, start - padding) : start,
      end: tail ? Math.min(right, end + padding) : end,
    };
  });
}
