//go:build windows

package helper

import (
	"context"
	"fmt"
	"runtime"
	"sort"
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

	cmdPickCache     = 1001
	cmdOpenRoom      = 1002
	cmdOpenWorkspace = 1003
	cmdQuit          = 1004
	cmdClearCache    = 1005
	cmdStopOffline   = 1006
	cmdUploadBase    = 2000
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
	procCacheMessageBox        = user32Tray.NewProc("MessageBoxW")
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

// TryActivateExistingInstance acquires the v2 single-instance mutex.
// If already running, it notifies the existing tray icon to show a status balloon.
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

func loadTrayIcon() (uintptr, bool) {
	pngData := TrayIconPNG()
	if len(pngData) > 0 {
		h, _, _ := procCreateIconFromResEx.Call(
			uintptr(unsafe.Pointer(&pngData[0])),
			uintptr(len(pngData)),
			1,
			0x00030000,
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
		tip = "Apex 桌面助手（运行中）"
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

func appendMenuItem(menu uintptr, flags uint32, id uintptr, label string) {
	var ptr *uint16
	if label != "" {
		ptr, _ = syscall.UTF16PtrFromString(strings.ReplaceAll(label, "&", "&&"))
	}
	procAppendMenuW.Call(menu, uintptr(flags), id, uintptr(unsafe.Pointer(ptr)))
}

func showCacheDialog(hwnd uintptr, rc *RoomCache) {
	const (
		info    = 0x40
		confirm = 0x04 | 0x30 | 0x100 // Yes/No, warning, default to No.
		yes     = 6
	)
	message := func(text string, flags uintptr) uintptr {
		title, _ := syscall.UTF16PtrFromString("Apex · 复盘缓存")
		body, _ := syscall.UTF16PtrFromString(text)
		result, _, _ := procCacheMessageBox.Call(hwnd, uintptr(unsafe.Pointer(body)), uintptr(unsafe.Pointer(title)), flags)
		return result
	}
	rc.mu.Lock()
	path, stats := rc.root, rc.statsLocked()
	rc.mu.Unlock()
	if !stats.Configured {
		message("还没选择缓存目录，或目录不可用。清理浏览器缓存请前往复盘首页的「桌面助手」。", info)
		return
	}
	text := fmt.Sprintf("%s\n\n共 %d 段（%.1f MB），其中 %d 段正在使用。\n", path, stats.ClipCount, float64(stats.UsedBytes)/(1<<20), stats.ActiveClips)
	if stats.ClipCount == stats.ActiveClips && stats.PendingDeletes == 0 {
		message(text+"没有可清理的闲置缓存。", info)
		return
	}
	if message(text+"\n如仍在使用旧版复盘网页，请先关闭这些页面。\n清空闲置复盘缓存？原录像和导出成片都会保留。", confirm) != yes {
		return
	}
	removed, err := rc.clearIdleAt(path)
	if err != nil {
		message("缓存目录已更改，请重新打开缓存管理。", info)
		return
	}
	if rc.Stats().PendingDeletes > 0 {
		message("部分文件仍被占用，助手会自动重试。", info)
		return
	}
	message(fmt.Sprintf("已清理 %d 段闲置复盘缓存。", removed), info)
}

func showTrayContextMenu(tr *trayRuntime) {
	menu, _, _ := procCreatePopupMenu.Call()
	if menu == 0 {
		return
	}
	defer procDestroyMenu.Call(menu)

	actions := appendUploadMenu(menu, tr.opts.Uploads)
	if tr.opts.Offline != nil {
		status := tr.opts.Offline.TrayStatus()
		if status.StopPending {
			appendMenuItem(menu, mfString, cmdStopOffline, "重试停止本机剪辑")
		} else if status.Enabled {
			label := "本机剪辑 · 正在监听 " + status.Folder
			for _, job := range status.Jobs {
				if job.Status == "analyzing" || job.Status == "cutting" {
					label = fmt.Sprintf("本机剪辑 · %s · %d%%", job.Name, job.Percent)
					break
				}
			}
			appendMenuItem(menu, mfDisabled, 0, label)
			appendMenuItem(menu, mfString, cmdStopOffline, "停止本机剪辑")
		}
	}
	appendMenuItem(menu, mfString, cmdPickCache, "选择复盘缓存目录…")
	appendMenuItem(menu, mfString, cmdClearCache, "查看并清理复盘缓存…")
	appendMenuItem(menu, mfString, cmdOpenRoom, "打开复盘房")
	appendMenuItem(menu, mfString, cmdOpenWorkspace, "打开本地选片")
	appendMenuItem(menu, mfSeparator, 0, "")
	quitLabel := "退出桌面助手"
	if len(actions) > 0 {
		quitLabel += "（再次启动后尝试续传）"
	}
	appendMenuItem(menu, mfString, cmdQuit, quitLabel)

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
	if cmd >= cmdUploadBase && cmd < cmdUploadBase+uintptr(len(actions)) {
		item := actions[cmd-cmdUploadBase]
		go func() {
			job, code := tr.opts.Uploads.action("", item.id, item.action)
			if code >= 400 {
				addOrUpdateTrayIcon(tr, nimModify, "后台上传", "操作未完成，请重新查看任务状态和磁盘空间。")
				return
			}
			addOrUpdateTrayIcon(tr, nimModify, "后台上传", job.trayLabel())
		}()
		return
	}
	switch cmd {
	case cmdStopOffline:
		if tr.opts.Offline != nil {
			go func() {
				message := "已停止监听和剪辑，已保存成片会留在本机。"
				if tr.opts.Offline.TrayStop() != nil {
					message = "剪辑已暂停，停用设置没有保存。请检查目录权限或可用空间，再点「重试停止本机剪辑」。"
				}
				addOrUpdateTrayIcon(tr, nimModify, "本机剪辑", message)
			}()
		}
	case cmdPickCache:
		if tr.opts.OnPickCacheDir != nil {
			go func() {
				name, err := tr.opts.OnPickCacheDir()
				if err == nil && name != "" {
					addOrUpdateTrayIcon(tr, nimModify, "Apex 桌面助手", "复盘缓存目录已设置为："+name)
				}
			}()
		}
	case cmdClearCache:
		if tr.opts.Cache != nil {
			showCacheDialog(tr.hwnd, tr.opts.Cache)
		}
	case cmdOpenRoom:
		if tr.opts.OnOpenRoom != nil {
			go tr.opts.OnOpenRoom()
		}
	case cmdOpenWorkspace:
		if tr.opts.OnOpenWorkspace != nil {
			go tr.opts.OnOpenWorkspace()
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
		case wmLButtonUp, wmLButtonDblClk, wmRButtonUp, wmContextMenu:
			showTrayContextMenu(tr)
		}
		return 0
	case wmWakeNotify:
		if tr != nil {
			addOrUpdateTrayIcon(tr, nimModify, "Apex 桌面助手运行中", "右键托盘图标可以查看或暂停后台上传。")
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

	addOrUpdateTrayIcon(tr, nimAdd, "Apex 桌面助手已就绪", "请在复盘房的「桌面助手」中连接。右键托盘图标可查看后台上传。")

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

func appendUploadMenu(menu uintptr, q *uploadQueue) []trayUploadAction {
	if q == nil {
		return nil
	}
	jobs := q.list("")
	if len(jobs) == 0 {
		appendMenuItem(menu, mfDisabled, 0, "暂无后台上传")
		return nil
	}
	uploads, _, _ := procCreatePopupMenu.Call()
	if uploads == 0 {
		return nil
	}
	sort.SliceStable(jobs, func(i, j int) bool { return !jobs[i].State.terminal() && jobs[j].State.terminal() })
	var actions []trayUploadAction
	active := 0
	for _, job := range jobs {
		options := job.trayActions()
		if len(options) == 0 && job.Error == "" {
			appendMenuItem(uploads, mfDisabled, 0, job.trayLabel())
			continue
		}
		sub, _, _ := procCreatePopupMenu.Call()
		if sub == 0 {
			continue
		}
		if len(options) > 0 {
			active++
		}
		appendMenuItem(uploads, mfPopup, sub, job.trayLabel())
		if job.Error != "" {
			appendMenuItem(sub, mfDisabled, 0, job.Error)
		}
		for _, option := range options {
			appendMenuItem(sub, mfString, cmdUploadBase+uintptr(len(actions)), option.label)
			actions = append(actions, option)
		}
	}
	appendMenuItem(menu, mfPopup, uploads, fmt.Sprintf("后台上传（%d 段未完成）", active))
	return actions
}
