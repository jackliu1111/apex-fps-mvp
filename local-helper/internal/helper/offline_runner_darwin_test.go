package helper

import (
	"math"
	"os"
	"testing"
)

func TestOfflineIsolatedHome(t *testing.T) {
	if os.Getenv("APEX_TEST_ISOLATED_HOME") != "1" {
		t.Skip("set APEX_TEST_ISOLATED_HOME=1 to run Chrome or Edge with a fresh macOS home")
	}

	t.Setenv("HOME", t.TempDir())
	h := newOfflineDemo(t)
	h.launch(offlineNeverRun(t))
	s := h.queue.TrayStatus()
	if len(s.Jobs) != 1 {
		t.Fatal(s)
	}
	in, err := h.queue.Recording(s.Jobs[0].ID, s.WatchRevision)
	if err != nil {
		t.Fatal(err)
	}
	result, err := (&Server{}).runOfflineAnalysis(t.Context(), in, func(string, int) {})
	if err != nil || result.Status != "ready" {
		t.Fatalf("isolated HOME analysis: status=%q err=%v", result.Status, err)
	}
	actual, err := loadAnalysis(in)
	if err != nil {
		t.Fatal(err)
	}
	for _, clips := range [][]analysisRange{actual.RawCandidates, actual.RoomCandidates} {
		if len(clips) != 1 || math.Abs(clips[0].Start-0.246667) > 0.001 || math.Abs(clips[0].End-11.606667) > 0.001 {
			t.Fatalf("unexpected demo-apex-clip.mp4 candidates under isolated HOME: %v", clips)
		}
	}
}
