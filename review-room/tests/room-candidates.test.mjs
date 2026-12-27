import {test} from "node:test";
import assert from "node:assert/strict";
import {roomCandidates} from "../../site/room-candidates.mjs";

const range = (start, end) => ({start, end});

function recording(candidates, duration = 200) {
  const frameSeconds = 0.04;
  const scoreFrames = Math.ceil(duration / frameSeconds);
  return {duration, candidates, frameSeconds, scoreFrames, grenadeScores: new Float32Array(scoreFrames)};
}

test("nearby exchanges stay together without joining distant fights or recordings", () => {
  const first = recording([range(5, 20), range(45, 56), range(81.04, 98)]);
  const second = recording([range(102, 117)]);
  assert.deepEqual(roomCandidates(first), [range(5, 56), range(81.04, 98)]);
  assert.deepEqual(roomCandidates(second), [range(102, 117)]);
  assert.deepEqual(first.candidates, [range(5, 20), range(45, 56), range(81.04, 98)]);
});

test("frame conversion keeps the inclusive gap, duration and five-frame blast boundaries", () => {
  const frame = i => i * 0.04;
  const gap = [range(1, frame(254) + 5), range(frame(1129) - 5, 68)];
  assert.deepEqual(roomCandidates(recording(gap)), [range(1, 68)]);
  const span = [range(frame(265) - 5, frame(1015) + 5), range(frame(1715) - 5, frame(2265) + 5)];
  assert.deepEqual(roomCandidates(recording(span)), [range(span[0].start, span[1].end)]);
  const record = recording([range(frame(230) - 5, frame(280) + 5)]);
  record.grenadeScores.fill(0.1, 405, 410);
  assert.deepEqual(roomCandidates(record), [range(record.candidates[0].start, record.candidates[0].end + 15)]);
});

test("a chain stops at 90 seconds and a longer original candidate stays whole", () => {
  const record = recording([range(2, 30), range(45, 70), range(80, 92), range(105, 120), range(140, 247)], 250);
  record.grenadeScores.fill(0.25);
  assert.deepEqual(roomCandidates(record), [range(2, 92), range(98.5, 130), range(140, 247)]);
});

test("only sustained explosion scores outside the clip add context, never a new candidate", () => {
  const record = recording([]);
  record.grenadeScores.fill(0.12, 300, 305);
  record.grenadeScores.fill(0.13, 800, 804);
  record.grenadeScores.fill(0.19, 805, 809);
  assert.deepEqual(roomCandidates(record), []);
  record.candidates = [range(20, 30)];
  assert.deepEqual(roomCandidates(record), [range(5, 30)]);
  record.grenadeScores.fill(0.025);
  assert.deepEqual(roomCandidates(record), [range(20, 30)]);
  record.grenadeScores = null;
  assert.deepEqual(roomCandidates(record), [range(20, 30)]);
});

test("the opening and closing examples keep the identified moments in their own fights", () => {
  const opening = recording([range(271.72, 327.28), range(355.28, 366.24)], 530);
  opening.grenadeScores.fill(0.137, 6625, 6640);
  assert.deepEqual(roomCandidates(opening)[0], range(256.72, 327.28));
  const closing = recording([range(429.2, 440), range(450.32, 465.88)], 565);
  closing.grenadeScores.fill(0.086, 11823, 11836);
  assert.deepEqual(roomCandidates(closing), [range(429.2, 480.88)]);
});

test("audio offset and actual score count constrain the edge search", () => {
  const record = recording([range(25, 45)]);
  record.audioOffset = 5;
  record.grenadeScores.fill(0.1, 250, 255);
  record.grenadeScores.fill(0.1, 1050, 1080);
  record.scoreFrames = 1050;
  assert.deepEqual(roomCandidates(record), [range(10, 45)]);
  record.audioOffset = 0;
  assert.deepEqual(roomCandidates(record), [range(25, 45)]);
});

test("extra context respects the source, neighboring clips and the 90 second budget", () => {
  const record = recording([range(4, 31), range(57, 115), range(140, 215)], 220);
  record.grenadeScores.fill(0.08);
  assert.deepEqual(roomCandidates(record), [range(0, 44), range(44, 127.5), range(132.5, 220)]);
});
