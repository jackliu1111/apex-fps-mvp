package main

import (
	"fmt"
	"log"
	"os"
	"strconv"
)

const defaultStorageLimit = 30_000_000_000

func storageLimitFromEnv() (int64, error) {
	value := os.Getenv("REVIEW_ROOM_STORAGE_LIMIT_BYTES")
	if value == "" {
		return defaultStorageLimit, nil
	}
	limit, err := strconv.ParseInt(value, 10, 64)
	if err != nil || limit <= 0 {
		return 0, fmt.Errorf("REVIEW_ROOM_STORAGE_LIMIT_BYTES must be a positive integer")
	}
	return limit, nil
}

// A clip reserves its full logical size. An unlinked file can still use that
// space until the last in-flight chunk request closes its file descriptor.
func (s *server) releaseClipStorageLocked(c *clip) {
	if c.unlinked && c.openFiles == 0 {
		s.storageBytes -= c.Size
	}
}

func (s *server) closeClipFileLocked(c *clip) {
	c.openFiles--
	s.releaseClipStorageLocked(c)
}

type retiredStorage struct {
	dir   string
	clips []*clip
}

func (s *server) clearRoomStorageLocked(retired retiredStorage) bool {
	if err := os.RemoveAll(retired.dir); err != nil {
		log.Printf("remove room dir %s: %v", retired.dir, err)
		return false
	}
	for _, c := range retired.clips {
		c.unlinked = true
		s.releaseClipStorageLocked(c)
	}
	return true
}

func (s *server) retryRoomCleanupLocked() {
	pending := s.retiredStorage[:0]
	for _, retired := range s.retiredStorage {
		if !s.clearRoomStorageLocked(retired) {
			pending = append(pending, retired)
		}
	}
	clear(s.retiredStorage[len(pending):])
	s.retiredStorage = pending
}

func (s *server) hasClipStorageLocked(size int64) bool {
	limit := s.storageLimit
	if limit == 0 {
		limit = defaultStorageLimit
	}
	if size <= limit-s.storageBytes {
		return true
	}
	s.sweepLocked()
	return size <= limit-s.storageBytes
}
