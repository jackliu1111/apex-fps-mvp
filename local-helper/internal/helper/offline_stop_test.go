package helper

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func offlineStopPending(t *testing.T, s offlineStatus) bool {
	t.Helper()
	data, err := json.Marshal(s)
	var public struct {
		StopPending bool `json:"stopPending"`
	}
	if err != nil || json.Unmarshal(data, &public) != nil {
		t.Fatal("cannot read local stop status")
	}
	return public.StopPending
}

// Keep a stale enabled checkpoint available for a later restart and prevent
// replacement without requiring elevated privileges or a platform-specific lock.
func blockOfflineCheckpoint(t *testing.T, h *offlineTest) func() {
	t.Helper()
	path := h.config + ".offline.json"
	saved := path + ".locked"
	if err := os.Rename(path, saved); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	return func() {
		if err := os.Remove(path); err != nil {
			t.Fatal("queue modified an unrelated directory", err)
		}
		if err := os.Rename(saved, path); err != nil {
			t.Fatal(err)
		}
	}
}

func TestOfflineStopMustRetryUntilSaved(t *testing.T) {
	for _, via := range []string{"tray", "web"} {
		t.Run(via, func(t *testing.T) {
			h := newOfflineTest(t)
			cancelled := make(chan struct{})
			h.launch(func(ctx context.Context, input offlineInput, report func(string, int)) (offlineResult, error) {
				report("cutting", 60)
				<-ctx.Done()
				close(cancelled)
				return offlineResult{}, ctx.Err()
			})
			h.start()
			h.add("busy.mp4")
			h.wait(func(s offlineStatus) bool { return len(s.Jobs) == 1 && s.Jobs[0].Status == "cutting" })
			restore := blockOfflineCheckpoint(t, h)
			web := func() error { return h.queue.Stop(offlineTestOrigin) }
			first, retry := web, h.queue.TrayStop
			if via == "tray" {
				first, retry = retry, first
			}
			if first() == nil {
				t.Fatal("reported success before saving stop")
			}
			select {
			case <-cancelled:
			case <-time.After(3 * time.Second):
				t.Fatal("worker did not stop during write failure")
			}
			if retry() == nil {
				t.Fatal("repeated stop returned success while the enabled record was still on disk")
			}
			for _, s := range []offlineStatus{h.queue.TrayStatus(), h.queue.Status(offlineTestOrigin)} {
				if s.Enabled || !offlineStopPending(t, s) || !strings.Contains(s.Error, "停止") || s.Jobs[0].Status != "review" {
					t.Fatal("unsaved stop missing", s)
				}
			}
			const other = "http://localhost:18936"
			if h.queue.Start(offlineTestOrigin) == nil || h.queue.Start(other) == nil || h.queue.Stop(other) == nil {
				t.Fatal("pending revocation was bypassed")
			}
			if s := h.queue.Status(other); !s.Locked || s.Enabled || len(s.Jobs) != 0 || s.Folder != "" || offlineStopPending(t, s) {
				t.Fatal("other origin received private state", s)
			}
			restore()
			if err := retry(); err != nil {
				t.Fatal(err)
			}
			if s := h.queue.TrayStatus(); s.Enabled || offlineStopPending(t, s) || s.Error != "" {
				t.Fatal("retry did not persist stop", s)
			}
			h.launch(offlineNeverRun(t))
			if s := h.queue.TrayStatus(); s.Enabled || offlineStopPending(t, s) || len(s.Jobs) != 1 || s.Jobs[0].Status != "review" {
				t.Fatal("restart changed a revoked task", s)
			}
		})
	}
}

func offlineNeverRun(t *testing.T) offlineWorker {
	return func(ctx context.Context, input offlineInput, report func(string, int)) (offlineResult, error) {
		t.Error("revoked recording was processed")
		return offlineResult{}, ctx.Err()
	}
}

func TestOfflineStopRestartBeforeCheckpointRetry(t *testing.T) {
	h := newOfflineTest(t)
	h.launch(offlineNeverRun(t))
	h.start()
	restore := blockOfflineCheckpoint(t, h)
	if h.queue.TrayStop() == nil {
		t.Fatal("stop silently skipped a blocked checkpoint")
	}
	h.close()
	restore()
	h.add("after-stop.mp4")
	h.launch(offlineNeverRun(t))
	if s := h.queue.TrayStatus(); s.Enabled || len(s.Jobs) > 0 {
		t.Fatal("restored stale consent after failed stop", s)
	}
	if err := h.queue.TrayStop(); err != nil {
		t.Fatal(err)
	}
	h.start()
	h.close()
	h.launch(offlineNeverRun(t))
	if s := h.queue.TrayStatus(); !s.Enabled || len(s.Jobs) != 0 {
		t.Fatal("explicit reauthorization did not create a fresh baseline", s)
	}
}

func TestOfflineStopReadOnlyConfigDirectory(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("directory mode bits do not model a Windows sharing violation")
	}
	h := newOfflineTest(t)
	h.launch(offlineNeverRun(t))
	h.start()
	dir := filepath.Dir(h.config)
	if err := os.Chmod(dir, 0500); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(dir, 0700)
	if f, err := os.CreateTemp(dir, "permission-check-*"); err == nil {
		f.Close()
		os.Remove(f.Name())
		t.Skip("directory is writable despite mode bits")
	}
	if err := h.queue.Stop(offlineTestOrigin); err == nil {
		t.Fatal("stop ignored a read-only config directory")
	}
	h.close()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	h.launch(offlineNeverRun(t))
	if s := h.queue.TrayStatus(); s.Enabled {
		t.Fatal("stale record resumed after directory became writable", s)
	}
}
