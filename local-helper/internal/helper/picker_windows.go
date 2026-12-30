//go:build windows

package helper

import (
	"context"
	"fmt"
	"runtime"
	"syscall"
	"time"
	"unsafe"
)

var (
	ole32         = syscall.NewLazyDLL("ole32.dll")
	fileOpenClass = syscall.GUID{Data1: 0xdc1c5a9c, Data2: 0xe88a, Data3: 0x4dde, Data4: [8]byte{0xa5, 0xa1, 0x60, 0xf8, 0x2a, 0x20, 0xae, 0xf7}}
	fileOpenIID   = syscall.GUID{Data1: 0xd57c7288, Data2: 0xd4ad, Data3: 0x4768, Data4: [8]byte{0xbe, 0x02, 0x9d, 0x96, 0x95, 0x32, 0xd9, 0x60}}
	shellItemIID  = syscall.GUID{Data1: 0x43826d1e, Data2: 0xe718, Data3: 0x42ee, Data4: [8]byte{0xbc, 0x55, 0xa1, 0xe2, 0x61, 0xc3, 0x7b, 0xfe}}
)

// The inherited slots in the Windows SDK's IFileDialog and IShellItem vtables.
type fileDialog struct {
	vt *struct {
		unknown                                          [2]uintptr
		release, show                                    uintptr
		filters                                          [5]uintptr
		setOptions, getOptions, defaultFolder, setFolder uintptr
		selection                                        [4]uintptr
		setTitle                                         uintptr
		labels                                           [2]uintptr
		getResult                                        uintptr
	}
}
type shellItem struct {
	vt *struct {
		unknown                               [2]uintptr
		release, bind, parent, getDisplayName uintptr
	}
}

func pickerError(hr uintptr) error {
	if int32(hr) >= 0 {
		return nil
	}
	if uint32(hr) == 0x800704c7 { // HRESULT_FROM_WIN32(ERROR_CANCELLED)
		return errPickerCancelled
	}
	return fmt.Errorf("Windows 文件夹选择器错误（0x%08X）", uint32(hr))
}

func (d *fileDialog) startIn(path string) {
	if path == "" {
		return
	}
	name, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return
	}
	var folder *shellItem
	hr, _, _ := shell32Tray.NewProc("SHCreateItemFromParsingName").Call(
		uintptr(unsafe.Pointer(name)), 0, uintptr(unsafe.Pointer(&shellItemIID)), uintptr(unsafe.Pointer(&folder)))
	if int32(hr) < 0 { // Offline drive: let Explorer choose its default.
		return
	}
	defer syscall.SyscallN(folder.vt.release, uintptr(unsafe.Pointer(folder)))
	syscall.SyscallN(d.vt.setFolder, uintptr(unsafe.Pointer(d)), uintptr(unsafe.Pointer(folder)))
}

func pickDirectoryNative(ctx context.Context, prompt, initial string) (string, error) {
	// Keep the shell dialog and every COM call on one apartment thread.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	const apartmentThreaded = 2
	hr, _, _ := ole32.NewProc("CoInitializeEx").Call(0, apartmentThreaded)
	if err := pickerError(hr); err != nil {
		return "", err
	}
	defer ole32.NewProc("CoUninitialize").Call()

	var d *fileDialog
	const inProcServer = 1
	hr, _, _ = ole32.NewProc("CoCreateInstance").Call(uintptr(unsafe.Pointer(&fileOpenClass)), 0, inProcServer,
		uintptr(unsafe.Pointer(&fileOpenIID)), uintptr(unsafe.Pointer(&d)))
	if err := pickerError(hr); err != nil {
		return "", err
	}
	self := uintptr(unsafe.Pointer(d))
	defer syscall.SyscallN(d.vt.release, self)
	var options uint32
	hr, _, _ = syscall.SyscallN(d.vt.getOptions, self, uintptr(unsafe.Pointer(&options)))
	if err := pickerError(hr); err != nil {
		return "", err
	}
	const pickFolders, forceFileSystem, pathMustExist, dontAddToRecent = 0x20, 0x40, 0x800, 0x2000000
	hr, _, _ = syscall.SyscallN(d.vt.setOptions, self, uintptr(options|pickFolders|forceFileSystem|pathMustExist|dontAddToRecent))
	if err := pickerError(hr); err != nil {
		return "", err
	}
	title, err := syscall.UTF16PtrFromString(prompt)
	if err != nil {
		return "", err
	}
	hr, _, _ = syscall.SyscallN(d.vt.setTitle, self, uintptr(unsafe.Pointer(title)))
	if err := pickerError(hr); err != nil {
		return "", err
	}
	d.startIn(initial)
	if err := ctx.Err(); err != nil {
		return "", err
	}
	finish := cancelPickerOnDisconnect(ctx)
	hr, _, _ = syscall.SyscallN(d.vt.show, self, 0)
	finish()
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if err := pickerError(hr); err != nil {
		return "", err
	}
	var result *shellItem
	hr, _, _ = syscall.SyscallN(d.vt.getResult, self, uintptr(unsafe.Pointer(&result)))
	if err := pickerError(hr); err != nil {
		return "", err
	}
	defer syscall.SyscallN(result.vt.release, uintptr(unsafe.Pointer(result)))
	const fileSystemPath = 0x80058000
	var path *uint16
	hr, _, _ = syscall.SyscallN(result.vt.getDisplayName, uintptr(unsafe.Pointer(result)), fileSystemPath, uintptr(unsafe.Pointer(&path)))
	if err := pickerError(hr); err != nil {
		return "", err
	}
	defer ole32.NewProc("CoTaskMemFree").Call(uintptr(unsafe.Pointer(path)))
	length, _, _ := kernel32Tray.NewProc("lstrlenW").Call(uintptr(unsafe.Pointer(path)))
	return syscall.UTF16ToString(unsafe.Slice(path, length)), nil
}

// A browser tab can disappear while Show is blocked. Close only the dialog
// on this dedicated thread, and finish before returning the thread to Go.
var closePickerWindow = syscall.NewCallback(func(hwnd, _ uintptr) uintptr {
	var class [16]uint16
	user32Tray.NewProc("GetClassNameW").Call(hwnd, uintptr(unsafe.Pointer(&class[0])), uintptr(len(class)))
	if syscall.UTF16ToString(class[:]) == "#32770" {
		procPostMessageW.Call(hwnd, wmClose, 0, 0)
	}
	return 1
})

func cancelPickerOnDisconnect(ctx context.Context) func() {
	tid, _, _ := kernel32Tray.NewProc("GetCurrentThreadId").Call()
	done, stopped := make(chan struct{}), make(chan struct{})
	stop := context.AfterFunc(ctx, func() {
		defer close(stopped)
		for {
			user32Tray.NewProc("EnumThreadWindows").Call(tid, closePickerWindow, 0)
			select {
			case <-done:
				return
			case <-time.After(100 * time.Millisecond):
			}
		}
	})
	return func() {
		close(done)
		if !stop() {
			<-stopped
		}
	}
}
