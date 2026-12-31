//go:build windows

package helper

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"
	"unsafe"
)

const packagedTrayAddr = "127.0.0.1:18709"

func trayWindow() uintptr {
	suffix, _ := TrayInstanceSuffix(packagedTrayAddr)
	class, _ := syscall.UTF16PtrFromString(trayClassName + suffix)
	title, _ := syscall.UTF16PtrFromString(trayWindowName + suffix)
	hwnd, _, _ := procFindWindowW.Call(uintptr(unsafe.Pointer(class)), uintptr(unsafe.Pointer(title)))
	return hwnd
}

func trayOwner() uint32 {
	hwnd := trayWindow()
	if hwnd == 0 {
		return 0
	}
	var pid uint32
	user32Tray.NewProc("GetWindowThreadProcessId").Call(hwnd, uintptr(unsafe.Pointer(&pid)))
	return pid
}

// Runs only against the GUI release build on the disposable Windows runner.
func TestPackagedHelperTray(t *testing.T) {
	bin := os.Getenv("APEX_TEST_HELPER_GUI")
	if bin == "" {
		t.Skip("set APEX_TEST_HELPER_GUI on an isolated Windows desktop")
	}
	if trayOwner() != 0 {
		t.Fatal("a different helper is already running")
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	token, err := GenerateToken()
	if err != nil {
		t.Fatal(err)
	}
	args := []string{"-tray", "-addr", packagedTrayAddr, "-workspace-url", "http://127.0.0.1:8793/", "-room-url", "http://127.0.0.1:18811/", "-strict-addr", "-config", filepath.Join(t.TempDir(), "test.json"), "-token", token}
	first := exec.CommandContext(ctx, bin, args...)
	if err := first.Start(); err != nil {
		t.Fatal(err)
	}
	stopped := make(chan error, 1)
	go func() { stopped <- first.Wait() }()
	defer first.Process.Kill()
	for trayOwner() != uint32(first.Process.Pid) {
		select {
		case <-ctx.Done():
			t.Fatal("no tray window")
		case err := <-stopped:
			t.Fatal("GUI exited before creating its tray", err)
		case <-time.After(100 * time.Millisecond):
		}
	}
	client := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{DisableKeepAlives: true}}
	call := func(method, path string, target any) {
		t.Helper()
		req, err := http.NewRequestWithContext(ctx, method, "http://"+packagedTrayAddr+"/local-api/"+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Origin", "https://review.fpslocalcut.top")
		req.Header.Set("X-Helper-Token", token)
		res, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		if res.StatusCode != 200 || json.NewDecoder(res.Body).Decode(target) != nil {
			t.Fatalf("GUI did not return a usable %s response (%d)", path, res.StatusCode)
		}
	}
	// Session 0 (SSH/CI) can only expose per-monitor v1. The user's
	// interactive desktop must actually use v2 for native menus and dialogs.
	var session uint32
	ok, _, _ := kernel32Tray.NewProc("ProcessIdToSessionId").Call(uintptr(trayOwner()), uintptr(unsafe.Pointer(&session)))
	if ok == 0 {
		t.Fatal("cannot determine tray desktop")
	}
	windowDPI, _, _ := user32Tray.NewProc("GetWindowDpiAwarenessContext").Call(trayWindow())
	v2, _, _ := user32Tray.NewProc("AreDpiAwarenessContextsEqual").Call(windowDPI, ^uintptr(3))
	level, _, _ := user32Tray.NewProc("GetAwarenessFromDpiAwarenessContext").Call(windowDPI)
	if level != 2 || (session != 0 && v2 == 0) {
		t.Fatalf("expected per-monitor DPI awareness (session %d, context %#x, level %d)", session, windowDPI, int32(level))
	}
	dpi, _, _ := user32Tray.NewProc("GetDpiForWindow").Call(trayWindow())
	t.Logf("session=%d, per-monitor v2=%t, DPI=%d", session, v2 != 0, dpi)
	second, stop := context.WithTimeout(ctx, 10*time.Second)
	defer stop()
	if err := exec.CommandContext(second, bin, args...).Run(); err != nil || trayOwner() != uint32(first.Process.Pid) {
		t.Fatal("launching again did not keep the first tray", err)
	}
	var info HealthResponse
	call("GET", "health", &info)
	if !info.Authenticated || info.Version != Version || !slices.Contains(info.Capabilities, "room-upload") || !slices.Contains(info.Capabilities, "recording-watch") || !slices.Contains(info.Capabilities, "staging") || !slices.Contains(info.Capabilities, "auto-upload") {
		t.Fatal("package did not expose the expected version and capabilities")
	}
	procPostMessageW.Call(trayWindow(), wmClose, 0, 0)
	if err := <-stopped; err != nil || trayOwner() != 0 {
		t.Fatal("tray or process did not close", err)
	}
}

// Read the actual Win32 HMENU, including submenu command IDs and Unicode
// strings. Exercise the same actions that TrackPopupMenu returns to the tray.
func winMenuItems(t *testing.T, menu uintptr) []string {
	t.Helper()
	total, _, _ := user32Tray.NewProc("GetMenuItemCount").Call(menu)
	if total < 1 || total > 32 {
		t.Fatal("invalid native menu", total)
	}
	out := make([]string, total)
	for i := range out {
		var b [512]uint16
		const byPosition = 0x400
		user32Tray.NewProc("GetMenuStringW").Call(menu, uintptr(i), uintptr(unsafe.Pointer(&b[0])), uintptr(len(b)), byPosition)
		out[i] = syscall.UTF16ToString(b[:])
	}
	return out
}
func winRenderMenu(t *testing.T, opts TrayOptions) (uintptr, []func() error) {
	t.Helper()
	m, _, _ := procCreatePopupMenu.Call()
	if m == 0 {
		t.Fatal("could not create Win32 popup")
	}
	t.Cleanup(func() { procDestroyMenu.Call(m) })
	var actions []func() error
	populateTrayMenu(m, opts.items(t.Context()), &actions)
	return m, actions
}
func winInvokeMenu(t *testing.T, menu uintptr, actions []func() error, pos uintptr) {
	t.Helper()
	cmd, _, _ := user32Tray.NewProc("GetMenuItemID").Call(menu, pos)
	if cmd < cmdBase || cmd >= cmdBase+uintptr(len(actions)) {
		t.Fatalf("unknown Win32 command %d", cmd)
	}
	if err := actions[cmd-cmdBase](); err != nil {
		t.Fatal(err)
	}
}

func winSubmenu(t *testing.T, menu, pos uintptr) uintptr {
	t.Helper()
	sub, _, _ := user32Tray.NewProc("GetSubMenu").Call(menu, pos)
	if sub == 0 {
		t.Fatalf("no submenu at position %d", pos)
	}
	return sub
}

func TestWin32TrayMenu(t *testing.T) {
	runtime.LockOSThread()
	t.Cleanup(runtime.UnlockOSThread)
	f := newStageTest(t)
	root := t.TempDir()
	for i := range 7 {
		name := filepath.Join(root, fmt.Sprintf("录像 & %d.mp4", i))
		if err := os.WriteFile(name, f.file, 0600); err != nil {
			t.Fatal(err)
		}
		stamp := time.Now().Add(time.Duration(i-10) * time.Minute)
		if err := os.Chtimes(name, stamp, stamp); err != nil {
			t.Fatal(err)
		}
	}
	f.cfg.Addr = "127.0.0.1:18709"
	f.cfg.WatchDir = root
	f.start()
	var launched []string
	opts := testTray(t, f.s, &launched)

	menu, actions := winRenderMenu(t, opts)
	titles := winMenuItems(t, menu)
	t.Log("Win32 popup", titles)
	if len(titles) != 8 || titles[0] != "打开复盘房" || titles[1] != "最近录像" ||
		titles[3] != "开启自动上传…" || titles[7] != "退出助手" {
		t.Fatal(titles)
	}
	recent := winSubmenu(t, menu, 1)
	names := winMenuItems(t, recent)
	if len(names) != 7 || names[6] != "查看全部录像" {
		t.Fatal(names)
	}
	for i := range 5 {
		if names[i] != fmt.Sprintf("录像 && %d.mp4\t未分析", 6-i) {
			t.Fatal(titles)
		}
	}
	folder := winSubmenu(t, menu, 4)
	if !slices.Equal(winMenuItems(t, folder), []string{"暂停监听", "更换监听目录…"}) {
		t.Fatal("folder submenu missing")
	}
	winInvokeMenu(t, folder, actions, 0)
	next, actions2 := winRenderMenu(t, opts)
	if winMenuItems(t, winSubmenu(t, next, 4))[0] != "继续监听" || !strings.HasPrefix(winMenuItems(t, next)[4], "已暂停") || !f.s.offline.TrayStatus().Paused {
		t.Fatal("did not pause")
	}
	winInvokeMenu(t, winSubmenu(t, next, 4), actions2, 0)
	if f.s.offline.TrayStatus().Paused {
		t.Fatal("did not resume")
	}
	sub := winSubmenu(t, menu, 5)
	if sub == 0 || !slices.Equal(winMenuItems(t, sub), []string{"更换缓存目录", "清理缓存", "", "复盘房缓存 · 0 B", "上传暂存 · 0 B"}) {
		t.Fatal("cache submenu missing")
	}
	winInvokeMenu(t, sub, actions, 1)
	winInvokeMenu(t, recent, actions, 0)
	winInvokeMenu(t, menu, actions, 3)
	winInvokeMenu(t, recent, actions, 6)
	for _, pos := range []uintptr{0, 7} {
		winInvokeMenu(t, menu, actions, pos)
	}
	if len(launched) != 5 || !strings.HasSuffix(launched[0], "&recording="+f.s.offline.TrayStatus().Jobs[6].ID) ||
		!strings.HasSuffix(launched[1], "&bind=1") || launched[2] != "http://127.0.0.1:8793/?helper=127.0.0.1:18709" ||
		launched[3] != "http://127.0.0.1:18811/?helper=127.0.0.1:18709" || launched[4] != "quit" {
		t.Fatal(launched)
	}
	t.Log("Win32 submenu", winMenuItems(t, sub), "menu actions", launched)
}

func TestWin32TrayBrowser(t *testing.T) {
	s, pages := newTrayBrowserServer(t)
	runtime.LockOSThread()
	t.Cleanup(runtime.UnlockOSThread)
	var opened []string
	opts := TrayOptions{Server: s, Pages: pages, Open: func(href string) error {
		opened = append(opened, href)
		return nil
	}}
	menu, actions := winRenderMenu(t, opts)
	titles := winMenuItems(t, menu)
	recent := winSubmenu(t, menu, 1)
	if winMenuItems(t, recent)[0] != "B.mp4\t未分析" {
		t.Fatal(winMenuItems(t, recent))
	}
	winInvokeMenu(t, recent, actions, 0)
	for _, name := range []string{"开启自动上传…", "打开复盘房"} {
		pos := slices.Index(titles, name)
		if pos < 0 {
			t.Fatalf("missing menu item %q: %v", name, titles)
		}
		winInvokeMenu(t, menu, actions, uintptr(pos))
	}
	if len(opened) != 3 {
		t.Fatal("expected three browser links")
	}
	exerciseTrayBrowser(t, s, opened[0], opened[1], opened[2], func() {
		next, jobs := winRenderMenu(t, opts)
		labels := winMenuItems(t, next)
		t.Log("bound Win32 menu", labels)
		if !slices.Contains(winMenuItems(t, winSubmenu(t, next, 1)), "B.mp4\t1 段待选") || labels[3] != "自动上传 · 已开启" {
			t.Fatal("native menu did not follow browser state")
		}
		auto := winSubmenu(t, next, 3)
		if !slices.Equal(winMenuItems(t, auto), []string{"房间号：" + s.AutoUploadStatus().RoomID, "上传身份 · 托盘联调", "", "停止自动上传"}) {
			t.Fatal("incorrect binding submenu")
		}
		winInvokeMenu(t, auto, jobs, 3)
	})
}

func TestStartupTrayNotifyIconData(t *testing.T) {
	tr := &trayRuntime{hwnd: 0x1234, icon: 0x5678}

	title, body := startupTrayBalloon(false, "")
	addNid := buildNotifyIconData(tr, nimAdd, title, body)
	if addNid.uFlags&(nifMessage|nifTip|nifIcon|nifInfo) != (nifMessage | nifTip | nifIcon | nifInfo) {
		t.Fatalf("nimAdd with balloon missing required flags: %#x", addNid.uFlags)
	}
	if addNid.hIcon != tr.icon {
		t.Fatalf("nimAdd hIcon=%#x, want %#x", addNid.hIcon, tr.icon)
	}
	if got := syscall.UTF16ToString(addNid.szTip[:]); got != trayTooltip {
		t.Fatalf("szTip=%q, want %q", got, trayTooltip)
	}
	if got := syscall.UTF16ToString(addNid.szInfoTitle[:]); got != title {
		t.Fatalf("szInfoTitle=%q, want %q", got, title)
	}
	if got := syscall.UTF16ToString(addNid.szInfo[:]); got != body {
		t.Fatalf("szInfo=%q, want %q", got, body)
	}

	modBalloon := buildNotifyIconData(tr, nimModify, trayTooltip, "助手已在运行。")
	if modBalloon.uFlags&nifIcon != 0 || modBalloon.hIcon != 0 {
		t.Fatalf("nimModify balloon should not touch hIcon: flags=%#x hIcon=%#x", modBalloon.uFlags, modBalloon.hIcon)
	}
	if modBalloon.uFlags&nifInfo == 0 {
		t.Fatalf("nimModify balloon missing nifInfo: %#x", modBalloon.uFlags)
	}

	modIcon := buildNotifyIconData(tr, nimModify, "", "")
	if modIcon.uFlags&nifIcon == 0 || modIcon.hIcon != tr.icon {
		t.Fatalf("nimModify icon refresh missing hIcon: flags=%#x hIcon=%#x", modIcon.uFlags, modIcon.hIcon)
	}
	if modIcon.uFlags&nifInfo != 0 {
		t.Fatalf("nimModify icon refresh unexpectedly set nifInfo: %#x", modIcon.uFlags)
	}
}
