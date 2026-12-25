package helper

// TrayOptions defines callbacks invoked from the native system tray menu.
type TrayOptions struct {
	Tooltip     string
	Token       string
	OnOpenHome  func()
	OnOpenRoom  func()
	OnOpenPanel func()
	OnQuit      func()
}
