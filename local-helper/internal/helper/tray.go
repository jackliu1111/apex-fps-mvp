package helper

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"slices"
	"strings"
)

// Both native renderers dispatch actions from the same menu snapshot. A click
// refers to the recording, watch grant or binding shown when the menu opened.
type TrayOptions struct {
	Server         *Server
	Pages          LaunchPages
	InstanceSuffix string
	Open           func(string) error
	OnQuit         func()
}

const trayTooltip = "Apex 桌面助手"

type trayItem struct {
	title    string
	run      func() error
	children []trayItem
}

func trayName(name string) string {
	text := []rune(strings.Join(strings.Fields(name), " "))
	if len(text) > 48 {
		return string(text[:16]) + "…" + string(text[len(text)-30:])
	}
	return string(text)
}

func (o TrayOptions) items(ctx context.Context) []trayItem {
	return o.menu(ctx, false)
}

func (o TrayOptions) menu(ctx context.Context, compact bool) []trayItem {
	s := o.Server
	addr := s.ListenAddr()
	workspace := o.Pages.WorkspaceURL(addr)
	launch := func(target string) func() error {
		return func() error {
			if err := o.Open(target); err != nil {
				return errors.New("无法打开浏览器，请检查默认浏览器设置。")
			}
			return nil
		}
	}
	pick := func(scope, prompt string) func() error {
		return func() error {
			_, _, err := s.PickDirectory(ctx, scope, prompt)
			if errors.Is(err, errFolderOverlap) {
				return errFolderOverlap
			}
			if err != nil {
				return errors.New("无法使用该目录，请检查目录权限或更换目录。")
			}
			return nil
		}
	}
	viewers := s.workspaceViewers("")
	choose := func(title, suffix string, room bool) trayItem {
		item := trayItem{title: title}
		if len(viewers) == 0 {
			target := workspace + suffix
			if room {
				target = o.Pages.RoomURL(addr)
			}
			item.run = launch(target)
			return item
		}
		for _, v := range viewers {
			pages := LaunchPages{room: v.Origin + v.BasePath + "/", workspace: o.Pages.viewerWorkspace(v.roomAddress)}
			if pages.workspace == "" {
				continue
			}
			target := pages.WorkspaceURL(addr) + "&room=" + url.QueryEscape(v.RoomID) + "&seat=" + url.QueryEscape(v.Member) + suffix + "#control=" + url.QueryEscape(s.viewers.trayControl(v))
			if room {
				target = pages.RoomURL(addr) + "&room=" + url.QueryEscape(v.RoomID) + "#viewer=" + url.QueryEscape(v.ViewerID)
			}
			open := func() error {
				if !slices.Contains(s.workspaceViewers(""), v) {
					return errors.New("复盘房连接已变化，请重新打开菜单")
				}
				return launch(target)()
			}
			label := trayName(v.Name) + " · 房间号：" + v.RoomID
			if len(viewers) == 1 {
				item.run = open
				if room {
					item.title = "返回复盘房 · " + label
				}
				return item
			}
			label += " · " + v.Member[max(0, len(v.Member)-6):]
			item.children = append(item.children, trayItem{title: label, run: open})
		}
		if room {
			item.title = fmt.Sprintf("已连接 %d 个身份", len(viewers))
			item.children = append(item.children, trayItem{}, trayItem{title: "新建或加入复盘房", run: launch(o.Pages.RoomURL(addr))})
		}
		return item
	}
	var watch offlineStatus
	if s.offline != nil {
		watch = s.offline.TrayStatus()
	}
	folder := trayItem{title: "选择监听目录", run: pick(ScopeWatch, "")}
	pause := trayItem{title: "暂停监听"}
	if watch.Enabled {
		folder.title = "监听目录 · " + trayName(watch.Folder)
		if watch.Paused {
			pause.title = "继续监听"
		}
		pause.run = func() error { return s.offline.setPaused(!watch.Paused, watch.WatchRevision) }
	} else if watch.StopPending {
		pause = trayItem{title: "重试停止监听", run: func() error {
			q := s.offline
			q.mu.Lock()
			defer q.mu.Unlock()
			if q.closed || q.state.Enabled || !q.diskEnabled || q.state.Revision != watch.WatchRevision {
				return errOfflineDirectory
			}
			return q.saveLocked()
		}}
	}
	binding := s.AutoUploadStatus()
	auto := choose("自动上传 · 未开启", "&bind=1", false)
	if binding.Active || binding.Stage == "connecting" {
		auto = trayItem{title: "自动上传 · 连接中（点击停止）"}
		if binding.Active {
			auto.title = "✓ 自动上传中 · " + trayName(binding.Name) + " · 房间号：" + binding.RoomID + "（点击停止）"
		}
		auto.run = func() error { return s.StopAutoUpload(binding.Generation) }
	}
	var recent []trayItem
	used := s.cache.StatsSnapshot().UsedBytes
	staged, deliveries := s.staging.traySnapshot(watch.WatchRevision)
	used += staged
	if len(watch.Jobs) == 0 {
		recent = append(recent, trayItem{title: "暂无录像"})
	}
	column := " · "
	if compact {
		column = "\t" // Win32 aligns the status column independently of filename length.
	}
	for i := len(watch.Jobs) - 1; i >= max(0, len(watch.Jobs)-5); i-- {
		job := watch.Jobs[i]
		recent = append(recent, choose(trayName(job.Name)+column+trayPhase(job, binding, deliveries[job.ID]), "&recording="+url.QueryEscape(job.ID), false))
	}
	size := fmt.Sprintf("%.1f MB", float64(used)/(1<<20))
	if used == 0 {
		size = "0 MB"
	} else if used >= 1<<30 {
		size = fmt.Sprintf("%.2f GB", float64(used)/(1<<30))
	}
	cache := trayItem{title: "缓存 · " + size, children: []trayItem{
		{title: "更换缓存目录", run: pick(ScopeRoomCache, "更换缓存目录")},
		{title: "清理缓存", run: func() error { s.ClearIdleCache(); return nil }},
	}}
	var roomOptions []trayItem
	if rooms := s.recentRooms(""); len(rooms) > 0 {
		item := trayItem{title: "最近的复盘房"}
		for _, v := range rooms {
			pages := LaunchPages{room: v.Origin + v.BasePath + "/"}
			target := pages.RoomURL(addr) + "&room=" + url.QueryEscape(v.RoomID) + "&seat=" + url.QueryEscape(v.Member)
			item.children = append(item.children, trayItem{title: trayName(v.Name) + " · 房间号：" + v.RoomID + " · " + v.Member[max(0, len(v.Member)-6):], run: launch(target)})
		}
		roomOptions = append(roomOptions, item)
	}
	if len(viewers) == 1 {
		roomOptions = append(roomOptions, trayItem{title: "新建或加入复盘房", run: launch(o.Pages.RoomURL(addr))})
	}
	workspaceItem := choose("打开本地选片", "", false)
	room := choose("打开复盘房", "", true)
	quit := trayItem{title: "退出助手", run: func() error { o.OnQuit(); return nil }}
	if !compact {
		items := []trayItem{folder, pause, auto, {}, {title: "最近录像"}}
		items = append(items, recent...)
		items = append(items, trayItem{})
		items = append(items, roomOptions...)
		return append(items, workspaceItem, room, trayItem{}, cache, quit)
	}

	// Group secondary actions without changing the identity captured by choose
	// or the generation checked by StopAutoUpload.
	workspaceItem.title = "去本地选片"
	if watch.Enabled {
		change := trayItem{title: "更换监听目录…", run: folder.run}
		folder.run = nil
		folder.children = []trayItem{pause, change}
		if watch.Paused {
			folder.title = "已暂停 · " + trayName(watch.Folder)
		}
	} else if watch.StopPending {
		folder = pause
	}
	if auto.run != nil && (binding.Active || binding.Stage == "connecting") {
		stop := trayItem{title: "停止自动上传", run: auto.run}
		auto = trayItem{title: "自动上传 · 连接中", children: []trayItem{stop}}
		if binding.Active {
			auto.title = "自动上传 · 已开启"
			auto.children = []trayItem{
				{title: "房间号：" + binding.RoomID},
				{title: "上传身份 · " + trayName(binding.Name)},
				{}, stop,
			}
		}
	} else {
		auto.title = "开启自动上传…"
	}
	if len(roomOptions) > 0 {
		if len(room.children) > 0 {
			room.children = append(room.children, roomOptions...)
		} else {
			room = trayItem{title: "复盘房", children: append([]trayItem{room}, roomOptions...)}
		}
	}
	return []trayItem{workspaceItem, {title: "最近录像", children: recent}, room, {},
		folder, auto, cache, {}, quit}
}

