package helper

import (
	"fmt"
	"os"
	"syscall"
)

func offlineFileID(f *os.File) string {
	var info syscall.ByHandleFileInformation
	if syscall.GetFileInformationByHandle(syscall.Handle(f.Fd()), &info) != nil || info.FileIndexHigh == 0 && info.FileIndexLow == 0 {
		return ""
	}
	return fmt.Sprintf("%x:%x:%x", info.VolumeSerialNumber, info.FileIndexHigh, info.FileIndexLow)
}
