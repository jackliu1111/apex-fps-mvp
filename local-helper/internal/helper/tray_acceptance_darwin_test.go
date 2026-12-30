//go:build darwin && cgo && desktop_menu && tray_acceptance

package helper

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// RunTray owns the initial OS thread. Tests drive its real AppKit run loop
// through dispatch_sync, while ordinary test builds have no custom TestMain.
var appKitMain = make(chan func())

func TestMain(m *testing.M) {
	finished := make(chan int, 1)
	go func() { finished <- m.Run() }()
	for {
		select {
		case run := <-appKitMain:
			run()
		case code := <-finished:
			os.Exit(code)
		}
	}
}

func TestAppKitTray(t *testing.T) {
	media, err := os.ReadFile(stageSource)
	if err != nil {
		t.Fatal(err)
	}
	watch, cache := t.TempDir(), t.TempDir()
	for i := 0; i < 6; i++ {
		path := filepath.Join(watch, fmt.Sprintf("录像 %d.mp4", i))
		stamp := time.Now().Add(time.Duration(i-10) * time.Minute)
		if err := os.WriteFile(path, media, 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(path, stamp, stamp); err != nil {
			t.Fatal(err)
		}
	}
	// Only the external OS chooser and browser are substituted. No other
	// application's windows, profiles or default handlers are touched.
	s, err := NewServer(Config{
		Addr: "127.0.0.1:18709", ConfigPath: filepath.Join(t.TempDir(), "config.json"),
		PickDirFunc: func(_ context.Context, prompt string) (string, error) {
			if strings.Contains(prompt, "监听") {
				return watch, nil
			}
			return cache, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	pages, err := NewLaunchPages("http://127.0.0.1:8793/", "http://127.0.0.1:18811/")
	if err != nil {
		t.Fatal(err)
	}
	opened, quit := make(chan string, 1), make(chan struct{})
	feedback := make(chan string, 1)
	opts := TrayOptions{Server: s, Pages: pages, notify: func(msg string) { feedback <- msg }, Open: func(target string) error { opened <- target; return nil }, OnQuit: func() { close(quit) }}
	ctx, cancel := context.WithTimeout(t.Context(), 90*time.Second)
	stopped := make(chan error, 1)
	appKitMain <- func() { stopped <- RunTray(ctx, opts) }
	defer func() {
		cancel()
		select {
		case err := <-stopped:
			if err != nil {
				t.Error(err)
			}
		case <-time.After(10 * time.Second):
			t.Error("AppKit did not exit")
		}
	}()
	menu := func(parent, action int) []string {
		t.Helper()
		var titles []string
		if err := json.Unmarshal([]byte(appKitMenu(parent, action)), &titles); err != nil {
			t.Fatalf("NSMenu parent=%d action=%d: %v", parent, action, err)
		}
		if action >= 0 {
			t.Logf("performActionForItemAtIndex %d / %d · %s", parent, action, titles[action])
		} else {
			t.Logf("NSMenu %d · %v", parent, titles)
		}
		return titles
	}
	wait := func(condition func() bool) {
		t.Helper()
		for !condition() {
			select {
			case <-ctx.Done():
				t.Fatal("menu action did not reach the expected state")
			case <-time.After(20 * time.Millisecond):
			}
		}
	}
	expectOpen := func(parent, index int, want string) {
		t.Helper()
		menu(parent, index)
		select {
		case got := <-opened:
			if got != want {
				t.Fatalf("opened %s, want %s", got, want)
			}
			t.Log("browser target", got)
		case <-ctx.Done():
			t.Fatal("no browser request")
		}
	}

	if items := menu(-1, -1); items[0] != "打开复盘房" || items[1] != "最近录像" || items[4] != "选择监听目录" || menu(1, -1)[0] != "暂无录像" {
		t.Fatal(items)
	}
	menu(-1, 4)
	wait(func() bool { return len(s.offline.TrayStatus().Jobs) == 6 })
	jobs := s.offline.TrayStatus()
	titles := menu(1, -1)
	if len(titles) != 7 || titles[0] != "录像 5.mp4 · 未分析" || titles[4] != "录像 1.mp4 · 未分析" {
		t.Fatal(titles)
	}
	menu(4, 0)
	wait(func() bool { return s.offline.TrayStatus().Paused })
	if items := menu(4, 0); items[0] != "继续监听" {
		t.Fatal(items)
	}
	wait(func() bool { return !s.offline.TrayStatus().Paused })
	base := "http://127.0.0.1:8793/?helper=127.0.0.1:18709"
	expectOpen(1, 0, base+"&recording="+jobs.Jobs[5].ID)
	expectOpen(1, 4, base+"&recording="+jobs.Jobs[1].ID)
	expectOpen(1, 6, base)
	expectOpen(-1, 0, "http://127.0.0.1:18811/?helper=127.0.0.1:18709")
	expectOpen(-1, 3, base+"&bind=1")
	f := &stageTest{t: t, s: s, file: media, origin: "http://127.0.0.1:8793",
		key: stageKey{RecordingID: jobs.Jobs[5].ID, WatchRevision: jobs.WatchRevision, RequestedRange: stageRange{1, 59}, ExportMode: "copy"}}
	f.bind(f.relay(func(w http.ResponseWriter, r *http.Request) { t.Error("unexpected upload") }))
	if items := menu(3, 3); items[0] != "房间号：room1" || items[1] != "上传身份 · 朋友" || items[3] != "停止自动上传" {
		t.Fatal(items)
	}
	wait(func() bool { return !s.AutoUploadStatus().Active })
	if items := menu(5, 0); !slices.Equal(items, []string{"更换缓存目录", "清理缓存", "", "复盘房缓存 · 0 B", "上传暂存 · 0 B"}) {
		t.Fatal(items)
	}
	wantCache := canonicalTestDir(t, cache)
	wait(func() bool { p, err := s.scopes.Get(ScopeRoomCache); return err == nil && p == wantCache })
	// Prepare the idle file directly on this helper. The shared HTTP test
	// fixture always addresses the installed helper's default port.
	w, err := s.staging.begin(stageWriteRequest{f.key, stagePrivate, "B.mp4"}, f.origin)
	if err != nil {
		t.Fatal(err)
	}
	defer w.abort()
	if err := w.write(0, int64(len(media)), bytes.NewReader(media)); err != nil {
		t.Fatal(err)
	}
	if _, err := w.commit(ctx, f.media(), func() bool { return ctx.Err() == nil }); err != nil {
		t.Fatal(err)
	}
	if items := menu(-1, -1); items[5] == "缓存 · 0 B" {
		t.Fatal(items)
	}
	menu(5, 1)
	select {
	case msg := <-feedback:
		if !strings.Contains(msg, "已清理") {
			t.Fatal(msg)
		}
	case <-ctx.Done():
		t.Fatal("no cache cleanup feedback")
	}
	wait(func() bool { n, _ := s.staging.traySnapshot(jobs.WatchRevision); return n == 0 })
	f.assertFile(filepath.Join(watch, "录像 5.mp4"))
	if items := menu(-1, 7); items[5] != "缓存 · 0 B" {
		t.Fatal(items)
	}
	select {
	case <-quit:
		t.Log("native quit callback received")
	case <-ctx.Done():
		t.Fatal("no quit callback")
	}
}
