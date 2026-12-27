//go:build !windows

package helper

import (
	"fmt"
	"os"
	"syscall"
)

func offlineRootID(path string) string {
	dir, err := os.Stat(path)
	if err != nil {
		return ""
	}
	info, ok := dir.Sys().(*syscall.Stat_t)
	if !ok {
		return ""
	}
	return fmt.Sprintf("%x:%x", info.Dev, info.Ino)
}
