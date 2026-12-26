package main

import (
	"fmt"
	"math"
)

type cutRange struct {
	TaskID         string `json:"taskId,omitempty"`
	Start          int64  `json:"startMs"`
	End            int64  `json:"endMs"`
	RequestedStart *int64 `json:"requestedStartMs,omitempty"`
	RequestedEnd   *int64 `json:"requestedEndMs,omitempty"`
	Offset         int    `json:"offsetMinutes"`
}

func cutClock(ms int64) string {
	seconds := ms / 1000
	if seconds >= 3600 {
		return fmt.Sprintf("%02d:%02d:%02d", seconds/3600, seconds/60%60, seconds%60)
	}
	return fmt.Sprintf("%02d:%02d", seconds/60, seconds%60)
}

// Cut offsets locate the original moment and set the first playback position.
// Neither a recording timestamp nor an offset decides where the clip goes.
func (c *clip) describeCut(cut *cutRange) {
	if cut == nil || len(cut.TaskID) > 64 || cut.Start < 0 || cut.End <= cut.Start || cut.End > 7*86400000 || cut.Offset < -840 || cut.Offset > 840 || math.Abs(float64(cut.End-cut.Start)-c.Duration*1000) > 1000 {
		return
	}
	if start, end := cut.RequestedStart, cut.RequestedEnd; start != nil || end != nil {
		if start == nil || end == nil || *start < cut.Start || *end > cut.End || *end <= *start {
			return
		}
	}
	c.AutoCut = cut
	c.DisplayName = fmt.Sprintf("%s · %s–%s", c.UploaderName, cutClock(cut.Start), cutClock(cut.End))
}
