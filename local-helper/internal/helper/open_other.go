//go:build !windows

package helper

import "os"

func openReadShared(path string) (*os.File, error) {
	return os.Open(path)
}
