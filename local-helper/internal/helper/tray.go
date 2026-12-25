package helper

// TrayOptions defines callbacks invoked from the native system tray menu.
type TrayOptions struct {
	Tooltip         string
	OnPickCacheDir  func() (string, error)
	OnOpenRoom      func()
	OnOpenWorkspace func()
	OnQuit          func()
}