// Menu opening must not stat or verify saved videos on a potentially slow
// volume. Only read the in-memory counters, never paths, tokens or file data.
func (a *stagingArea) traySnapshot(revision uint64) (int64, map[string][]deliveryView) {
	if a == nil {
		return 0, nil
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	byRecording := make(map[string][]deliveryView)
	for _, j := range a.deliveries.jobs {
		if j.WatchRevision == revision && j.State != uploadCancelled {
			byRecording[j.RecordingID] = append(byRecording[j.RecordingID], j.deliveryView)
		}
	}
	return a.used, byRecording
}

func trayPhase(job offlineJob, binding AutoUploadStatus, deliveries []deliveryView) string {
	switch job.Status {
	case "unanalyzed":
		return "未分析"
	case "queued":
		return "排队中"
	case "analyzing":
		return fmt.Sprintf("分析 %d%%", job.Percent)
	case "empty":
		return "无候选片段"
	case "failed":
		return "分析失败"
	case "unavailable":
		return "原录像不可用"
	case "pending":
		return "等待停录"
	case "ready":
	default:
		return "等待中"
	}
	if binding.RecordingID == job.ID && binding.Stage == "cutting" {
		return fmt.Sprintf("裁剪 %d%%", binding.Percent)
	}
	if binding.RecordingID == job.ID && binding.Stage == "failed" {
		return "上传失败"
	}
	room := roomAddress{Origin: binding.Origin, BasePath: binding.BasePath, RoomID: binding.RoomID}
	if !binding.Active && len(deliveries) > 0 {
		room = deliveries[len(deliveries)-1].roomAddress
	}
	completed := make(map[stageRange]bool)
	count := job.Count
	for i := len(deliveries) - 1; i >= 0; i-- {
		d := deliveries[i]
		if d.roomAddress != room {
			continue
		}
		if !d.State.terminal() && d.Size > 0 {
			action := "上传"
			if d.State == retrying {
				action = "补传"
			}
			return fmt.Sprintf("%s %d%%", action, min(99, d.Sent*100/d.Size))
		}
		if d.State == uploadComplete {
			completed[d.RequestedRange] = true
			if d.Automatic && job.RoomCount > 0 {
				count = job.RoomCount
			}
		}
	}
	if done := len(completed); done > 0 {
		if done >= count {
			return fmt.Sprintf("已上传 %d/%d", done, done)
		}
		return fmt.Sprintf("已上传 %d · %d 待选", done, count-done)
	}
	return fmt.Sprintf("%d 段待选", count)
}
