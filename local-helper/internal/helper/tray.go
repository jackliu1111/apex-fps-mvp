package helper

import "fmt"

// TrayOptions defines callbacks invoked from the native system tray menu.
type TrayOptions struct {
	Tooltip         string
	Cache           *RoomCache
	Uploads         *uploadQueue
	Offline         *offlineQueue
	OnPickCacheDir  func() (string, error)
	OnOpenRoom      func()
	OnOpenWorkspace func()
	OnQuit          func()
}

// RoomCache exposes the managed cache to the native tray only.
func (s *Server) RoomCache() *RoomCache { return s.cache }

func (s *Server) RoomUploads() *uploadQueue { return s.uploads }

func (s *Server) OfflineCuts() *offlineQueue { return s.offline }

type trayUploadAction struct {
	id, action, label string
}

func (v uploadView) trayLabel() string {
	state := map[uploadState]string{
		preparing: "交接中", uploading: "上传中", uploadPaused: "已暂停", retrying: "正在重试",
		uploadComplete: "已完成", uploadFailed: "失败", uploadCancelled: "已取消",
	}[v.State]
	name := []rune(v.Name)
	if len(name) > 48 {
		name = append(append(name[:16], '…'), name[len(name)-30:]...)
	}
	return fmt.Sprintf("房间 %s · %s · %s %d%%", v.Room, string(name), state, v.Sent*100/v.Size)
}

func (v uploadView) trayActions() []trayUploadAction {
	var actions []trayUploadAction
	switch v.State {
	case uploading, retrying:
		actions = append(actions, trayUploadAction{v.ID, "pause", "暂停上传"})
	case uploadPaused:
		actions = append(actions, trayUploadAction{v.ID, "resume", "继续上传"})
	case preparing:
	default:
		return nil
	}
	return append(actions, trayUploadAction{v.ID, "cancel", "取消后台上传，保留已保存成片"})
}
