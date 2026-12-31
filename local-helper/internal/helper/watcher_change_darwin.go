package helper

import (
	"os"
	"syscall"
)

func watchChangeTime(info os.FileInfo) int64 {
	return info.Sys().(*syscall.Stat_t).Ctimespec.Nano()
}
