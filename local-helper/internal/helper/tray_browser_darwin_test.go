//go:build darwin && cgo && desktop_menu && tray_acceptance

package helper

import (
	"context"
	"encoding/json"
	"slices"
	"testing"
	"time"
)

func TestAppKitTrayBrowser(t *testing.T) {
	s, pages := newTrayBrowserServer(t)
	ctx, cancel := context.WithCancel(t.Context())
	opened := make(chan string, 1)
	opts := TrayOptions{Server: s, Pages: pages, Open: func(target string) error { opened <- target; return nil }}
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
	menu := func(parent, index int) []string {
		t.Helper()
		var labels []string
		if err := json.Unmarshal([]byte(appKitMenu(parent, index)), &labels); err != nil {
			t.Fatalf("could not read NSMenu or dispatch item %d: %v", index, err)
		}
		return labels
	}
	invoke := func(parent int, title string) {
		t.Helper()
		idx := slices.Index(menu(parent, -1), title)
		if idx < 0 || menu(parent, idx)[idx] != title {
			t.Fatalf("missing menu item %s", title)
		}
		t.Log("NSMenu action", title)
	}
	open := func(parent int, title string) string {
		t.Helper()
		invoke(parent, title)
		select {
		case target := <-opened:
			return target
		case <-time.After(10 * time.Second):
			t.Fatal("missing browser launch", title)
			return ""
		}
	}
	history := open(1, "B.mp4 · 未分析")
	bind := open(-1, "开启自动上传…")
	room := open(-1, "打开复盘房")
	exerciseTrayBrowser(t, s, history, bind, room, func() {
		if !slices.Contains(menu(1, -1), "B.mp4 · 1 段待选") {
			t.Fatal("selection count did not refresh in NSMenu")
		}
		invoke(3, "停止自动上传")
	})
	if !slices.Contains(menu(-1, -1), "开启自动上传…") {
		t.Fatal("NSMenu still shows an active binding")
	}
}
