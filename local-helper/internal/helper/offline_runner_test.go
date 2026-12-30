package helper

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func newOfflineDemo(t *testing.T) *offlineTest {
	t.Helper()
	h := newOfflineTest(t)
	media, err := os.ReadFile("../../../site/demo-apex-clip.mp4")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(h.root, "实战.mp4"), media, 0600); err != nil {
		t.Fatal(err)
	}
	return h
}

func TestOfflineFailureDiagnostics(t *testing.T) {
	h := newOfflineDemo(t)
	faults := make(chan error, 1)
	worker := func(ctx context.Context, _ offlineInput, _ func(string, int)) (offlineResult, error) {
		select {
		case failure := <-faults:
			return offlineResult{}, failure
		case <-ctx.Done():
			return offlineResult{}, ctx.Err()
		}
	}
	h.launch(worker)
	s := h.queue.TrayStatus()
	id := s.Jobs[0].ID
	for i, code := range []offlineFailure{
		errBrowserStartTimeout, errBrowserStart, errBrowserProfile, errNoBrowser,
		errAnalysisStart, errAnalysisExit, errAnalysisTimeout, errInvalidRecording, errAnalysisFailed,
	} {
		if err := h.queue.enqueue(id, s.WatchRevision, i != 0); err != nil {
			t.Fatal(err)
		}
		if pending := h.queue.TrayStatus().Jobs[0]; pending.ErrorCode != "" || pending.Error != "" {
			t.Fatal("retry retained an old diagnostic", pending)
		}
		faults <- fmt.Errorf("private login %s: %w", h.root, code)
		job := h.wait(func(s offlineStatus) bool { return s.Jobs[0].Status == "failed" }).Jobs[0]
		if job.ErrorCode != code || strings.Contains(job.Error, "private") || !strings.Contains(job.Error, "重试") ||
			strings.Contains(job.Error, "原录像") != (code == errInvalidRecording) {
			t.Fatalf("wrong failure category %q: %+v", string(code), job)
		}
		if i == 0 {
			h.launch(worker)
			srv := &Server{cfg: Config{Token: "tok-143"}, listenAddr: DefaultAddr, scopes: h.scopes, offline: h.queue}
			resp := doReq(t, srv.Handler(), "GET", "/local-api/recordings", nil, nil)
			var view struct {
				Jobs []struct{ ErrorCode, Error string }
			}
			if resp.Code != 200 || json.Unmarshal(resp.Body.Bytes(), &view) != nil || len(view.Jobs) != 1 ||
				view.Jobs[0].ErrorCode != "browser_start_timeout" || view.Jobs[0].Error != job.Error {
				t.Fatal("startup diagnostic lost on restart", resp.Body)
			}
		}
	}
}
