//go:build windows

package helper

import (
	"path/filepath"
	"runtime"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

const (
	winFileListDirectory       = 0x0001
	winFileShareRead           = 0x00000001
	winFileShareWrite          = 0x00000002
	winFileShareDelete         = 0x00000004
	winOpenExisting            = 3
	winFileFlagBackupSemantics = 0x02000000
	winFileFlagOverlapped      = 0x40000000
	winFileAttributeNormal     = 0x00000080
	winGenericRead             = 0x80000000

	winFileNotifyChangeFileName  = 0x00000001
	winFileNotifyChangeDirName   = 0x00000002
	winFileNotifyChangeSize      = 0x00000008
	winFileNotifyChangeLastWrite = 0x00000010

	winWaitObject0      = 0x00000000
	winWaitTimeout      = 0x00000102
	winWaitFailed       = 0xFFFFFFFF
	winErrorIOPending   = syscall.Errno(997)
	winReadyPollMs      = 120
	winReadBufSizeBytes = 64 * 1024
)

var (
	kernel32Watch             = syscall.NewLazyDLL("kernel32.dll")
	procWatchFileInfo         = kernel32Watch.NewProc("GetFileInformationByHandleEx")
	procCreateFileW           = kernel32Watch.NewProc("CreateFileW")
	procReadDirectoryChangesW = kernel32Watch.NewProc("ReadDirectoryChangesW")
	procCreateEventW          = kernel32Watch.NewProc("CreateEventW")
	procSetEvent              = kernel32Watch.NewProc("SetEvent")
	procResetEvent            = kernel32Watch.NewProc("ResetEvent")
	procWaitForMultipleObjs   = kernel32Watch.NewProc("WaitForMultipleObjects")
	procGetOverlappedResult   = kernel32Watch.NewProc("GetOverlappedResult")
	procCancelIoEx            = kernel32Watch.NewProc("CancelIoEx")
)

type windowsWatcher struct {
	watchDir string
	emit     func(FileEvent)

	mu        sync.Mutex
	files     map[string]FileEntry
	closed    bool
	stopEvent syscall.Handle
	done      chan struct{}
}

func newDirWatcher(watchDir string, emit func(FileEvent)) dirWatcher {
	w := &windowsWatcher{
		watchDir: watchDir,
		emit:     emit,
		files:    make(map[string]FileEntry),
		done:     make(chan struct{}),
	}

	initial := scanWatchDirEntries(watchDir)
	for rel, entry := range initial {
		full := filepath.Join(watchDir, filepath.FromSlash(rel))
		entry.Ready, entry.changedAt = windowsRecordingProbe(full, entry.Size)
		w.files[rel] = entry
	}

	ev, _, _ := procCreateEventW.Call(0, 1, 0, 0)
	w.stopEvent = syscall.Handle(ev)

	go w.run()
	return w
}

// windowsRecordingProbe probes whether no process currently holds write access to fullPath.
// It intentionally omits FILE_SHARE_WRITE so active writers trigger ERROR_SHARING_VIOLATION,
// while including FILE_SHARE_READ | FILE_SHARE_DELETE so external readers or deletion never block.
func windowsRecordingProbe(fullPath string, size int64) (bool, int64) {
	if size <= 0 {
		return false, 0
	}
	p, err := syscall.UTF16PtrFromString(winExtendedPath(fullPath))
	if err != nil {
		return false, 0
	}
	h, _, _ := procCreateFileW.Call(
		uintptr(unsafe.Pointer(p)),
		winGenericRead,
		winFileShareRead|winFileShareDelete,
		0,
		winOpenExisting,
		winFileAttributeNormal,
		0,
	)
	handle := syscall.Handle(h)
	if handle == syscall.InvalidHandle || handle == 0 {
		return false, 0
	}
	defer syscall.CloseHandle(handle)
	// FILE_BASIC_INFO also detects an in-place edit followed by restoring mtime.
	var info struct {
		CreationTime, LastAccessTime, LastWriteTime, ChangeTime int64
		Attributes, Padding                                     uint32
	}
	procWatchFileInfo.Call(uintptr(handle), 0, uintptr(unsafe.Pointer(&info)), unsafe.Sizeof(info))
	return true, info.ChangeTime
}

func (w *windowsWatcher) run() {
	defer close(w.done)
	defer func() {
		if w.stopEvent != 0 && w.stopEvent != syscall.InvalidHandle {
			_ = syscall.CloseHandle(w.stopEvent)
		}
	}()

	if w.stopEvent == 0 || w.stopEvent == syscall.InvalidHandle {
		w.runFallbackPoll()
		return
	}

	dirPtr, err := syscall.UTF16PtrFromString(winExtendedPath(w.watchDir))
	if err != nil {
		w.runFallbackPoll()
		return
	}
	h, _, _ := procCreateFileW.Call(
		uintptr(unsafe.Pointer(dirPtr)),
		winFileListDirectory,
		winFileShareRead|winFileShareWrite|winFileShareDelete,
		0,
		winOpenExisting,
		winFileFlagBackupSemantics|winFileFlagOverlapped,
		0,
	)
	dirHandle := syscall.Handle(h)
	if dirHandle == syscall.InvalidHandle || dirHandle == 0 {
		w.runFallbackPoll()
		return
	}
	closeDir := func() {
		if dirHandle != 0 && dirHandle != syscall.InvalidHandle {
			_ = syscall.CloseHandle(dirHandle)
			dirHandle = syscall.InvalidHandle
		}
	}
	defer closeDir()

	ioEv, _, _ := procCreateEventW.Call(0, 1, 0, 0)
	ioEvent := syscall.Handle(ioEv)
	if ioEvent == 0 || ioEvent == syscall.InvalidHandle {
		closeDir()
		w.runFallbackPoll()
		return
	}
	defer syscall.CloseHandle(ioEvent)

	buf := make([]byte, winReadBufSizeBytes)
	filter := uintptr(winFileNotifyChangeFileName | winFileNotifyChangeDirName | winFileNotifyChangeSize | winFileNotifyChangeLastWrite)
	handles := [2]syscall.Handle{w.stopEvent, ioEvent}

	cancelPendingIO := func(ov *syscall.Overlapped) {
		_, _, _ = procCancelIoEx.Call(uintptr(dirHandle), uintptr(unsafe.Pointer(ov)))
		var transferred uint32
		_, _, _ = procGetOverlappedResult.Call(
			uintptr(dirHandle),
			uintptr(unsafe.Pointer(ov)),
			uintptr(unsafe.Pointer(&transferred)),
			1, // bWait = TRUE: block until kernel finishes touching buf and ov
		)
		runtime.KeepAlive(buf)
		runtime.KeepAlive(ov)
	}

	for {
		ov := new(syscall.Overlapped)
		ov.HEvent = ioEvent
		_, _, _ = procResetEvent.Call(uintptr(ioEvent))

		r1, _, callErr := procReadDirectoryChangesW.Call(
			uintptr(dirHandle),
			uintptr(unsafe.Pointer(&buf[0])),
			uintptr(len(buf)),
			1, // bWatchSubtree = TRUE (recursively watch nested folders such as YYYY-MM)
			filter,
			0, // lpBytesReturned must be 0 for asynchronous overlapped calls
			uintptr(unsafe.Pointer(ov)),
			0,
		)
		if r1 == 0 && callErr != winErrorIOPending {
			runtime.KeepAlive(buf)
			runtime.KeepAlive(ov)
			if w.isClosed() {
				return
			}
			closeDir()
			w.runFallbackPoll()
			return
		}

	waitLoop:
		for {
			waitMs := uintptr(500)
			if w.hasPending() {
				waitMs = winReadyPollMs
			}
			waitRes, _, _ := procWaitForMultipleObjs.Call(
				2,
				uintptr(unsafe.Pointer(&handles[0])),
				0,
				waitMs,
			)
			switch waitRes {
			case winWaitObject0:
				cancelPendingIO(ov)
				return
			case winWaitObject0 + 1:
				var transferred uint32
				ok, _, _ := procGetOverlappedResult.Call(
					uintptr(dirHandle),
					uintptr(unsafe.Pointer(ov)),
					uintptr(unsafe.Pointer(&transferred)),
					0,
				)
				runtime.KeepAlive(buf)
				runtime.KeepAlive(ov)
				if ok == 0 {
					if w.isClosed() {
						return
					}
					closeDir()
					w.runFallbackPoll()
					return
				}
				w.reconcile()
				break waitLoop
			case winWaitTimeout:
				w.reconcile()
			default:
				// Handle WAIT_FAILED (0xFFFFFFFF) or any unexpected wait result without
				// spinning 100% CPU or pinning a deleted directory handle.
				cancelPendingIO(ov)
				if w.isClosed() {
					return
				}
				closeDir()
				w.runFallbackPoll()
				return
			}
		}
	}
}

func (w *windowsWatcher) runFallbackPoll() {
	ticker := time.NewTicker(200 * time.Millisecond)
	defer ticker.Stop()
	for range ticker.C {
		if w.isClosed() {
			return
		}
		w.reconcile()
	}
}

func (w *windowsWatcher) isClosed() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.closed
}

