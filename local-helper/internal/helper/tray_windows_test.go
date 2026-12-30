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
	if len(titles) != 16 || titles[1] != "暂停监听" || titles[4] != "最近录像" || titles[15] != "退出助手" {
		t.Fatal(titles)
	}
	for i := range 5 {
		if titles[5+i] != fmt.Sprintf("录像 && %d.mp4 · 未分析", 6-i) {
			t.Fatal(titles)
		}
	}
	winInvokeMenu(t, menu, actions, 1)
	next, actions2 := winRenderMenu(t, opts)
	if winMenuItems(t, next)[1] != "继续监听" || !f.s.offline.TrayStatus().Paused {
		t.Fatal("did not pause")
	}
	winInvokeMenu(t, next, actions2, 1)
	if f.s.offline.TrayStatus().Paused {
		t.Fatal("did not resume")
	}
	sub, _, _ := user32Tray.NewProc("GetSubMenu").Call(menu, 14)
	if sub == 0 || !slices.Equal(winMenuItems(t, sub), []string{"更换缓存目录", "清理缓存"}) {
		t.Fatal("cache submenu missing")
	}
	winInvokeMenu(t, sub, actions, 1)
	for _, pos := range []uintptr{5, 2, 11, 12, 15} {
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
	for _, name := range []string{"B.mp4 · 未分析", "自动上传 · 未开启", "打开复盘房"} {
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
		pos := slices.Index(labels, "✓ 自动上传中 · 托盘联调 · 房间号："+s.AutoUploadStatus().RoomID+"（点击停止）")
		if pos < 0 || !slices.Contains(labels, "B.mp4 · 1 段待选") {
			t.Fatal("native menu did not follow browser state")
		}
		winInvokeMenu(t, next, jobs, uintptr(pos))
	})
}
