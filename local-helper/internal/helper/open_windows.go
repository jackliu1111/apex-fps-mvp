//go:build windows

package helper

import (
	"os"
	"syscall"
)

// openReadShared opens a file for reading with FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE
// so concurrent range readers and deferred deletion/eviction cooperate cleanly on Windows.
func openReadShared(path string) (*os.File, error) {
	p, err := syscall.UTF16PtrFromString(winExtendedPath(path))
	if err != nil {
		return nil, err
	}
	h, err := syscall.CreateFile(
		p,
		syscall.GENERIC_READ,
		syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE|syscall.FILE_SHARE_DELETE,
		nil,
		syscall.OPEN_EXISTING,
		syscall.FILE_ATTRIBUTE_NORMAL,
		0,
	)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: path, Err: err}
	}
	return os.NewFile(uintptr(h), path), nil
}
