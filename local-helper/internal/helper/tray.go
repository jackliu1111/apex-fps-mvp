package helper

// TrayOptions defines callbacks invoked from the native system tray menu.
type TrayOptions struct {
	Tooltip         string
	Cache           *RoomCache
	OnPickCacheDir  func() (string, error)
	OnOpenRoom      func()
	OnOpenWorkspace func()
	OnQuit          func()
}

// RoomCache exposes the managed cache to the native tray only.
func (s *Server) RoomCache() *RoomCache { return s.cache }
