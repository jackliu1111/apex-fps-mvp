package helper

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
	"unsafe"
)

// Opt-in on an isolated desktop. Only drive windows owned by this test.
func TestWin32FolderPicker(t *testing.T) {
	if os.Getenv("APEX_TEST_FOLDER_PICKER") != "1" {
		t.Skip("requires an isolated Windows desktop")
	}
	initial := filepath.Join(t.TempDir(), "录像 & 剪辑")
	if err := os.Mkdir(initial, 0700); err != nil {
		t.Fatal(err)
	}
	for _, action := range []string{"confirm", "cancel", "disconnect"} {
		t.Run(action, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
			defer cancel()
			prompt := fmt.Sprintf("选择目录 %d %s", os.Getpid(), action)
			title, _ := syscall.UTF16PtrFromString(prompt)
			class, _ := syscall.UTF16PtrFromString("#32770")
			done := make(chan error, 1)
			go func() {
				path, err := pickDirectoryNative(ctx, prompt, initial)
				if err == nil && !samePathForPicker(path, initial) {
					err = fmt.Errorf("selected %q instead of initial directory", path)
				}
				done <- err
			}()
			for {
				select {
				case err := <-done:
					t.Fatalf("no folder dialog: %v", err)
				case <-ctx.Done():
					t.Fatal("dialog not found")
				case <-time.After(80 * time.Millisecond):
				}
				hwnd, _, _ := procFindWindowW.Call(uintptr(unsafe.Pointer(class)), uintptr(unsafe.Pointer(title)))
				if hwnd == 0 {
					continue
				}
				var pid uint32
				user32Tray.NewProc("GetWindowThreadProcessId").Call(hwnd, uintptr(unsafe.Pointer(&pid)))
				if pid != uint32(os.Getpid()) {
					t.Fatal("picker launched a separate process")
				}
				if action == "disconnect" {
					cancel()
				} else {
					const wmCommand = 0x111
					button := uintptr(1)
					if action == "cancel" {
						button = 2
					}
					procPostMessageW.Call(hwnd, wmCommand, button, 0)
				}
				break
			}
			expected := map[string]error{"cancel": errPickerCancelled, "disconnect": context.Canceled}
			select {
			case err := <-done:
				if !errors.Is(err, expected[action]) {
					t.Fatalf("%s: %v", action, err)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("dialog remained open")
			}
		})
	}
}

func samePathForPicker(got, want string) bool {
	a, err := os.Stat(got)
	b, other := os.Stat(want)
	return err == nil && other == nil && os.SameFile(a, b)
}
