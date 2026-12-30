//go:build (darwin && cgo && desktop_menu && tray_acceptance) || windows

package helper

import (
	"bufio"
	"context"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func newTrayBrowserServer(t *testing.T) (*Server, LaunchPages) {
	t.Helper()
	site, room := os.Getenv("APEX_TRAY_SITE"), os.Getenv("APEX_TRAY_ROOM")
	if site == "" || room == "" {
		t.Skip("set APEX_TRAY_SITE and APEX_TRAY_ROOM for native browser acceptance")
	}
	pages, err := NewLaunchPages(site, room)
	if err != nil || !strings.HasPrefix(site, "http://127.0.0.1:") || !strings.HasPrefix(room, "http://127.0.0.1:") {
		t.Fatal("requires two loopback test servers")
	}
	watch := t.TempDir()
	media, err := os.ReadFile(stageSource)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(watch, "B.mp4"), media, 0600); err != nil {
		t.Fatal(err)
	}
	s, err := NewServer(Config{Addr: "127.0.0.1:0", StrictAddr: true, Pages: pages, ConfigPath: filepath.Join(t.TempDir(), "config.json"), WatchDir: watch})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	ln, _, err := s.Listen()
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: s.Handler(), ReadHeaderTimeout: 10 * time.Second}
	t.Cleanup(func() { server.Close() })
	go server.Serve(ln)
	jobs := s.offline.TrayStatus().Jobs
	if len(jobs) != 1 || jobs[0].Status != "unanalyzed" || jobs[0].Name != "B.mp4" {
		t.Fatal("expected one unanalyzed history recording")
	}
	return s, pages
}

// The browser gets the exact URLs selected by the native menu. Its only stdout
// event says the user can now stop automatic upload from that menu.
func exerciseTrayBrowser(t *testing.T, s *Server, recordingURL, bindURL, roomURL string, clickStop func()) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 6*time.Minute)
	cmd := exec.CommandContext(ctx, "node", "../../../site/tests/recording-tray-smoke.mjs", recordingURL, bindURL, roomURL)
	cmd.Stderr = os.Stderr
	pipe, err := cmd.StdoutPipe()
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		cancel()
		t.Fatal(err)
	}
	defer func() {
		if t.Failed() {
			cancel()
		}
		err := cmd.Wait()
		cancel()
		if err != nil {
			t.Error(err)
		}
	}()
	events := bufio.NewScanner(pipe)
	if !events.Scan() || events.Text() != "BOUND" {
		t.Fatal("browser did not confirm the toolbar state", events.Err())
	}
	jobs := s.offline.TrayStatus().Jobs
	if len(jobs) != 1 || jobs[0].Status != "ready" || jobs[0].Count != 1 || !s.AutoUploadStatus().Active {
		t.Fatal("expected one analyzed B candidate and an active room binding")
	}
	clickStop()
	if events.Scan() || events.Err() != nil || s.AutoUploadStatus().Active {
		t.Fatal("native stop failed", events.Err())
	}
}
