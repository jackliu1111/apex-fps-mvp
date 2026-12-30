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
	h.wait(func(s offlineStatus) bool { return len(s.Jobs) == 2 && s.Jobs[1].Status == "empty" })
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
	if len(result.Jobs) != 3 || result.Jobs[0].Name != "old.mp4" || result.Jobs[1].Name != "new.mp4" || result.Jobs[2].Name != "next.mp4" {
		t.Fatalf("requeued an archived or preexisting recording: %+v", result.Jobs)
	}
}

func TestOfflineMoveQueuedRecording(t *testing.T) {
	for _, mode := range []string{"queued", "ambiguous-then-retry"} {
		t.Run(mode, func(t *testing.T) {
			h := newOfflineTest(t)
			release := make(chan struct{})
			calls := make(chan offlineInput, 8)
			run := func(ctx context.Context, in offlineInput, report func(string, int)) (offlineResult, error) {
				calls <- in
				if in.Name == "busy.mp4" {
					select {
					case <-release:
					case <-ctx.Done():
						return offlineResult{}, ctx.Err()
					}
				}
				if in.Name == "renamed.mp4" {
					report("analyzing", 65)
					return offlineResult{Status: "ready", Count: 1, Duration: 60}, nil
				}
				return offlineResult{Status: "empty"}, nil
			}
			h.launch(run)
			h.start()
			h.add("busy.mp4")
			h.wait(func(s offlineStatus) bool { return len(calls) == 1 })
			<-calls
			old := h.add("queued.mp4")
			queued := h.wait(func(s offlineStatus) bool { return len(s.Jobs) == 2 && s.Jobs[1].Status == "queued" }).Jobs[1]
			if err := os.Mkdir(filepath.Join(h.root, "matches"), 0700); err != nil {
				t.Fatal(err)
			}
			const rel = "matches/renamed.mp4"
			moved := filepath.Join(h.root, filepath.FromSlash(rel))
			if err := os.Rename(old, moved); err != nil {
				t.Fatal(err)
			}
			info, err := os.Stat(moved)
			if err != nil {
				t.Fatal(err)
			}
			// An unrelated file at the original path has identical metadata.
			h.add("queued.mp4")
			if err := os.Chtimes(old, info.ModTime(), info.ModTime()); err != nil {
				t.Fatal(err)
			}
			alias := filepath.Join(h.root, "alias.mp4")
			if mode == "ambiguous-then-retry" {
				if err := os.Link(moved, alias); err != nil {
					t.Skipf("filesystem cannot create test hard links: %v", err)
				}
			}
			close(release)
			settled := func(s offlineStatus) bool {
				return len(s.Jobs) == 2 && (s.Jobs[1].Status == "ready" || s.Jobs[1].Status == "unavailable" || s.Jobs[1].Status == "empty")
			}
			final := h.wait(settled).Jobs[1]
			if mode == "ambiguous-then-retry" {
				if final.Status != "unavailable" || len(calls) != 0 {
					t.Fatal("an ambiguous hard link reached the worker", final)
				}
				if err := os.Remove(alias); err != nil {
					t.Fatal(err)
				}
				if err := h.queue.Retry(offlineTestOrigin, queued.ID); err != nil {
					t.Fatal(err)
				}
				final = h.wait(settled).Jobs[1]
			}
			if final.Status != "ready" || len(calls) != 1 {
				t.Fatalf("moved queued recording did not run exactly once: %+v, calls=%d", final, len(calls))
			}
			in := <-calls
			if !in.Ready || in.RelPath != rel || in.Name != "renamed.mp4" || in.Token != EncodeRelPathToken(rel) ||
				in.ID != queued.ID || final.ID != in.ID || final.Name != in.Name ||
				final.CompletedAt != queued.CompletedAt || in.CompletedAt != queued.CompletedAt {
				t.Fatalf("moved recording lost its first ready time or current source: %+v, %+v", final, in)
			}
			h.launch(run)
			if s := h.queue.TrayStatus(); !s.Enabled || len(s.Jobs) != 2 || s.Jobs[1].ID != final.ID || s.Jobs[1].Status != "ready" {
				t.Fatal("moved record did not survive restart", s)
			}
			h.add("next.mp4")
			h.wait(func(s offlineStatus) bool { return len(s.Jobs) == 3 && s.Jobs[2].Status == "empty" })
			if len(calls) != 1 || (<-calls).Name != "next.mp4" {
				t.Fatal("a moved or completed recording was replayed")
			}
		})
	}
}
