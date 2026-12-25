//go:build windows

package helper

import (
	"context"
	"fmt"
	"runtime"
	"sync"
	"syscall"
	"unsafe"
)

const (
	wmDestroy       = 0x0002
	wmClose         = 0x0010
	wmCommand       = 0x0111
	wmLButtonUp     = 0x0202
	wmLButtonDblClk = 0x0203
	wmRButtonUp     = 0x0205
	wmContextMenu   = 0x007B
	wmApp           = 0x8000
	wmTrayIcon      = wmApp + 1
	wmWakePanel     = wmApp + 2

	nimAdd    = 0x00000000
	nimModify = 0x00000001
	nimDelete = 0x00000002

	nifMessage = 0x00000001
	nifIcon    = 0x00000002
	nifTip     = 0x00000004
	nifInfo    = 0x00000010

	mfString    = 0x00000000
	mfSeparator = 0x00000800

	tpmRightButton = 0x0002
	tpmBottomAlign = 0x0020
	tpmReturnCmd   = 0x0100

	idiApplication = 32512

	cfUnicodeText = 13
	gmemMoveable  = 0x0002

	errorAlreadyExists = 183

	trayClassName  = "ApexLocalDiskHelperTrayClass"
	trayWindowName = "ApexLocalDiskHelperTray"
	trayMutexName  = `Local\ApexLocalDiskHelper-v1`

	cmdOpenHome  = 1001
	cmdOpenRoom  = 1002
	cmdCopyToken = 1003
	cmdOpenPanel = 1004
	cmdQuit      = 1005
)

var (
	kernel32Tray = syscall.NewLazyDLL("kernel32.dll")
	user32Tray   = syscall.NewLazyDLL("user32.dll")
	shell32Tray  = syscall.NewLazyDLL("shell32.dll")

	procGetModuleHandleW        = kernel32Tray.NewProc("GetModuleHandleW")
	procCreateMutexW            = kernel32Tray.NewProc("CreateMutexW")
	procCloseHandleTray         = kernel32Tray.NewProc("CloseHandle")
	procGlobalAlloc             = kernel32Tray.NewProc("GlobalAlloc")
	procGlobalLock              = kernel32Tray.NewProc("GlobalLock")
	procGlobalUnlock            = kernel32Tray.NewProc("GlobalUnlock")
	procGlobalFree              = kernel32Tray.NewProc("GlobalFree")
	procRtlMoveMemory           = kernel32Tray.NewProc("RtlMoveMemory")
	procRegisterClassExW        = user32Tray.NewProc("RegisterClassExW")
	procCreateWindowExW         = user32Tray.NewProc("CreateWindowExW")
	procDestroyWindow           = user32Tray.NewProc("DestroyWindow")
	procFindWindowW             = user32Tray.NewProc("FindWindowW")
	procDefWindowProcW          = user32Tray.NewProc("DefWindowProcW")
	procGetMessageW             = user32Tray.NewProc("GetMessageW")
	procTranslateMessage        = user32Tray.NewProc("TranslateMessage")
	procDispatchMessageW        = user32Tray.NewProc("DispatchMessageW")
	procPostMessageW            = user32Tray.NewProc("PostMessageW")
	procPostQuitMessage         = user32Tray.NewProc("PostQuitMessage")
	procRegisterWindowMessageW  = user32Tray.NewProc("RegisterWindowMessageW")
	procLoadIconW               = user32Tray.NewProc("LoadIconW")
	procCreateIconFromResEx     = user32Tray.NewProc("CreateIconFromResourceEx")
	procDestroyIcon             = user32Tray.NewProc("DestroyIcon")
	procCreatePopupMenu         = user32Tray.NewProc("CreatePopupMenu")
	procAppendMenuW             = user32Tray.NewProc("AppendMenuW")
	procTrackPopupMenu          = user32Tray.NewProc("TrackPopupMenu")
	procDestroyMenu             = user32Tray.NewProc("DestroyMenu")
	procSetForegroundWindow     = user32Tray.NewProc("SetForegroundWindow")
	procGetCursorPos            = user32Tray.NewProc("GetCursorPos")
	procOpenClipboard           = user32Tray.NewProc("OpenClipboard")
	procEmptyClipboard          = user32Tray.NewProc("EmptyClipboard")
	procSetClipboardData        = user32Tray.NewProc("SetClipboardData")
	procCloseClipboard          = user32Tray.NewProc("CloseClipboard")
	procShellNotifyIconW        = shell32Tray.NewProc("Shell_NotifyIconW")
)

