package helper

import (
	"context"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// A real browser, helper and isolated room. The standard folder picker
// callback selects only temporary directories, without opening any OS dialog.
func TestDesktopFirstUse(t *testing.T) {
	site, room := os.Getenv("APEX_FIRST_USE_SITE"), os.Getenv("APEX_FIRST_USE_ROOM")
	if site == "" || room == "" {
		t.Skip("set APEX_FIRST_USE_SITE and APEX_FIRST_USE_ROOM for browser acceptance")
	}
	for _, raw := range []string{site, room} {
		u, err := url.Parse(raw)
		if err != nil || u.Hostname() != "127.0.0.1" || u.Scheme != "http" || u.Port() == "" {
			t.Fatal("requires loopback servers")
		}
	}
	pages, err := NewLaunchPages(site, room)
	if err != nil {
		t.Fatal(err)
	}
	base := t.TempDir()
	original := filepath.Join(base, "Recordings")
	export := filepath.Join(base, "First")
	other := filepath.Join(base, "Second")
	cache := filepath.Join(base, "Received")
	for _, p := range []string{original, export, other, cache} {
		if err := os.Mkdir(p, 0700); err != nil {
			t.Fatal(err)
		}
	}
	data, err := os.ReadFile("../../../tests/fixtures/recordings-v1/B.mp4")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(original, "B.mp4"), data, 0600); err != nil {
		t.Fatal(err)
	}
	args := []string{"../../../site/tests/recording-first-use-smoke.mjs", site, room, base}
	for _, name := range []string{"local", "tray", "room"} {
		cfg := Config{Addr: "127.0.0.1:0", Pages: pages, ConfigPath: filepath.Join(base, name, "helper.json"), PickDirFunc: func(ctx context.Context, prompt string) (string, error) {
			if strings.Contains(prompt, "缓存") {
				return cache, nil
			}
			if strings.Contains(prompt, "监听") {
				return original, nil
			}
			if strings.Contains(prompt, "导出") {
				return other, nil
			}
			return "", errPickerCancelled
		}}
		if name == "local" {
			cfg.ExportDir = export
		}
		helper, err := NewServer(cfg)
		if err != nil {
			t.Fatal(err)
		}
		defer helper.Close()
		listener, addr, err := helper.Listen()
		if err != nil {
			t.Fatal(err)
		}
		server := &http.Server{Handler: helper.Handler(), ReadHeaderTimeout: 10 * time.Second}
		defer server.Close()
		go server.Serve(listener)
		args = append(args, addr)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", args...)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		t.Fatal(err)
	}
}
