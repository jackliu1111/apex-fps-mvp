package helper

import (
	"fmt"
	"os"
	"runtime"
	"syscall"
	"unsafe"
)

func privateUploadMode(info os.FileInfo) bool { return true }
func syncUploadDir(path string) error         { return nil }

func lockUploadStore(path string) (*os.File, error) {
	p, err := syscall.UTF16PtrFromString(winExtendedPath(path))
	if err != nil {
		return nil, err
	}
	h, err := syscall.CreateFile(p, syscall.GENERIC_READ|syscall.GENERIC_WRITE, 0, nil, syscall.OPEN_ALWAYS, syscall.FILE_ATTRIBUTE_NORMAL, 0)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(h), path), nil
}

var (
	crypt32       = syscall.NewLazyDLL("crypt32.dll")
	protectData   = crypt32.NewProc("CryptProtectData")
	unprotectData = crypt32.NewProc("CryptUnprotectData")
)

func protectUpload(data []byte) ([]byte, error)   { return dpapi(protectData, data) }
func unprotectUpload(data []byte) ([]byte, error) { return dpapi(unprotectData, data) }

func dpapi(proc *syscall.LazyProc, data []byte) ([]byte, error) {
	const cryptProtectUIForbidden = 1
	type dataBlob struct {
		size uint32
		data *byte
	}
	if len(data) == 0 {
		return nil, os.ErrInvalid
	}
	in := dataBlob{uint32(len(data)), &data[0]}
	var out dataBlob
	ok, _, err := proc.Call(uintptr(unsafe.Pointer(&in)), 0, 0, 0, 0, cryptProtectUIForbidden, uintptr(unsafe.Pointer(&out)))
	runtime.KeepAlive(data)
	if ok == 0 {
		return nil, err
	}
	defer syscall.LocalFree(syscall.Handle(uintptr(unsafe.Pointer(out.data))))
	return append([]byte(nil), unsafe.Slice(out.data, out.size)...), nil
}

func uploadFileID(file *os.File, _ os.FileInfo) string {
	var id syscall.ByHandleFileInformation
	if err := syscall.GetFileInformationByHandle(syscall.Handle(file.Fd()), &id); err != nil {
		return ""
	}
	return fmt.Sprintf("%d/%d/%d", id.VolumeSerialNumber, id.FileIndexHigh, id.FileIndexLow)
}
