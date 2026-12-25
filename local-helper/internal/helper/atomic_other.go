//go:build !windows

package helper

import "os"

func winExtendedPath(p string) string {
	return p
}

func isLockErrno(err error) bool {
	return false
}

func isAccessDeniedErrno(err error) bool {
	return false
}

func atomicReplace(src, dst string) error {
	return os.Rename(src, dst)
}
