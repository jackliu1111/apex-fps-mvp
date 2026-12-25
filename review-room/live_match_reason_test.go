package main

import (
	"strings"
	"testing"
)

func TestReportCutSanitizesAndPropagatesFailureReason(t *testing.T) {
	r := &room{id: "room1"}
	m := &member{}
	m.ID = "m1"
	m.Name = "Alice"
	baseTime := int64(1798180000000)

	// Failure reason strips Windows & Unix paths and propagates on failed stage
	changed := r.reportCut(m, cutTask{
		ID:          "task-1",
		CompletedAt: baseTime,
		Duration:    60000,
		Stage:       "failed",
		Percent:     40,
		Reason:      `输出目录不可写: open E:\Users\Alice\Apex\clip.mp4 and /Users/alice/video.mp4 failed`,
	})
	if !changed {
		t.Fatal("expected initial failed report to be accepted")
	}
	got := r.cutTask(m.ID, "task-1")
	if got == nil || got.Reason == "" {
		t.Fatalf("expected sanitized reason to be stored, got %+v", got)
	}
	if strings.Contains(got.Reason, `E:\Users`) || strings.Contains(got.Reason, `/Users/alice`) {
		t.Fatalf("reason leaked local path: %q", got.Reason)
	}

	// Non-failure stage clears reason
	changed = r.reportCut(m, cutTask{
		ID:          "task-1",
		CompletedAt: baseTime,
		Duration:    60000,
		Stage:       "done",
		Percent:     100,
		Reason:      "should be stripped",
	})
	if !changed {
		t.Fatal("expected done stage update to apply")
	}
	if got.Reason != "" {
		t.Fatalf("expected reason cleared on done stage, got %q", got.Reason)
	}
}
