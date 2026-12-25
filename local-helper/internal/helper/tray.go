package helper

// TrayOptions defines callbacks invoked from the native system tray menu.
type TrayOptions struct {
	Tooltip         string
	Token           string
	OnOpenPanel     func()
	OnOpenRoom      func()
	OnOpenWorkspace func()
	OnQuit          func()
}
