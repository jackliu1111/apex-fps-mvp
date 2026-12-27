//go:build !windows

package helper

import (
	"fmt"
	"os"
	"syscall"
)

func privateUploadMode(info os.FileInfo) bool { return info.Mode().Perm()&0077 == 0 }

func lockUploadStore(path string) (*os.File, error) {
	file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW, 0600)
	if err != nil {
		return nil, err
	}
	if err = syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		file.Close()
		return nil, err
	}
	return file, nil
}

func syncUploadDir(path string) error {
	d, err := os.Open(path)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}

func protectUpload(data []byte) ([]byte, error)   { return data, nil }
func unprotectUpload(data []byte) ([]byte, error) { return data, nil }

func uploadFileID(_ *os.File, info os.FileInfo) string {
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return ""
	}
	return fmt.Sprintf("%d/%d", st.Dev, st.Ino)
}
