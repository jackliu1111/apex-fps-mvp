//go:build !windows

package helper

import (
	"fmt"
	"os"
	"syscall"
)

func offlineFileID(f *os.File) string {
	stat, err := f.Stat()
	if err != nil {
		return ""
	}
	info, ok := stat.Sys().(*syscall.Stat_t)
	if !ok || info.Ino == 0 {
		return ""
	}
	return fmt.Sprintf("%x:%x", info.Dev, info.Ino)
}
