//go:build darwin && cgo && desktop_menu

package helper

/*
#cgo LDFLAGS: -framework AppKit -framework Foundation
#include "tray_darwin.h"
*/
import "C"

import (
	"context"
	"fmt"
	"runtime"
	"runtime/cgo"
	"sort"
	"strings"
	"unsafe"
)

// AppKit must run on the process's initial thread, including after server startup.
func init() { runtime.LockOSThread() }

// Finder normally reactivates the running application bundle.
func TryActivateExistingInstance() (bool, func()) { return false, func() {} }

type macTray struct {
	opts    TrayOptions
	actions []func()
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
	if opts.Tooltip == "" {
		opts.Tooltip = "Apex 桌面助手（运行中）"
	}
	tooltip := C.CString(opts.Tooltip)
	defer C.free(unsafe.Pointer(tooltip))
	handle := cgo.NewHandle(&macTray{opts: opts})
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
	tray.populate(menu, macMenuItems(tray.opts))
}

//export apexMenuAction
func apexMenuAction(handle C.uintptr_t, tag C.int) {
	tray := cgo.Handle(handle).Value().(*macTray)
	if tag == 0 {
		tray.opts.OnQuit()
	} else if tag > 0 && int(tag) <= len(tray.actions) {
		tray.actions[tag-1]()
	}
}

type macItem struct {
	title    string
	run      func()
	children []macItem
}

func (t *macTray) populate(menu unsafe.Pointer, items []macItem) {
	for _, item := range items {
		tag := 0 // disabled label or separator
		if len(item.children) > 0 {
			tag = -1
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

func macAlert(title, message, confirm string) bool {
	heading := C.CString(title)
	body := C.CString(strings.ToValidUTF8(message, "�"))
	action := C.CString(confirm)
	defer C.free(unsafe.Pointer(heading))
	defer C.free(unsafe.Pointer(body))
	defer C.free(unsafe.Pointer(action))
	return C.apexMenuAlert(heading, body, action) != 0
}

func macMenuItems(o TrayOptions) []macItem {
	items := []macItem{
		{title: "Apex 桌面助手 · v" + Version},
		{title: "打开复盘房", run: o.OnOpenRoom},
		{title: "打开本地选片工作区", run: o.OnOpenWorkspace},
		{},
	}
	uploads, active := macUploads(o.Uploads)
	items = append(items, uploads)
	if o.Offline != nil {
		items = append(items, macOfflineItems(o.Offline.TrayStatus(), o.Offline.TrayStop)...)
	}
	if o.Cache != nil {
		cache := macItem{title: "复盘缓存"}
		if o.OnPickCacheDir != nil {
			cache.children = append(cache.children, macItem{title: "选择复盘缓存目录…", run: func() {
				go func() {
					if name, err := o.OnPickCacheDir(); err != nil {
						macAlert("无法设置复盘缓存目录", "请检查目录是否可写后重试。", "")
					} else if name != "" {
						macAlert("已设置复盘缓存目录", name, "")
					}
				}()
			}})
		}
		cache.children = append(cache.children, macItem{title: "查看并清理复盘缓存…", run: func() { macManageCache(o.Cache) }})
		items = append(items, cache)
	}
	quit := "退出桌面助手"
	if active > 0 {
		quit += "（再次启动后尝试续传）"
	}
	return append(items, macItem{}, macItem{title: quit, run: o.OnQuit})
}

func macUploads(q *uploadQueue) (macItem, int) {
	if q == nil {
		return macItem{title: "后台上传不可用，请留在网页继续上传"}, 0
	}
	jobs := q.list("")
	if len(jobs) == 0 {
		return macItem{title: "暂无后台上传"}, 0
	}
	sort.SliceStable(jobs, func(i, j int) bool { return !jobs[i].State.terminal() && jobs[j].State.terminal() })
	group, active := macItem{}, 0
	for _, job := range jobs {
		item := macItem{title: job.trayLabel()}
		if job.Error != "" {
			item.children = append(item.children, macItem{title: job.Error})
		}
		if !job.State.terminal() {
			active++
		}
		for _, option := range job.trayActions() {
			item.children = append(item.children, macItem{title: option.label, run: func() {
				if option.action == "cancel" && !macAlert("取消这段后台上传？", job.trayLabel()+"\n已保存成片会保留在本机。", "取消上传") {
					return
				}
				if _, code := q.action("", option.id, option.action); code >= 400 {
					macAlert("未能更改后台上传", "请重新查看任务状态，并检查磁盘空间。", "")
				}
			}})
		}
		group.children = append(group.children, item)
	}
	group.title = fmt.Sprintf("后台上传（%d 段未完成）", active)
	return group, active
}

func macOfflineItems(s offlineStatus, stop func() error) []macItem {
	label, action := "本机剪辑 · 未开启", "停止本机剪辑…"
	if s.StopPending {
		label, action = "本机剪辑 · 停止状态未保存", "重试停止本机剪辑"
	} else if s.Enabled {
		label = "本机剪辑 · 正在监听 " + s.Folder
		for _, job := range s.Jobs {
			if job.Status == "analyzing" || job.Status == "cutting" {
				stage := "正在分析"
				if job.Status == "cutting" {
					stage = "正在剪辑"
				}
				label = fmt.Sprintf("本机剪辑 · %s %d%% · %s", stage, job.Percent, job.Name)
				break
			}
		}
	}
	items := []macItem{{title: label}}
	if s.Error != "" {
		items = append(items, macItem{title: s.Error})
	}
	if s.Enabled || s.StopPending {
		items = append(items, macItem{title: action, run: func() {
			if !s.StopPending && !macAlert("停止本机剪辑？", "将停止监听新录像，并中断未完成的任务。原录像和已保存成片都会保留。", "停止本机剪辑") {
				return
			}
			if stop() != nil {
				macAlert("无法保存停止状态", "请检查磁盘空间和写入权限，再从菜单重试停止本机剪辑。", "")
			}
		}})
	}
	return items
}

func macManageCache(cache *RoomCache) {
	cache.mu.Lock()
	path, stats := cache.root, cache.statsLocked()
	cache.mu.Unlock()
	if !stats.Configured {
		macAlert("尚未设置复盘缓存目录", "清理浏览器缓存请前往复盘首页的「桌面助手」。", "")
		return
	}
	info := fmt.Sprintf("%s\n共 %d 段（%.1f MB），其中 %d 段正在使用。", path, stats.ClipCount, float64(stats.UsedBytes)/(1<<20), stats.ActiveClips)
	if stats.ClipCount == stats.ActiveClips && stats.PendingDeletes == 0 {
		macAlert("暂无闲置复盘缓存", info, "")
		return
	}
	if !macAlert("清理闲置复盘缓存？", info+"\n请先关闭旧版复盘网页。原录像和已保存成片都会保留。", "清理闲置缓存") {
		return
	}
	go func() {
		if removed, err := cache.clearIdleAt(path); err != nil {
			macAlert("缓存目录已更改", "请重新打开缓存管理。", "")
		} else if cache.Stats().PendingDeletes > 0 {
			macAlert("部分缓存仍被占用", "助手会自动重试。", "")
		} else {
			macAlert("已清理闲置复盘缓存", fmt.Sprintf("共清理了 %d 段。", removed), "")
		}
	}()
}
