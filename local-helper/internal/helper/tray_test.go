package helper

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func testTray(t *testing.T, s *Server, calls *[]string) TrayOptions {
	t.Helper()
	pages, err := NewLaunchPages("http://127.0.0.1:8793/", "http://127.0.0.1:18811/")
	if err != nil {
		t.Fatal(err)
	}
	return TrayOptions{Server: s, Pages: pages, Open: func(u string) error { *calls = append(*calls, u); return nil }, OnQuit: func() { *calls = append(*calls, "quit") }}
}

func runTrayItem(t *testing.T, item trayItem) {
	t.Helper()
	if item.run == nil {
		t.Fatalf("disabled: %q", item.title)
	}
	if err := item.run(); err != nil {
		t.Fatalf("%q: %v", item.title, err)
	}
}

func TestTrayWatchAndLaunchHistory(t *testing.T) {
	f := newStageTest(t)
	watch, cache := t.TempDir(), t.TempDir()
	for i := 0; i < 7; i++ {
		path := filepath.Join(watch, fmt.Sprintf("比赛 & %d.mp4", i))
		stamp := time.Now().Add(time.Duration(i-10) * time.Minute)
		if err := os.WriteFile(path, f.file, 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(path, stamp, stamp); err != nil {
			t.Fatal(err)
		}
	}
	f.cfg.Addr = "127.0.0.1:18795"
	selected := watch
	f.cfg.PickDirFunc = func(context.Context, string) (string, error) { return selected, nil }
	f.start()
	var calls []string
	opts := testTray(t, f.s, &calls)
	ctx := t.Context()
	items := opts.items(ctx)
	if len(calls) != 0 || items[0].title != "选择监听目录" || items[1].run != nil || items[5].run != nil {
		t.Fatal("unexpected actions in empty tray", items, calls)
	}
	runTrayItem(t, items[0])
	items = opts.items(ctx)
	status := f.s.offline.TrayStatus()
	if !status.Enabled || len(status.Jobs) != 7 || !strings.Contains(items[0].title, filepath.Base(watch)) || items[1].title != "暂停监听" || items[2].title != "自动上传 · 未开启" || items[4].title != "最近录像" || len(items) != 16 {
		t.Fatalf("unexpected watch menu %#v / %+v", items, status)
	}
	runTrayItem(t, items[1])
	if !f.s.offline.TrayStatus().Paused || opts.items(ctx)[1].title != "继续监听" {
		t.Fatal("not paused")
	}
	runTrayItem(t, opts.items(ctx)[1])
	if f.s.offline.TrayStatus().Paused {
		t.Fatal("did not resume")
	}
	base := "http://127.0.0.1:8793/?helper=127.0.0.1:18795"
	var want []string
	for i, item := range items[5:10] {
		job := status.Jobs[6-i]
		if item.title != fmt.Sprintf("比赛 & %d.mp4 · 未分析", 6-i) {
			t.Fatal(item.title)
		}
		runTrayItem(t, item)
		want = append(want, base+"&recording="+job.ID)
	}
	if items[10].title != "" || items[11].title != "打开本地选片" || items[12].title != "打开复盘房" || items[15].title != "退出助手" {
		t.Fatal(items)
	}
	for _, i := range []int{2, 11, 12} {
		runTrayItem(t, items[i])
	}
	want = append(want, base+"&bind=1", base, "http://127.0.0.1:18811/?helper=127.0.0.1:18795")
	menu := items[14].children
	if len(menu) != 2 || menu[0].title != "更换缓存目录" || menu[1].title != "清理缓存" {
		t.Fatal(menu)
	}
	selected = cache
	runTrayItem(t, menu[0])
	wantCache := canonicalTestDir(t, cache)
	if path, err := f.s.scopes.Get(ScopeRoomCache); err != nil || path != wantCache {
		t.Fatalf("cache %q, want %q: %v", path, wantCache, err)
	}
	selected = t.TempDir()
	runTrayItem(t, items[0])
	if err := items[1].run(); err == nil || f.s.offline.TrayStatus().Paused {
		t.Fatal("stale menu paused a new watch folder")
	}
	runTrayItem(t, items[15])
	if !slices.Equal(calls, append(want, "quit")) {
		t.Fatalf("unexpected callbacks %v", calls)
	}
}

func TestTrayStopsOnlyDisplayedBinding(t *testing.T) {
	f := autoTest(t)
	target := f.relay(func(w http.ResponseWriter, r *http.Request) { t.Error("unexpected delivery") })
	var calls []string
	opts := testTray(t, f.s, &calls)
	f.bind(target)
	stop := opts.items(t.Context())[2]
	if stop.title != "✓ 自动上传中 · 朋友 · 房间号：room1（点击停止）" {
		t.Fatal(stop.title)
	}
	f.bind(target)
	if !errors.Is(stop.run(), errBindingChanged) || !f.s.AutoUploadStatus().Active {
		t.Fatal("stale menu stopped a replacement binding")
	}
	runTrayItem(t, opts.items(t.Context())[2])
	if f.s.AutoUploadStatus().Active || len(calls) != 0 || opts.items(t.Context())[2].title != "自动上传 · 未开启" {
		t.Fatal("tray did not actually stop the binding")
	}
}

func TestTrayCacheClearsOnlyIdle(t *testing.T) {
	f := newStageTest(t)
	var calls []string
	opts := testTray(t, f.s, &calls)
	staged := f.write(stageWriteRequest{f.key, stagePrivate, "B.mp4"})
	f.write(stageWriteRequest{f.key, stageSaved, "saved.mp4"})
	items := opts.items(t.Context())
	cache := items[len(items)-2]
	if !strings.HasPrefix(cache.title, "缓存 · ") || cache.title == "缓存 · 0 MB" {
		t.Fatal(cache.title)
	}
	e, err := f.s.staging.acquire(staged.ID)
	if err != nil {
		t.Fatal(err)
	}
	runTrayItem(t, cache.children[1])
	if items = opts.items(t.Context()); items[len(items)-2].title != cache.title {
		t.Fatal("cleared an active file")
	}
	f.s.staging.release(e)
	runTrayItem(t, cache.children[1])
	if items = opts.items(t.Context()); items[len(items)-2].title != "缓存 · 0 MB" {
		t.Fatal("cache not cleared")
	}
	for _, path := range []string{f.source, filepath.Join(f.cfg.ExportDir, "saved.mp4")} {
		f.assertFile(path)
	}
}

func TestTrayRecordingPhase(t *testing.T) {
	ready := offlineJob{ID: "recording", Status: "ready", Count: 3, RoomCount: 1}
	bound := AutoUploadStatus{Active: true, Origin: "http://127.0.0.1:18811", RoomID: "room"}
	d := deliveryView{stageKey: stageKey{RecordingID: ready.ID, RequestedRange: stageRange{1, 59}}, roomAddress: roomAddress{Origin: bound.Origin, RoomID: bound.RoomID}, State: uploading, Size: 200, Sent: 82}
	check := func(want string, jobs ...deliveryView) {
		t.Helper()
		if got := trayPhase(ready, bound, jobs); got != want {
			t.Fatalf("got %q, want %q", got, want)
		}
	}
	check("3 段待选")
	bound.autoProgress = autoProgress{Stage: "cutting", RecordingID: ready.ID, Percent: 56}
	check("裁剪 56%")
	bound.autoProgress = autoProgress{}
	check("上传 41%", d)
	d.State = retrying
	check("补传 41%", d)
	d.State = uploadComplete
	check("已上传 1 · 2 待选", d, d)
	d.Automatic = true
	check("已上传 1/1", d)
	bound.RoomID = "other"
	check("3 段待选", d)
	for status, want := range map[string]string{"queued": "排队中", "pending": "等待停录", "analyzing": "分析 37%", "failed": "分析失败", "unavailable": "原录像不可用", "empty": "无候选片段"} {
		ready.Status = status
		ready.Percent = 37
		check(want, d)
	}
}

func TestTrayNamePreservesSuffix(t *testing.T) {
	name := "Apex\t2026\n" + strings.Repeat("局", 48) + " & 三.mp4"
	got := trayName(name)
	if strings.ContainsAny(got, "\t\n") || len([]rune(got)) > 48 || !strings.HasPrefix(got, "Apex 2026 ") || !strings.HasSuffix(got, " & 三.mp4") {
		t.Fatalf("menu name %q", got)
	}
}
