package helper

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

func TestOfflineMoveWithinRecordingFolderIsNotANewRecording(t *testing.T) {
	h := newOfflineTest(t)
	runner := func(context.Context, offlineInput, func(string, int)) (offlineResult, error) {
		return offlineResult{Status: "empty"}, nil
	}
	original := h.add("old.mp4")
	h.launch(runner)
	h.start()
	saved := h.add("new.mp4")
	h.wait(func(s offlineStatus) bool { return len(s.Jobs) == 1 && s.Jobs[0].Status == "empty" })
	h.close()
	if err := os.Mkdir(filepath.Join(h.root, "matches"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, source := range []string{original, saved} {
		if err := os.Rename(source, filepath.Join(h.root, "matches", filepath.Base(source))); err != nil {
			t.Fatal(err)
		}
	}
	h.add("next.mp4")
	h.launch(runner)
	result := h.wait(func(s offlineStatus) bool {
		for _, job := range s.Jobs {
			if job.Name == "next.mp4" && job.Status == "empty" {
				return true
			}
		}
		return false
	})
	if len(result.Jobs) != 2 || result.Jobs[0].Name != "new.mp4" || result.Jobs[1].Name != "next.mp4" {
		t.Fatalf("requeued an archived or preexisting recording: %+v", result.Jobs)
	}
}
