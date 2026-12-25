//go:build !windows

package helper

import "context"

// TryActivateExistingInstance is a no-op on non-Windows platforms.
func TryActivateExistingInstance() (bool, func()) {
	return false, func() {}
}

// RunTray waits until ctx is cancelled on non-Windows platforms.
func RunTray(ctx context.Context, _ TrayOptions) error {
	<-ctx.Done()
	return nil
}
