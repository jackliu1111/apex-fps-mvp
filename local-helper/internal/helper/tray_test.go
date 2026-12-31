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
	if len(calls) != 0 || items[0].title != "打开复盘房" || items[4].title != "选择监听目录" || items[1].children[0].title != "暂无录像" {
		t.Fatal("unexpected actions in empty tray", items, calls)
	}
	runTrayItem(t, items[4])
	items = opts.items(ctx)
	status := f.s.offline.TrayStatus()
	if !status.Enabled || len(status.Jobs) != 7 || !strings.Contains(items[4].title, filepath.Base(watch)) || items[4].children[0].title != "暂停监听" || items[3].title != "开启自动上传…" || items[1].title != "最近录像" || len(items) != 8 {
		t.Fatalf("unexpected watch menu %#v / %+v", items, status)
	}
	runTrayItem(t, items[4].children[0])
	if !f.s.offline.TrayStatus().Paused || opts.items(ctx)[4].children[0].title != "继续监听" {
		t.Fatal("not paused")
	}
	runTrayItem(t, opts.items(ctx)[4].children[0])
	if f.s.offline.TrayStatus().Paused {
		t.Fatal("did not resume")
	}
	base := "http://127.0.0.1:8793/?helper=127.0.0.1:18795"
	var want []string
	recent := items[1].children
	for i, item := range recent[:5] {
		job := status.Jobs[6-i]
		if !strings.HasPrefix(item.title, fmt.Sprintf("比赛 & %d.mp4", 6-i)) || !strings.HasSuffix(item.title, "未分析") {
			t.Fatal(item.title)
		}
		runTrayItem(t, item)
		want = append(want, base+"&recording="+job.ID)
	}
	if len(recent) != 7 || recent[5].title != "" || recent[6].title != "查看全部录像" || items[7].title != "退出助手" {
		t.Fatal(items)
	}
	for _, item := range []trayItem{items[3], recent[6], items[0]} {
		runTrayItem(t, item)
	}
	want = append(want, base+"&bind=1", base, "http://127.0.0.1:18811/?helper=127.0.0.1:18795")
	menu := items[5].children
	if len(menu) != 5 || menu[0].title != "更换缓存目录" || menu[1].title != "清理缓存" {
		t.Fatal(menu)
	}
	selected = cache
	runTrayItem(t, menu[0])
	wantCache := canonicalTestDir(t, cache)
	if path, err := f.s.scopes.Get(ScopeRoomCache); err != nil || path != wantCache {
		t.Fatalf("cache %q, want %q: %v", path, wantCache, err)
	}
	selected = t.TempDir()
	runTrayItem(t, items[4].children[1])
	if err := items[4].children[0].run(); err == nil || f.s.offline.TrayStatus().Paused {
		t.Fatal("stale menu paused a new watch folder")
	}
	runTrayItem(t, items[7])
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
	auto := opts.items(t.Context())[3]
	if auto.title != "自动上传 · 已开启" || auto.children[0].title != "房间号：room1" || auto.children[1].title != "上传身份 · 朋友" {
		t.Fatal(auto)
	}
	stop := auto.children[3]
	f.bind(target)
	if !errors.Is(stop.run(), errBindingChanged) || !f.s.AutoUploadStatus().Active {
		t.Fatal("stale menu stopped a replacement binding")
	}
	runTrayItem(t, opts.items(t.Context())[3].children[3])
	if f.s.AutoUploadStatus().Active || len(calls) != 0 || opts.items(t.Context())[3].title != "开启自动上传…" {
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
	cache := items[5]
	if !strings.HasPrefix(cache.title, "缓存 · ") || cache.title == "缓存 · 0 B" {
		t.Fatal(cache.title)
	}
	e, err := f.s.staging.acquire(staged.ID)
	if err != nil {
		t.Fatal(err)
	}
	runTrayItem(t, cache.children[1])
	if items = opts.items(t.Context()); items[5].title != cache.title {
		t.Fatal("cleared an active file")
	}
	f.s.staging.release(e)
	runTrayItem(t, cache.children[1])
	if items = opts.items(t.Context()); items[5].title != "缓存 · 0 B" {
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

func TestTrayResidentCacheFeedback(t *testing.T) {
	f := newStageTest(t)
	var opened []string
	opts := testTray(t, f.s, &opened)
	var feedback string
	opts.notify = func(msg string) { feedback = msg }
	if err := f.s.cache.SetRoot(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	detach, err := f.s.cache.watchRoom("active", "viewer")
	if err != nil {
		t.Fatal(err)
	}
	defer detach()
	storeTinyClip(t, f.s.cache, "active", "clip")
	cache := func() trayItem { return opts.items(t.Context())[5] }
	clear := func() { runTrayItem(t, cache().children[1]) }
	clear()
	after := cache()
	if !strings.Contains(feedback, "4 B 正在使用") || strings.Contains(feedback, "已清理") {
		t.Fatal(feedback)
	}
	storeTinyClip(t, f.s.cache, "idle", "clip")
	clear()
	if !strings.Contains(feedback, "已清理 4 B") || !strings.Contains(feedback, "4 B 正在使用") {
		t.Fatal(feedback)
	}
	expectMedia(t, f.s.cache, "idle", "clip", false)
	expectMedia(t, f.s.cache, "active", "clip", true)
	if !strings.Contains(after.title, "4 B") {
		t.Fatal("retained bytes missing from menu")
	}
	detach()
	clear()
	if !strings.Contains(feedback, "已清理 4 B") || cache().title != "缓存 · 0 B" {
		t.Fatal(feedback, cache().title)
	}
	clear()
	if feedback != "暂无可清理的缓存。" {
		t.Fatal(feedback)
	}
}

func TestTrayCacheLockedFile(t *testing.T) {
	f := newStageTest(t)
	var calls []string
	opts := testTray(t, f.s, &calls)
	var feedback string
	opts.notify = func(msg string) { feedback = msg }
	rc := f.s.cache
	if err := rc.SetRoot(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	storeTinyClip(t, rc, "idle", "clip")
	rc.mu.Lock()
	rc.removeFn = func(path string) error {
		if strings.HasSuffix(path, ".media") {
			return os.ErrPermission
		}
		return os.Remove(path)
	}
	rc.mu.Unlock()
	runTrayItem(t, opts.items(t.Context())[5].children[1])
	if !strings.Contains(feedback, "自动重试") || strings.Contains(feedback, "已清理") || rc.Stats().PendingDeletes != 1 {
		t.Fatal(feedback)
	}
	children := opts.items(t.Context())[5].children
	if children[len(children)-1].title != "等待删除 · 1 个文件" {
		t.Fatal(children)
	}
	rc.mu.Lock()
	rc.removeFn = nil
	rc.mu.Unlock()
	runTrayItem(t, opts.items(t.Context())[5].children[1])
	expectMedia(t, rc, "idle", "clip", false)
}

func TestTrayCacheStagingRefusal(t *testing.T) {
	f := newStageTest(t)
	var calls []string
	opts := testTray(t, f.s, &calls)
	var feedback string
	opts.notify = func(msg string) { feedback = msg }
	stage := f.write(stageWriteRequest{f.key, stagePrivate, "B.mp4"})
	path := f.s.staging.path(stage.ID, ".mp4")
	before := opts.items(t.Context())[5]
	stamp := time.Now().Add(-time.Hour)
	if err := os.Chtimes(path, stamp, stamp); err != nil {
		t.Fatal(err)
	}
	runTrayItem(t, before.children[1])
	if !strings.Contains(feedback, "无法清理") || strings.Contains(feedback, "已清理") || opts.items(t.Context())[5].title != before.title {
		t.Fatal(feedback)
	}
	f.assertFile(path)
}

func TestTrayCacheSizes(t *testing.T) {
	for n, want := range map[int64]string{0: "0 B", 4: "4 B", 612025485: "612.0 MB", 524698663: "524.7 MB", 1136724148: "1.14 GB"} {
		if got := cacheBytes(n); got != want {
			t.Fatalf("%d: %s, want %s", n, got, want)
		}
	}
}

func TestStartupTrayBalloon(t *testing.T) {
	t.Run("unconfigured", func(t *testing.T) {
		for _, folder := range []string{"", "OBS Recordings"} {
			title, body := startupTrayBalloon(false, folder)
			if title != "Apex 桌面助手已启动" {
				t.Fatalf("folder=%q title=%q", folder, title)
			}
			if body != "点击右下角托盘图标选择录像监听目录或打开本地选片。" {
				t.Fatalf("folder=%q body=%q", folder, body)
			}
		}
	})

	t.Run("configured", func(t *testing.T) {
		title, body := startupTrayBalloon(true, "OBS Recordings")
		if title != "Apex 桌面助手已在后台运行" {
			t.Fatalf("title=%q", title)
		}
		wantBody := "正在监听录像目录（OBS Recordings），点击托盘图标可查看录像或打开复盘房。"
		if body != wantBody {
			t.Fatalf("body=%q, want %q", body, wantBody)
		}
	})

	t.Run("long_folder_truncated", func(t *testing.T) {
		raw := "Apex\t2026\n" + strings.Repeat("录", 48) + " 录像目录"
		wantName := trayName(raw)
		if strings.ContainsAny(wantName, "\t\n") || len([]rune(wantName)) > 48 || !strings.Contains(wantName, "…") {
			t.Fatalf("unexpected trayName(%q) = %q", raw, wantName)
		}
		title, body := startupTrayBalloon(true, raw)
		if title != "Apex 桌面助手已在后台运行" {
			t.Fatalf("title=%q", title)
		}
		wantBody := "正在监听录像目录（" + wantName + "），点击托盘图标可查看录像或打开复盘房。"
		if body != wantBody {
			t.Fatalf("body=%q, want %q", body, wantBody)
		}
	})

	t.Run("empty_folder_when_enabled", func(t *testing.T) {
		title, body := startupTrayBalloon(true, " \t ")
		if title != "Apex 桌面助手已在后台运行" {
			t.Fatalf("title=%q", title)
		}
		wantBody := "正在监听录像目录，点击托盘图标可查看录像或打开复盘房。"
		if body != wantBody {
			t.Fatalf("body=%q, want %q", body, wantBody)
		}
	})
}
