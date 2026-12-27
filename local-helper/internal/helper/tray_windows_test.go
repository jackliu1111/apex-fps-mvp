//go:build windows

package helper

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"syscall"
	"testing"
	"time"
	"unsafe"
)

func trayOwner() uint32 {
	class, _ := syscall.UTF16PtrFromString(trayClassName)
	title, _ := syscall.UTF16PtrFromString(trayWindowName)
	hwnd, _, _ := procFindWindowW.Call(uintptr(unsafe.Pointer(class)), uintptr(unsafe.Pointer(title)))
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
	args := []string{"-strict-addr", "-config", filepath.Join(t.TempDir(), "test.json"), "-token", token}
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
		req, err := http.NewRequestWithContext(ctx, method, "http://"+DefaultAddr+"/local-api/"+path, nil)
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
	if !info.Authenticated || info.Version != Version || !slices.Contains(info.Capabilities, "room-upload") || !slices.Contains(info.Capabilities, "offline-cut") {
		t.Fatal("package did not expose the expected version and capabilities")
	}
	call("POST", "shutdown", &struct{ OK bool }{})
	if err := <-stopped; err != nil || trayOwner() != 0 {
		t.Fatal("tray or process did not close", err)
	}
}