type wndClassExW struct {
	cbSize        uint32
	style         uint32
	lpfnWndProc   uintptr
	cbClsExtra    int32
	cbWndExtra    int32
	hInstance     uintptr
	hIcon         uintptr
	hCursor       uintptr
	hbrBackground uintptr
	lpszMenuName  *uint16
	lpszClassName *uint16
	hIconSm       uintptr
}

type winPoint struct {
	x int32
	y int32
}

type winMsg struct {
	hwnd    uintptr
	message uint32
	wParam  uintptr
	lParam  uintptr
	time    uint32
	pt      winPoint
}

type notifyIconDataW struct {
	cbSize           uint32
	hWnd             uintptr
	uID              uint32
	uFlags           uint32
	uCallbackMessage uint32
	hIcon            uintptr
	szTip            [128]uint16
	dwState          uint32
	dwStateMask      uint32
	szInfo           [256]uint16
	uVersion         uint32
	szInfoTitle      [64]uint16
	dwInfoFlags      uint32
	guidItem         [16]byte
	hBalloonIcon     uintptr
}

type trayRuntime struct {
	opts             TrayOptions
	hwnd             uintptr
	icon             uintptr
	customIcon       bool
	wmTaskbarCreated uint32
}

var (
	trayMu     sync.Mutex
	activeTray *trayRuntime
)

// TryActivateExistingInstance acquires the single-instance Windows mutex.
// If another tray instance is already running, it signals that instance to open
// its control panel and returns activated=true.
func TryActivateExistingInstance() (bool, func()) {
	namePtr, err := syscall.UTF16PtrFromString(trayMutexName)
	if err != nil {
		return false, func() {}
	}
	h, _, callErr := procCreateMutexW.Call(0, 0, uintptr(unsafe.Pointer(namePtr)))
	if h == 0 {
		return false, func() {}
	}
	if errno, ok := callErr.(syscall.Errno); ok && errno == errorAlreadyExists {
		_, _, _ = procCloseHandleTray.Call(h)
		classPtr, _ := syscall.UTF16PtrFromString(trayClassName)
		titlePtr, _ := syscall.UTF16PtrFromString(trayWindowName)
		if hwnd, _, _ := procFindWindowW.Call(uintptr(unsafe.Pointer(classPtr)), uintptr(unsafe.Pointer(titlePtr))); hwnd != 0 {
			_, _, _ = procPostMessageW.Call(hwnd, wmWakePanel, 0, 0)
		}
		return true, func() {}
	}
	return false, func() {
		_, _, _ = procCloseHandleTray.Call(h)
	}
}

func copyUTF16Fixed(dst []uint16, s string) {
	u16, err := syscall.UTF16FromString(s)
	if err != nil {
		return
	}
	n := len(u16)
	if n > len(dst) {
		n = len(dst) - 1
	}
	copy(dst, u16[:n])
	if len(dst) > 0 {
		dst[len(dst)-1] = 0
	}
}

func loadTrayIcon() (uintptr, bool) {
	pngData := TrayIconPNG()
	if len(pngData) > 0 {
		h, _, _ := procCreateIconFromResEx.Call(
			uintptr(unsafe.Pointer(&pngData[0])),
			uintptr(len(pngData)),
			1,          // TRUE = icon
			0x00030000, // dwVer
			32,
			32,
			0,
		)
		if h != 0 {
			return h, true
		}
	}
	h, _, _ := procLoadIconW.Call(0, idiApplication)
	return h, false
}

func addOrUpdateTrayIcon(tr *trayRuntime, msg uint32, balloonTitle, balloonBody string) {
	var nid notifyIconDataW
	nid.cbSize = uint32(unsafe.Sizeof(nid))
	nid.hWnd = tr.hwnd
	nid.uID = 1
	nid.uFlags = nifMessage | nifIcon | nifTip
	nid.uCallbackMessage = wmTrayIcon
	nid.hIcon = tr.icon
	tip := tr.opts.Tooltip
	if tip == "" {
		tip = "Apex 本机磁盘助手（点击打开控制面板）"
	}
	copyUTF16Fixed(nid.szTip[:], tip)
	if balloonBody != "" {
		nid.uFlags |= nifInfo
		copyUTF16Fixed(nid.szInfoTitle[:], balloonTitle)
		copyUTF16Fixed(nid.szInfo[:], balloonBody)
	}
	_, _, _ = procShellNotifyIconW.Call(uintptr(msg), uintptr(unsafe.Pointer(&nid)))
}

