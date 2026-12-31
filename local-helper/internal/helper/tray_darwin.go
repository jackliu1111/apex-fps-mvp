//go:build darwin && cgo && desktop_menu

package helper

/*
#cgo LDFLAGS: -framework AppKit -framework Foundation
#include "tray_darwin.h"
*/
import "C"

import (
	"context"
	"runtime"
	"runtime/cgo"
	"strings"
	"unsafe"
)

// AppKit must run on the process's initial thread, including after server startup.
func init() { runtime.LockOSThread() }

// Finder normally reactivates the running application bundle.
func TryActivateExistingInstance(string) (bool, func()) { return false, func() {} }

type macTray struct {
	ctx     context.Context
	opts    TrayOptions
	actions []func() error
}

func RunTray(ctx context.Context, opts TrayOptions) error {
	if ctx.Err() != nil {
		return nil
	}
	ctx, stop := context.WithCancel(ctx)
	defer stop()
	quit := opts.OnQuit
	opts.OnQuit = func() {
		stop()
		if quit != nil {
			quit()
		}
	}
	if opts.notify == nil {
		opts.notify = macTrayMessage
	}
	tooltip := C.CString(trayTooltip)
	defer C.free(unsafe.Pointer(tooltip))
	handle := cgo.NewHandle(&macTray{ctx: ctx, opts: opts})
	defer handle.Delete()
	unregister := context.AfterFunc(ctx, func() { C.apexMenuStop() })
	defer unregister()
	C.apexMenuRun(C.uintptr_t(handle), tooltip)
	return nil
}

// Only the main thread rebuilds and dispatches the menu. AppKit stores integer
// command tags, never pointers to Go closures, queue records or credentials.
//
//export apexMenuPopulate
func apexMenuPopulate(handle C.uintptr_t, menu unsafe.Pointer) {
	tray := cgo.Handle(handle).Value().(*macTray)
	tray.actions = nil
	tray.populate(menu, tray.opts.items(tray.ctx))
}

//export apexMenuAction
func apexMenuAction(handle C.uintptr_t, tag C.int) {
	tray := cgo.Handle(handle).Value().(*macTray)
	if tag == C.APEX_MENU_TAG_QUIT {
		tray.opts.OnQuit()
	} else if tag > 0 && int(tag) <= len(tray.actions) {
		action := tray.actions[tag-1]
		go func() {
			if err := action(); err != nil && tray.ctx.Err() == nil {
				macTrayMessage(err.Error())
			}
		}()
	}
}

func macTrayMessage(text string) {
	message := C.CString(strings.ToValidUTF8(text, "�"))
	defer C.free(unsafe.Pointer(message))
	C.apexMenuMessage(message)
}

func (t *macTray) populate(menu unsafe.Pointer, items []trayItem) {
	for _, item := range items {
		tag := int(C.APEX_MENU_TAG_DISABLED)
		if len(item.children) > 0 {
			tag = int(C.APEX_MENU_TAG_SUBMENU)
		} else if item.run != nil {
			t.actions = append(t.actions, item.run)
			tag = len(t.actions)
		}
		title := C.CString(strings.ToValidUTF8(item.title, "�"))
		sub := C.apexMenuAdd(menu, title, C.int(tag))
		C.free(unsafe.Pointer(title))
		if sub != nil {
			t.populate(sub, item.children)
		}
	}
}
