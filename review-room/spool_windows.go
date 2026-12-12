package main

import (
	"os"
	"syscall"
	"unsafe"
)

func privateSpool(os.FileInfo) bool {
	// os.TempDir defaults to the current user's private temp directory.
	// The locked marker also guards explicitly configured temp directories.
	return true
}

func lockSpool(file *os.File) error {
	const exclusive, noWait = 2, 1
	var offset syscall.Overlapped
	lock := syscall.NewLazyDLL("kernel32.dll").NewProc("LockFileEx")
	result, _, err := lock.Call(file.Fd(), exclusive|noWait, 0, 1, 0, uintptr(unsafe.Pointer(&offset)))
	if result == 0 {
		return err
	}
	return nil
}