func removeTrayIcon(hwnd uintptr) {
	var nid notifyIconDataW
	nid.cbSize = uint32(unsafe.Sizeof(nid))
	nid.hWnd = hwnd
	nid.uID = 1
	_, _, _ = procShellNotifyIconW.Call(nimDelete, uintptr(unsafe.Pointer(&nid)))
}

func setWindowsClipboardText(hwnd uintptr, text string) bool {
	u16, err := syscall.UTF16FromString(text)
	if err != nil {
		return false
	}
	byteLen := uintptr(len(u16) * 2)
	hMem, _, _ := procGlobalAlloc.Call(gmemMoveable, byteLen)
	if hMem == 0 {
		return false
	}
	ptr, _, _ := procGlobalLock.Call(hMem)
	if ptr == 0 {
		_, _, _ = procGlobalFree.Call(hMem)
		return false
	}
	_, _, _ = procRtlMoveMemory.Call(ptr, uintptr(unsafe.Pointer(&u16[0])), byteLen)
	_, _, _ = procGlobalUnlock.Call(hMem)

	if ok, _, _ := procOpenClipboard.Call(hwnd); ok == 0 {
		_, _, _ = procGlobalFree.Call(hMem)
		return false
	}
	defer procCloseClipboard.Call()
	_, _, _ = procEmptyClipboard.Call()
	if res, _, _ := procSetClipboardData.Call(cfUnicodeText, hMem); res == 0 {
		_, _, _ = procGlobalFree.Call(hMem)
		return false
	}
	return true
}

func appendMenuItem(menu uintptr, flags uint32, id uintptr, label string) {
	var ptr uintptr
	if label != "" {
		if u16, err := syscall.UTF16PtrFromString(label); err == nil {
			ptr = uintptr(unsafe.Pointer(u16))
		}
	}
	_, _, _ = procAppendMenuW.Call(menu, uintptr(flags), id, ptr)
}

func showTrayContextMenu(tr *trayRuntime) {
	menu, _, _ := procCreatePopupMenu.Call()
	if menu == 0 {
		return
	}
	defer procDestroyMenu.Call(menu)

	appendMenuItem(menu, mfString, cmdOpenHome, "打开主页（高速节点）")
	appendMenuItem(menu, mfString, cmdOpenRoom, "直接进入复盘大厅")
	appendMenuItem(menu, mfString, cmdCopyToken, "复制本机配对码")
	appendMenuItem(menu, mfString, cmdOpenPanel, "离线应急面板")
	appendMenuItem(menu, mfSeparator, 0, "")
	appendMenuItem(menu, mfString, cmdQuit, "退出本机磁盘助手")

	var pt winPoint
	_, _, _ = procGetCursorPos.Call(uintptr(unsafe.Pointer(&pt)))
	_, _, _ = procSetForegroundWindow.Call(tr.hwnd)
	cmd, _, _ := procTrackPopupMenu.Call(
		menu,
		tpmRightButton|tpmBottomAlign|tpmReturnCmd,
		uintptr(pt.x),
		uintptr(pt.y),
		0,
		tr.hwnd,
		0,
	)
	switch cmd {
	case cmdOpenHome:
		if tr.opts.OnOpenHome != nil {
			go tr.opts.OnOpenHome()
		}
	case cmdOpenRoom:
		if tr.opts.OnOpenRoom != nil {
			go tr.opts.OnOpenRoom()
		}
	case cmdOpenPanel:
		if tr.opts.OnOpenPanel != nil {
			go tr.opts.OnOpenPanel()
		}
	case cmdCopyToken:
		if tr.opts.Token != "" && setWindowsClipboardText(tr.hwnd, tr.opts.Token) {
			addOrUpdateTrayIcon(tr, nimModify, "Apex 本机磁盘助手", "已复制本机配对码，可直接到网页中粘贴。")
		}
	case cmdQuit:
		if tr.opts.OnQuit != nil {
			go tr.opts.OnQuit()
		}
	}
}

