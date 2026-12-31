//go:build !darwin && !linux

package helper

import "os"

func watchChangeTime(info os.FileInfo) int64 {
	return info.ModTime().UnixNano()
}
