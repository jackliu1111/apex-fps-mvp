//go:build !windows && (!darwin || !cgo || !desktop_menu)

package helper

import "context"

// TryActivateExistingInstance is a no-op on non-Windows platforms.
func TryActivateExistingInstance(string) (bool, func()) {
	return false, func() {}
}

// RunTray waits until ctx is cancelled in builds without a native menu.
func RunTray(ctx context.Context, _ TrayOptions) error {
	<-ctx.Done()
	return nil
}
