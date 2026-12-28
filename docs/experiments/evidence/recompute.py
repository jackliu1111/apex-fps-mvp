"""Recompute observer-side timings from the archived Windows run, offline."""
import json
from pathlib import Path

data = json.loads(Path(__file__).with_name("timing.json").read_text())
events = data["events"]
start = data["start"]
base = events[0][2]
clips = data["clips"]


def reached(samples, target):
    return next(t for t, _, count in samples if count >= target)


analysis = next(t for t, stage, _ in events if stage.endswith("analyzing:0"))
cut = next(t for t, stage, _ in events if stage.endswith("cutting:0"))
first = reached(events, base + 1)
last = reached(events, base + len(clips))
assert start <= analysis < cut <= first <= last
print("long ms: queued, analysis duration, first registered, last registered")
print(events[0][0] - start, cut - analysis, first - start, last - start)
print("clips, bytes, seconds", len(clips), sum(x for x, _ in clips),
      round(sum(y for _, y in clips), 3))

bg = data["backgroundEvents"]
origin = data["backgroundStart"]
print("background ms: queued, both registered, last sample")
print(bg[0][0] - origin, reached(bg, 2) - origin, bg[-1][0] - origin)