func (w *windowsWatcher) hasPending() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	for _, entry := range w.files {
		if !entry.Ready {
			return true
		}
	}
	return false
}

func (w *windowsWatcher) reconcile() {
	scanned := scanWatchDirEntries(w.watchDir)
	var events []FileEvent

	w.mu.Lock()
	if w.closed {
		w.mu.Unlock()
		return
	}

	for rel, old := range w.files {
		if _, exists := scanned[rel]; !exists {
			delete(w.files, rel)
			events = append(events, FileEvent{
				Type:      "removed",
				Token:     old.Token,
				RelPath:   old.RelPath,
				Name:      old.Name,
				Size:      old.Size,
				ModTimeMs: old.ModTimeMs,
				Ready:     false,
			})
		}
	}

	for rel, cur := range scanned {
		full := filepath.Join(w.watchDir, filepath.FromSlash(rel))
		cur.Ready, cur.changedAt = windowsRecordingProbe(full, cur.Size)

		prev, existed := w.files[rel]
		if !existed {
			w.files[rel] = cur
			events = append(events, FileEvent{
				Type:      "created",
				Token:     cur.Token,
				RelPath:   cur.RelPath,
				Name:      cur.Name,
				Size:      cur.Size,
				ModTimeMs: cur.ModTimeMs,
				Ready:     cur.Ready,
			})
			if cur.Ready {
				events = append(events, FileEvent{
					Type:      "ready",
					Token:     cur.Token,
					RelPath:   cur.RelPath,
					Name:      cur.Name,
					Size:      cur.Size,
					ModTimeMs: cur.ModTimeMs,
					Ready:     true,
				})
			}
			continue
		}

		changed := prev.Size != cur.Size || prev.ModTimeMs != cur.ModTimeMs || prev.changedAt != cur.changedAt
		becameReady := !prev.Ready && cur.Ready
		w.files[rel] = cur

		if changed {
			events = append(events, FileEvent{
				Type:      "modified",
				Token:     cur.Token,
				RelPath:   cur.RelPath,
				Name:      cur.Name,
				Size:      cur.Size,
				ModTimeMs: cur.ModTimeMs,
				Ready:     cur.Ready,
			})
			if cur.Ready {
				events = append(events, FileEvent{
					Type:      "ready",
					Token:     cur.Token,
					RelPath:   cur.RelPath,
					Name:      cur.Name,
					Size:      cur.Size,
					ModTimeMs: cur.ModTimeMs,
					Ready:     true,
				})
			}
		} else if becameReady {
			events = append(events, FileEvent{
				Type:      "ready",
				Token:     cur.Token,
				RelPath:   cur.RelPath,
				Name:      cur.Name,
				Size:      cur.Size,
				ModTimeMs: cur.ModTimeMs,
				Ready:     true,
			})
		}
	}
	w.mu.Unlock()

	for _, ev := range events {
		w.emit(ev)
	}
}

func (w *windowsWatcher) Snapshot() []FileEntry {
	w.mu.Lock()
	defer w.mu.Unlock()
	return sortFileEntries(w.files)
}

func (w *windowsWatcher) Close() {
	w.mu.Lock()
	if w.closed {
		w.mu.Unlock()
		return
	}
	w.closed = true
	ev := w.stopEvent
	w.mu.Unlock()

	if ev != 0 && ev != syscall.InvalidHandle {
		_, _, _ = procSetEvent.Call(uintptr(ev))
	}
	<-w.done
}
