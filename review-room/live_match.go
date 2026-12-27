package main

import (
	"regexp"
	"strings"
	"time"
	"unicode/utf8"
)

// One report per source recording. Routes, local paths and filenames never
// enter this channel. The server owns the seat. Progress never assigns groups.
type cutTask struct {
	ID           string `json:"id"`
	Member       string `json:"member"`
	DiscoveredAt int64  `json:"discoveredAt,omitempty"`
	CompletedAt  int64  `json:"completedAt"`
	Duration     int64  `json:"durationMs"`
	Stage        string `json:"stage"`
	Percent      int    `json:"percent"`
	Reason       string `json:"reason,omitempty"`
}

// Translate the watcher's monotonic elapsed time to the room clock. A first
// report may arrive after a reconnect. Never trust wall time or file mtime.
type cutReport struct {
	cutTask
	DiscoveryAgeMs *int64 `json:"discoveryAgeMs"`
}

func (report cutReport) at(now time.Time) cutTask {
	report.DiscoveredAt = 0
	if age := report.DiscoveryAgeMs; age != nil && *age >= 0 && *age <= idleTimeout.Milliseconds() {
		report.DiscoveredAt = now.UnixMilli() - *age
	}
	return report.cutTask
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
	r.cutTasks = append(r.cutTasks, t)
	return true
}

func (r *room) stopCuts(member string) {
	for i := range r.cutTasks {
		task := &r.cutTasks[i]
		if task.Member == member && (task.Stage == "queued" || task.Stage == "analyzing" || task.Stage == "cutting") {
			task.Stage = "stopped"
		}
	}
}
