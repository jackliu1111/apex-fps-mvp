package helper

import (
	"context"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestDesktopSaveConflict(t *testing.T) {
	site := os.Getenv("APEX_SAVE_SITE")
	if site == "" {
		t.Skip("set APEX_SAVE_SITE to the loopback workspace for Chrome acceptance")
	}
	if u, err := url.Parse(site); err != nil || u.Hostname() != "127.0.0.1" || u.Scheme != "http" || u.Port() == "" {
		t.Fatal("requires a loopback workspace")
	}
	data, err := os.ReadFile("../../../site/demo-apex-clip.mp4")
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name string
		dirs []string
	}{
		{"renamed", []string{"Initial", "Final"}},
		{"stale", []string{"Missing", "Busy1", "Final"}},
		{"repeat", []string{"Busy1", "Busy2", "Final"}},
		{"cancel", []string{"Busy1", "Busy2", "Busy3"}},
		{"interrupted", []string{"Final"}},
		{"lostReply", []string{"Busy1"}},
		{"lostCleanup", []string{"Busy1"}},
		{"incomplete", []string{"Final"}},
		{"conflictCleanup", []string{"Busy1", "Final"}},
		{"abortCleanup", []string{"Final"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if tc.name == "renamed" && runtime.GOOS == "windows" {
				t.Skip("Windows holds the active output directory open")
			}
			denied := tc.name == "conflictCleanup" || tc.name == "abortCleanup"
			if denied && runtime.GOOS == "windows" {
				t.Skip("requires POSIX directory permissions")
			}
			base := t.TempDir()
			for _, dir := range append(tc.dirs, "Recordings") {
				if err := os.Mkdir(filepath.Join(base, dir), 0700); err != nil {
					t.Fatal(err)
				}
			}
			watch := filepath.Join(base, "Recordings")
			out := filepath.Join(base, tc.dirs[0])
			if denied {
				denyCleanup(t, out)
				if err := os.Chmod(out, 0700); err != nil {
					t.Fatal(err)
				}
			}
			if err := os.WriteFile(filepath.Join(watch, "demo-apex-clip.mp4"), data, 0600); err != nil {
				t.Fatal(err)
			}
			remaining := tc.dirs[1:]
			helper, err := NewServer(Config{Addr: "127.0.0.1:0", ConfigPath: filepath.Join(base, "config", "helper.json"),
				WatchDir: watch, ExportDir: filepath.Join(base, tc.dirs[0]),
				PickDirFunc: func(context.Context, string) (string, error) {
					if len(remaining) == 0 {
						return "", errPickerCancelled
					}
					dir := remaining[0]
					remaining = remaining[1:]
					return filepath.Join(base, dir), nil
				},
			})
			if err != nil {
				t.Fatal(err)
			}
			defer helper.Close()
			listener, addr, err := helper.Listen()
			if err != nil {
				t.Fatal(err)
			}
			handler := helper.Handler()
			// A competing writer wins the filename after the last PUT.
			// AbortHandler drops the socket before or after the real commit.
			server := &http.Server{ReadHeaderTimeout: 10 * time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				commit := r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/commit")
				if commit && (tc.name == "interrupted" || tc.name == "abortCleanup") {
					panic(http.ErrAbortHandler)
				}
				if commit {
					id := filepath.Base(filepath.Dir(r.URL.Path))
					helper.staging.mu.Lock()
					write := helper.staging.writes[id]
					helper.staging.mu.Unlock()
					if write == nil {
						t.Log("commit retry after the write session ended")
					} else if tc.name == "renamed" && filepath.Base(write.root) == "Initial" {
						if err := os.Rename(write.root, filepath.Join(base, "Moved")); err != nil {
							t.Error(err)
						}
					} else if tc.name == "incomplete" {
						if err := write.file.Truncate(0); err != nil {
							t.Error(err)
						}
					} else if strings.HasPrefix(filepath.Base(write.root), "Busy") {
						if err := os.WriteFile(filepath.Join(write.root, write.Name), data, 0600); err != nil {
							t.Error(err)
						}
					}
				}
				if commit && tc.name == "conflictCleanup" || r.Method == http.MethodDelete && tc.name == "abortCleanup" {
					if err := os.Chmod(out, 0500); err != nil {
						t.Error(err)
					}
				}
				handler.ServeHTTP(w, r)
				if commit && tc.name == "lostReply" || tc.name == "lostCleanup" && (commit || r.Method == http.MethodDelete) {
					panic(http.ErrAbortHandler)
				}
			})}
			defer server.Close()
			go server.Serve(listener)
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
			defer cancel()
			cmd := exec.CommandContext(ctx, "node", "../../../site/tests/recording-save-conflict-smoke.mjs", site, addr, base, tc.name)
			cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
			if err := cmd.Run(); err != nil {
				t.Fatal(err)
			}
		})
	}
}
