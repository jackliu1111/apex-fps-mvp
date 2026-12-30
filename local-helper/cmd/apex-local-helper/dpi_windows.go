package main

import "syscall"

// Set the default before the first HWND, including when started without a tray.
// Per-monitor V2 lets Windows draw menus and shell dialogs at the monitor DPI.
func init() {
	user := syscall.NewLazyDLL("user32.dll")
	if set := user.NewProc("SetProcessDpiAwarenessContext"); set.Find() == nil {
		const perMonitorV2 = ^uintptr(3) // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 (-4)
		if ok, _, _ := set.Call(perMonitorV2); ok != 0 {
			return
		}
	}
	user.NewProc("SetProcessDPIAware").Call()
}
