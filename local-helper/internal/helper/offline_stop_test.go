package helper

import (
	"context"
	"encoding/json"
	"net/http"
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
			server := &Server{cfg: Config{Token: "tok-143"}, offline: h.queue, scopes: h.scopes}
			if server.beginRoomWatch() {
				t.Fatal("room watch started before the local stop was saved")
			}
			res := doReq(t, http.HandlerFunc(server.handleOfflineCuts), "GET", "/local-api/offline-cuts", nil, map[string]string{"Origin": other})
			var view offlineView
			if res.Code != 200 || json.Unmarshal(res.Body.Bytes(), &view) != nil || !view.Locked || view.Folder != "" {
				t.Fatal("offline API exposed the locked folder", res.Code, res.Body.String())
			}
			restore()
			if err := retry(); err != nil {
				t.Fatal(err)
			}
			if s := h.queue.TrayStatus(); s.Enabled || offlineStopPending(t, s) || s.Error != "" {
				t.Fatal("retry did not persist stop", s)
			}
			if !server.beginRoomWatch() {
				t.Fatal("room watch still blocked after a successful stop")
			}
			server.endRoomWatch()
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

func TestOfflineStopPreservesEditedOrReplacedFiles(t *testing.T) {
	for _, mode := range []string{"edit-queue", "replace-queue", "edit-grant", "replace-grant"} {
		t.Run(mode, func(t *testing.T) {
			h := newOfflineTest(t)
			h.launch(offlineNeverRun(t))
			h.start()
			grant := strings.HasSuffix(mode, "grant")
			replace := strings.HasPrefix(mode, "replace")
			path := h.config + ".offline.json"
			if grant {
				files, err := filepath.Glob(filepath.Join(filepath.Dir(h.config), ".offline-grant-*"))
				if err != nil || len(files) != 1 {
					t.Fatalf("expected one consent file, got %v, %v", files, err)
				}
				path = files[0]
			}
			before, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			changed := append([]byte(nil), before...)
			if replace {
				if grant {
					// Windows does not permit moving a held consent file.
					h.close()
				}
				if err := os.Rename(path, path+".original"); err != nil {
					t.Fatal(err)
				}
			} else {
				changed[len(changed)-1] = 'x'
			}
			if err := os.WriteFile(path, changed, 0600); err != nil {
				t.Fatal(err)
			}
			current, err := os.Stat(path)
			if err != nil {
				t.Fatal(err)
			}
			if grant && replace {
				h.launch(offlineNeverRun(t))
				if h.queue.TrayStatus().Enabled {
					t.Fatal("a replacement carrying the same marker bytes restored consent")
				}
			} else {
				err := h.queue.TrayStop()
				if grant && err != nil {
					t.Fatal(err)
				}
				if !grant && (err == nil || !offlineStopPending(t, h.queue.TrayStatus())) {
					t.Fatal("unexpected checkpoint was silently replaced")
				}
			}
			after, err := os.Stat(path)
			if err != nil || !os.SameFile(current, after) {
				t.Fatal("user file was removed or replaced", err)
			}
			data, err := os.ReadFile(path)
			if err != nil || string(data) != string(changed) {
				t.Fatal("user file contents changed", err)
			}
			if !grant {
				if replace {
					if err := os.Remove(path); err != nil {
						t.Fatal(err)
					}
					if err := os.Rename(path+".original", path); err != nil {
						t.Fatal(err)
					}
				} else if err := os.WriteFile(path, before, 0600); err != nil {
					t.Fatal(err)
				}
				if err := h.queue.TrayStop(); err != nil {
					t.Fatal("restoring the original checkpoint did not allow a retry", err)
				}
			}
		})
	}
}

func TestOfflineStopWindowsOpenCheckpoint(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("requires native Windows file sharing")
	}
	h := newOfflineTest(t)
	h.launch(offlineNeverRun(t))
	h.start()
	path := h.config + ".offline.json"
	lock, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(path, path+".probe"); err == nil {
		lock.Close()
		if err := os.Rename(path+".probe", path); err != nil {
			t.Fatal(err)
		}
		t.Skip("this runtime permits delete sharing with os.Open")
	}
	err = h.queue.Stop(offlineTestOrigin)
	lock.Close()
	if err == nil || !offlineStopPending(t, h.queue.TrayStatus()) {
		t.Fatal("locked checkpoint did not leave a retryable stop")
	}
	if err := h.queue.TrayStop(); err != nil {
		t.Fatal(err)
	}
	h.launch(offlineNeverRun(t))
	if h.queue.TrayStatus().Enabled {
		t.Fatal("revoked authorization returned after a Windows lock")
	}
}
