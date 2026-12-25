package main

import (
	"regexp"
	"strings"
	"unicode/utf8"
)

// One report per source recording. Routes, local paths and filenames never
// enter this channel. The server owns the seat and match number.
type cutTask struct {
	ID          string `json:"id"`
	Member      string `json:"member"`
	Match       int    `json:"match"`
	CompletedAt int64  `json:"completedAt"`
	Duration    int64  `json:"durationMs"`
	Stage       string `json:"stage"`
	Percent     int    `json:"percent"`
	Reason      string `json:"reason,omitempty"`
}

var (
	winPathPattern  = regexp.MustCompile(`(?i)[a-z]:\\[^\s"'<>|]*|\\\\[^\s"'<>|]+`)
	unixPathPattern = regexp.MustCompile(`/(?:Users|home|var|tmp|private|mnt|Volumes|opt|etc|root)/[^\s"'<>|]*`)
)

func sanitizeCutReason(stage, raw string) string {
	if stage != "failed" && stage != "retry" {
		return ""
	}
	cleaned := strings.TrimSpace(raw)
	if cleaned == "" {
		return ""
	}
	cleaned = strings.NewReplacer("\r", " ", "\n", " ", "\t", " ").Replace(cleaned)
	cleaned = winPathPattern.ReplaceAllString(cleaned, "[path]")
	cleaned = unixPathPattern.ReplaceAllString(cleaned, "[path]")
	cleaned = strings.Join(strings.Fields(cleaned), " ")
	if utf8.RuneCountInString(cleaned) > 80 {
		runes := []rune(cleaned)
		cleaned = string(runes[:80])
	}
	return cleaned
}

func (r *room) cutTask(member, id string) *cutTask {
	for i := range r.cutTasks {
		t := &r.cutTasks[i]
		if t.Member == member && t.ID == id {
			return t
		}
	}
	return nil
}

func (r *room) reportCut(m *member, t cutTask) bool {
	if t.ID == "" || len(t.ID) > 64 || t.Duration < 1 || t.Duration > 86400000 ||
		t.CompletedAt < 946684800000 || t.CompletedAt >= 4102444800000 || t.Percent < 0 || t.Percent > 100 {
		return false
	}
	switch t.Stage {
	case "queued", "analyzing", "cutting", "done", "empty", "failed", "retry", "stopped":
	default:
		return false
	}
	t.Reason = sanitizeCutReason(t.Stage, t.Reason)
	if old := r.cutTask(m.ID, t.ID); old != nil {
		if old.Stage == t.Stage && old.Percent == t.Percent && old.Reason == t.Reason {
			return false
		}
		old.Stage, old.Percent, old.Reason = t.Stage, t.Percent, t.Reason
		return true
	}
	if len(r.cutTasks) >= maxRoomClips*maxMembers {
		return false
	}
	t.Member = m.ID
	t.Match = r.matchRecording(t)
	r.cutTasks = append(r.cutTasks, t)
	return true
}

// Compare against every seat; a chain of near neighbours must not bridge
// unrelated rounds. A late finish needs stronger evidence at the start.
func (t cutTask) matches(other cutTask) bool {
	if t.Member == other.Member {
		return false
	}
	a, b := t.CompletedAt-t.Duration, other.CompletedAt-other.Duration
	gap := max(t.CompletedAt, other.CompletedAt) - min(t.CompletedAt, other.CompletedAt)
	overlap := min(t.CompletedAt, other.CompletedAt) - max(a, b)
	longest := max(t.Duration, other.Duration)
	if gap <= 30000 {
		return overlap*5 >= longest*3
	}
	return gap <= 90000 && max(a, b)-min(a, b) <= 30000 && overlap*5 >= longest*4
}

func (r *room) matchRecording(t cutTask) int {
	eligible := map[int]bool{}
	last := 0
	for _, other := range r.cutTasks {
		last = max(last, other.Match)
		ok, seen := eligible[other.Match]
		eligible[other.Match] = (!seen || ok) && t.matches(other)
	}
	target := 0
	for match, ok := range eligible {
		if !ok {
			continue
		}
		if target != 0 {
			return last + 1
		}
		target = match
	}
	if target == 0 {
		return last + 1
	}
	return target
}

func (r *room) stopCuts(member string) {
	for i := range r.cutTasks {
		task := &r.cutTasks[i]
		if task.Member == member && (task.Stage == "queued" || task.Stage == "analyzing" || task.Stage == "cutting") {
			task.Stage = "stopped"
		}
	}
}
