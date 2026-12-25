package helper

import _ "embed"

//go:embed icon.png
var trayIconPNG []byte

// TrayIconPNG returns the embedded 32x32 PNG icon used by the system tray.
func TrayIconPNG() []byte {
	return trayIconPNG
}
