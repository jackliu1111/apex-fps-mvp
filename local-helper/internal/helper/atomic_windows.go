//go:build windows

package helper

import (
	"errors"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

const (
	movefileReplaceExisting = 0x1
	movefileWriteThrough    = 0x8

	errAccessDenied     syscall.Errno = 5
	errSharingViolation syscall.Errno = 32
	errLockViolation    syscall.Errno = 33
)

var (
	kernel32Atomic = syscall.NewLazyDLL("kernel32.dll")
	procMoveFileEx = kernel32Atomic.NewProc("MoveFileExW")
)

// winExtendedPath prepends the \\?\ extended-length prefix for long Windows paths
// so raw Win32 calls succeed even when LongPathsEnabled is 0.
func winExtendedPath(p string) string {
	if p == "" || strings.HasPrefix(p, `\\?\`) {
		return p
	}
	abs, err := filepath.Abs(p)
	if err != nil {
		abs = p
	}
	if len(abs) < 240 {
		return abs
	}
	if strings.HasPrefix(abs, `\\`) {
		return `\\?\UNC\` + strings.TrimPrefix(abs, `\\`)
	}
	return `\\?\` + abs
}

func isLockErrno(err error) bool {
	var errno syscall.Errno
	if errors.As(err, &errno) {
		return errno == errSharingViolation || errno == errLockViolation
	}
	return false
}

func isAccessDeniedErrno(err error) bool {
	var errno syscall.Errno
	if errors.As(err, &errno) {
		return errno == errAccessDenied
	}
	return false
}

// atomicReplace replaces dst with src using MoveFileExW with retry backoff to handle
// transient Windows Defender, Explorer, or cloud-sync scanner locks.
func atomicReplace(src, dst string) error {
	srcPtr, err := syscall.UTF16PtrFromString(winExtendedPath(src))
	if err != nil {
		return err
	}
	dstPtr, err := syscall.UTF16PtrFromString(winExtendedPath(dst))
	if err != nil {
		return err
	}

	flags := uintptr(movefileReplaceExisting | movefileWriteThrough)
	backoffs := []time.Duration{
		0,
		20 * time.Millisecond,
		40 * time.Millisecond,
		80 * time.Millisecond,
		120 * time.Millisecond,
		180 * time.Millisecond,
		250 * time.Millisecond,
		350 * time.Millisecond,
		500 * time.Millisecond,
		750 * time.Millisecond,
	}

	var lastErr error
	for _, wait := range backoffs {
		if wait > 0 {
			time.Sleep(wait)
		}
		r1, _, callErr := procMoveFileEx.Call(
			uintptr(unsafe.Pointer(srcPtr)),
			uintptr(unsafe.Pointer(dstPtr)),
			flags,
		)
		if r1 != 0 {
			return nil
		}
		lastErr = callErr
		if errno, ok := callErr.(syscall.Errno); ok {
			if errno == errAccessDenied || errno == errSharingViolation || errno == errLockViolation {
				continue
			}
		}
		break
	}
	if isLockErrno(lastErr) || isAccessDeniedErrno(lastErr) {
		return errLocked
	}
	return lastErr
}
