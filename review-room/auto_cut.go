package main

import (
	"fmt"
	"math"
	"time"
)

type cutRange struct {
	TaskID         string `json:"taskId,omitempty"`
	Start          int64  `json:"startMs"`
	End            int64  `json:"endMs"`
	RequestedStart *int64 `json:"requestedStartMs,omitempty"`
	RequestedEnd   *int64 `json:"requestedEndMs,omitempty"`
	Offset         int    `json:"offsetMinutes"`
}

func (c *clip) fightInterval() (start, end int64) {
	cut := c.AutoCut
	origin := c.RecordingTime.At - cut.Start
	if cut.RequestedStart != nil {
		return origin + *cut.RequestedStart, origin + *cut.RequestedEnd
	}
	return c.RecordingTime.At, origin + cut.End
}

func cutClock(ms int64) string {
	seconds := ms / 1000
	if seconds >= 3600 {
		return fmt.Sprintf("%02d:%02d:%02d", seconds/3600, seconds/60%60, seconds%60)
	}
	return fmt.Sprintf("%02d:%02d", seconds/60, seconds%60)
}

// Registration holds the room lock. Never move an existing clip or rename a group.
func (r *room) groupCut(c *clip, cut *cutRange) {
	if cut == nil || cut.Start < 0 || cut.End <= cut.Start || cut.End > 7*86400000 || cut.Offset < -840 || cut.Offset > 840 || math.Abs(float64(cut.End-cut.Start)-c.Duration*1000) > 1000 {
		return
	}
	if start, end := cut.RequestedStart, cut.RequestedEnd; start != nil || end != nil {
		if start == nil || end == nil || *start < cut.Start || *end > cut.End || *end <= *start {
			return
		}
	}
	c.AutoCut = cut
	c.DisplayName = fmt.Sprintf("%s · %s–%s", c.UploaderName, cutClock(cut.Start), cutClock(cut.End))
	match := 0
	if cut.TaskID != "" {
		task := r.cutTask(c.Uploader, cut.TaskID)
		if task == nil || cut.End > task.Duration+1000 {
			return
		}
		match = task.Match
		c.RecordingTime = &recordingTime{At: task.CompletedAt - task.Duration + cut.Start, Source: "live_start"}
	} else if c.RecordingTime == nil || c.RecordingTime.Source != "filename_start" {
		return
	}
	at, until := c.fightInterval()
	target := ""
	for _, g := range r.groups {
		if !g.automatic || g.match != match {
			continue
		}
		start, end, longest := at, until, until-at
		members := 0
		for _, old := range r.clips {
			if old.GroupID != g.ID {
				continue
			}
			if old.AutoCut == nil || old.RecordingTime == nil || old.Uploader == c.Uploader || old.GroupingLocked || old.removing {
				members = 0
				break
			}
			members++
			oldStart, oldEnd := old.fightInterval()
			start = max(start, oldStart)
			end = min(end, oldEnd)
			longest = max(longest, oldEnd-oldStart)
		}
		if members == 0 || (end-start)*5 < longest*3 {
			continue
		}
		if target != "" {
			return
		} // ambiguous
		target = g.ID
	}
	if target == "" {
		if len(r.groups) >= maxRoomClips {
			return
		}
		target = randomID(12)
		local := time.UnixMilli(at).In(time.FixedZone("", cut.Offset*60))
		name := local.Format("01/02 15:04") + " · 战斗"
		if match != 0 {
			if r.fightCounts == nil {
				r.fightCounts = make(map[int]int)
			}
			r.fightCounts[match]++
			name = fmt.Sprintf("第 %d 局 · 战斗 %02d · %s", match, r.fightCounts[match], local.Format("15:04"))
		}
		r.groups = append(r.groups, clipGroup{ID: target, Name: name, automatic: true, match: match})
	}
	c.GroupID = target
	r.usesArrangement = true
	r.orderByGroup()
}