func trayWndProc(hwnd uintptr, msg uint32, wParam, lParam uintptr) uintptr {
	trayMu.Lock()
	tr := activeTray
	trayMu.Unlock()

	if tr != nil && tr.wmTaskbarCreated != 0 && msg == tr.wmTaskbarCreated {
		addOrUpdateTrayIcon(tr, nimAdd, "", "")
		return 0
	}

	switch msg {
	case wmTrayIcon:
		if tr == nil {
			return 0
		}
		switch uint32(lParam) {
		case wmLButtonUp, wmLButtonDblClk:
			if tr.opts.OnOpenHome != nil {
				go tr.opts.OnOpenHome()
			} else if tr.opts.OnOpenPanel != nil {
				go tr.opts.OnOpenPanel()
			}
		case wmRButtonUp, wmContextMenu:
			showTrayContextMenu(tr)
		}
		return 0
	case wmWakePanel:
		if tr != nil {
			if tr.opts.OnOpenHome != nil {
				go tr.opts.OnOpenHome()
			} else if tr.opts.OnOpenPanel != nil {
				go tr.opts.OnOpenPanel()
			}
		}
		return 0
	case wmClose:
		_, _, _ = procDestroyWindow.Call(hwnd)
		return 0
	case wmDestroy:
		removeTrayIcon(hwnd)
		_, _, _ = procPostQuitMessage.Call(0)
		return 0
	}

	ret, _, _ := procDefWindowProcW.Call(hwnd, uintptr(msg), wParam, lParam)
	return ret
}

// RunTray creates a hidden Win32 window with a system tray icon and runs its
// message loop until ctx is cancelled.
func RunTray(ctx context.Context, opts TrayOptions) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	hInst, _, _ := procGetModuleHandleW.Call(0)
	classPtr, err := syscall.UTF16PtrFromString(trayClassName)
	if err != nil {
		return err
	}
	titlePtr, err := syscall.UTF16PtrFromString(trayWindowName)
	if err != nil {
		return err
	}
	taskbarPtr, _ := syscall.UTF16PtrFromString("TaskbarCreated")
	wmTaskbar, _, _ := procRegisterWindowMessageW.Call(uintptr(unsafe.Pointer(taskbarPtr)))

	icon, customIcon := loadTrayIcon()
	wc := wndClassExW{
		cbSize:        uint32(unsafe.Sizeof(wndClassExW{})),
		lpfnWndProc:   syscall.NewCallback(trayWndProc),
		hInstance:     hInst,
		hIcon:         icon,
		hIconSm:       icon,
		lpszClassName: classPtr,
	}
	_, _, _ = procRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc)))

	hwnd, _, callErr := procCreateWindowExW.Call(
		0,
		uintptr(unsafe.Pointer(classPtr)),
		uintptr(unsafe.Pointer(titlePtr)),
		0,
		0, 0, 0, 0,
		0, 0, hInst, 0,
	)
	if hwnd == 0 {
		if customIcon && icon != 0 {
			_, _, _ = procDestroyIcon.Call(icon)
		}
		return fmt.Errorf("create tray window: %w", callErr)
	}

	tr := &trayRuntime{
		opts:             opts,
		hwnd:             hwnd,
		icon:             icon,
		customIcon:       customIcon,
		wmTaskbarCreated: uint32(wmTaskbar),
	}
	trayMu.Lock()
	activeTray = tr
	trayMu.Unlock()
	defer func() {
		trayMu.Lock()
		if activeTray == tr {
			activeTray = nil
		}
		trayMu.Unlock()
		if customIcon && icon != 0 {
			_, _, _ = procDestroyIcon.Call(icon)
		}
	}()

	addOrUpdateTrayIcon(tr, nimAdd, "", "")

	go func() {
		<-ctx.Done()
		_, _, _ = procPostMessageW.Call(hwnd, wmClose, 0, 0)
	}()

	var m winMsg
	for {
		ret, _, _ := procGetMessageW.Call(uintptr(unsafe.Pointer(&m)), 0, 0, 0)
		if int32(ret) <= 0 {
			break
		}
		_, _, _ = procTranslateMessage.Call(uintptr(unsafe.Pointer(&m)))
		_, _, _ = procDispatchMessageW.Call(uintptr(unsafe.Pointer(&m)))
	}
	return nil
}
