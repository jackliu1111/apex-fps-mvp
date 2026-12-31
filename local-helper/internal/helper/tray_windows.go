//go:build windows

package helper

import (
	"context"
	"fmt"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"unsafe"
)

const (
	wmDestroy       = 0x0002
	wmClose         = 0x0010
	wmLButtonUp     = 0x0202
	wmLButtonDblClk = 0x0203
	wmRButtonUp     = 0x0205
	wmContextMenu   = 0x007B
	wmApp           = 0x8000
	wmTrayIcon      = wmApp + 1
	wmWakeNotify    = wmApp + 2

	nimAdd    = 0x00000000
	nimModify = 0x00000001
	nimDelete = 0x00000002

	nifMessage = 0x00000001
	nifIcon    = 0x00000002
	nifTip     = 0x00000004
	nifInfo    = 0x00000010

	mfString    = 0x00000000
	mfPopup     = 0x00000010
	mfDisabled  = 0x00000003
	mfSeparator = 0x00000800

	tpmRightButton = 0x0002
	tpmBottomAlign = 0x0020
	tpmReturnCmd   = 0x0100

	idiApplication = 32512

	errorAlreadyExists = 183

	trayClassName  = "ApexLocalDiskHelperTrayClassV2"
	trayWindowName = "ApexLocalDiskHelperTrayV2"
	trayMutexName  = `Local\ApexLocalDiskHelper-v2`

	cmdBase = 1001
)

var (
	kernel32Tray = syscall.NewLazyDLL("kernel32.dll")
	user32Tray   = syscall.NewLazyDLL("user32.dll")
	shell32Tray  = syscall.NewLazyDLL("shell32.dll")

	procGetModuleHandleW       = kernel32Tray.NewProc("GetModuleHandleW")
	procCreateMutexW           = kernel32Tray.NewProc("CreateMutexW")
	procCloseHandleTray        = kernel32Tray.NewProc("CloseHandle")
	procRegisterClassExW       = user32Tray.NewProc("RegisterClassExW")
	procCreateWindowExW        = user32Tray.NewProc("CreateWindowExW")
	procDestroyWindow          = user32Tray.NewProc("DestroyWindow")
	procFindWindowW            = user32Tray.NewProc("FindWindowW")
	procDefWindowProcW         = user32Tray.NewProc("DefWindowProcW")
	procGetMessageW            = user32Tray.NewProc("GetMessageW")
	procTranslateMessage       = user32Tray.NewProc("TranslateMessage")
	procDispatchMessageW       = user32Tray.NewProc("DispatchMessageW")
	procPostMessageW           = user32Tray.NewProc("PostMessageW")
	procPostQuitMessage        = user32Tray.NewProc("PostQuitMessage")
	procRegisterWindowMessageW = user32Tray.NewProc("RegisterWindowMessageW")
	procLoadIconW              = user32Tray.NewProc("LoadIconW")
	procCreateIconFromResEx    = user32Tray.NewProc("CreateIconFromResourceEx")
	procDestroyIcon            = user32Tray.NewProc("DestroyIcon")
	procCreatePopupMenu        = user32Tray.NewProc("CreatePopupMenu")
	procAppendMenuW            = user32Tray.NewProc("AppendMenuW")
	procTrackPopupMenu         = user32Tray.NewProc("TrackPopupMenu")
	procDestroyMenu            = user32Tray.NewProc("DestroyMenu")
	procSetForegroundWindow    = user32Tray.NewProc("SetForegroundWindow")
	procGetCursorPos           = user32Tray.NewProc("GetCursorPos")
	procShellNotifyIconW       = shell32Tray.NewProc("Shell_NotifyIconW")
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
	ctx              context.Context
	opts             TrayOptions
	hwnd             uintptr
	icon             uintptr
	iconSize         uintptr
	customIcon       bool
	wmTaskbarCreated uint32
}

var (
	trayMu     sync.Mutex
	activeTray *trayRuntime
)

// TryActivateExistingInstance acquires the v2 single-instance mutex.
// If already running, it notifies the existing tray icon to show a status balloon.
func TryActivateExistingInstance(suffix string) (bool, func()) {
	namePtr, err := syscall.UTF16PtrFromString(trayMutexName + suffix)
	if err != nil {
		return false, func() {}
	}
	h, _, callErr := procCreateMutexW.Call(0, 0, uintptr(unsafe.Pointer(namePtr)))
	if h == 0 {
		return false, func() {}
	}
	if errno, ok := callErr.(syscall.Errno); ok && errno == errorAlreadyExists {
		_, _, _ = procCloseHandleTray.Call(h)
		classPtr, _ := syscall.UTF16PtrFromString(trayClassName + suffix)
		titlePtr, _ := syscall.UTF16PtrFromString(trayWindowName + suffix)
		if hwnd, _, _ := procFindWindowW.Call(uintptr(unsafe.Pointer(classPtr)), uintptr(unsafe.Pointer(titlePtr))); hwnd != 0 {
			_, _, _ = procPostMessageW.Call(hwnd, wmWakeNotify, 0, 0)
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

func trayIconSize() uintptr {
	const smCXSmallIcon = 49
	size, _, _ := user32Tray.NewProc("GetSystemMetrics").Call(smCXSmallIcon)
	if size == 0 {
		return 32
	}
	return size
}

func loadTrayIcon(size uintptr) (uintptr, bool) {
	pngData := TrayIconPNG()
	if len(pngData) > 0 {
		h, _, _ := procCreateIconFromResEx.Call(
			uintptr(unsafe.Pointer(&pngData[0])),
			uintptr(len(pngData)),
			1,
			0x00030000,
			size,
			size,
			0,
		)
		if h != 0 {
			return h, true
		}
	}
	h, _, _ := procLoadIconW.Call(0, idiApplication)
	return h, false
}

func buildNotifyIconData(tr *trayRuntime, msg uint32, balloonTitle, balloonBody string) notifyIconDataW {
	var nid notifyIconDataW
	nid.cbSize = uint32(unsafe.Sizeof(nid))
	nid.hWnd = tr.hwnd
	nid.uID = 1
	nid.uFlags = nifMessage | nifTip
	nid.uCallbackMessage = wmTrayIcon
	// Always attach the icon on NIM_ADD. For NIM_MODIFY balloons, a background
	// action may post while the UI replaces its icon.
	if msg == nimAdd || balloonBody == "" {
		nid.uFlags |= nifIcon
		nid.hIcon = tr.icon
	}
	copyUTF16Fixed(nid.szTip[:], trayTooltip)
	if balloonBody != "" {
		nid.uFlags |= nifInfo
		copyUTF16Fixed(nid.szInfoTitle[:], balloonTitle)
		copyUTF16Fixed(nid.szInfo[:], balloonBody)
	}
	return nid
}

func addOrUpdateTrayIcon(tr *trayRuntime, msg uint32, balloonTitle, balloonBody string) {
	nid := buildNotifyIconData(tr, msg, balloonTitle, balloonBody)
	_, _, _ = procShellNotifyIconW.Call(uintptr(msg), uintptr(unsafe.Pointer(&nid)))
}

func removeTrayIcon(hwnd uintptr) {
	var nid notifyIconDataW
	nid.cbSize = uint32(unsafe.Sizeof(nid))
	nid.hWnd = hwnd
	nid.uID = 1
	_, _, _ = procShellNotifyIconW.Call(nimDelete, uintptr(unsafe.Pointer(&nid)))
}

func appendMenuItem(menu uintptr, flags uint32, id uintptr, label string) {
	var ptr *uint16
	if label != "" {
		ptr, _ = syscall.UTF16PtrFromString(strings.ReplaceAll(label, "&", "&&"))
	}
	procAppendMenuW.Call(menu, uintptr(flags), id, uintptr(unsafe.Pointer(ptr)))
}

func populateTrayMenu(menu uintptr, items []trayItem, actions *[]func() error) {
	for _, item := range items {
		switch {
		case item.title == "":
			appendMenuItem(menu, mfSeparator, 0, "")
		case len(item.children) > 0:
			sub, _, _ := procCreatePopupMenu.Call()
			if sub != 0 {
				populateTrayMenu(sub, item.children, actions)
				appendMenuItem(menu, mfPopup, sub, item.title)
			}
		case item.run != nil:
			appendMenuItem(menu, mfString, cmdBase+uintptr(len(*actions)), item.title)
			*actions = append(*actions, item.run)
		default:
			appendMenuItem(menu, mfDisabled, 0, item.title)
		}
	}
}

func showTrayContextMenu(tr *trayRuntime) {
	menu, _, _ := procCreatePopupMenu.Call()
	if menu == 0 {
		return
	}
	defer procDestroyMenu.Call(menu)

	var actions []func() error
	populateTrayMenu(menu, tr.opts.items(tr.ctx), &actions)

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
	if cmd >= cmdBase && cmd < cmdBase+uintptr(len(actions)) {
		action := actions[cmd-cmdBase]
		go func() {
			if err := action(); err != nil && tr.ctx.Err() == nil {
				addOrUpdateTrayIcon(tr, nimModify, trayTooltip, err.Error())
			}
		}()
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
	case 0x02E0, 0x007E: // WM_DPICHANGED / WM_DISPLAYCHANGE
		if tr != nil {
			if size := trayIconSize(); size != tr.iconSize {
				old, owned := tr.icon, tr.customIcon
				tr.icon, tr.customIcon = loadTrayIcon(size)
				tr.iconSize = size
				addOrUpdateTrayIcon(tr, nimModify, "", "")
				if owned {
					procDestroyIcon.Call(old)
				}
			}
		}
	case wmTrayIcon:
		if tr == nil {
			return 0
		}
		switch uint32(lParam) {
		case wmLButtonUp, wmLButtonDblClk, wmRButtonUp, wmContextMenu:
			showTrayContextMenu(tr)
		}
		return 0
	case wmWakeNotify:
		if tr != nil {
			addOrUpdateTrayIcon(tr, nimModify, trayTooltip, "助手已在运行。")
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
	classPtr, err := syscall.UTF16PtrFromString(trayClassName + opts.InstanceSuffix)
	if err != nil {
		return err
	}
	titlePtr, err := syscall.UTF16PtrFromString(trayWindowName + opts.InstanceSuffix)
	if err != nil {
		return err
	}
	taskbarPtr, _ := syscall.UTF16PtrFromString("TaskbarCreated")
	wmTaskbar, _, _ := procRegisterWindowMessageW.Call(uintptr(unsafe.Pointer(taskbarPtr)))

	size := trayIconSize()
	icon, customIcon := loadTrayIcon(size)
	wc := wndClassExW{
		cbSize:        uint32(unsafe.Sizeof(wndClassExW{})),
		lpfnWndProc:   syscall.NewCallback(trayWndProc),
		hInstance:     hInst,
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

	if opts.notify == nil {
		opts.notify = func(message string) {
			body, _ := syscall.UTF16PtrFromString(message)
			title, _ := syscall.UTF16PtrFromString("Apex 桌面助手")
			user32Tray.NewProc("MessageBoxW").Call(hwnd, uintptr(unsafe.Pointer(body)), uintptr(unsafe.Pointer(title)), 0x40)
		}
	}
	tr := &trayRuntime{
		ctx:              ctx,
		opts:             opts,
		hwnd:             hwnd,
		icon:             icon,
		iconSize:         size,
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
		if tr.customIcon && tr.icon != 0 {
			_, _, _ = procDestroyIcon.Call(tr.icon)
		}
	}()

	var watch offlineStatus
	if opts.Server != nil && opts.Server.offline != nil {
		watch = opts.Server.offline.TrayStatus()
	}
	startupTitle, startupBody := startupTrayBalloon(watch.Enabled, watch.Folder)
	addOrUpdateTrayIcon(tr, nimAdd, startupTitle, startupBody)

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
