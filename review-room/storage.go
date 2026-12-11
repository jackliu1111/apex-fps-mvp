package main

import (
	"errors"
	"fmt"
	"log"
	"os"
	"slices"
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

func (s *server) markUnlinkedLocked(c *clip) {
	if !c.unlinked {
		c.unlinked = true
		s.releaseClipStorageLocked(c)
	}
}

type retiredStorage struct {
	dir   string
	clips []*clip
	peers []*peer
}

// Filesystem work runs without the room mutex. Reservations remain live until
// unlink succeeds, and while any already-open chunk descriptor is held.
func (s *server) cleanupStorage() {
	s.cleanupMu.Lock()
	defer s.cleanupMu.Unlock()
	s.mu.Lock()
	pending := s.retiredStorage
	s.retiredStorage = nil
	s.mu.Unlock()

	for _, retired := range pending {
		err := os.RemoveAll(retired.dir)
		for _, p := range retired.peers {
			p.end(roomExpired)
		}
		s.mu.Lock()
		if err != nil {
			log.Printf("remove room dir %s: %v", retired.dir, err)
			retired.peers = nil
			s.retiredStorage = append(s.retiredStorage, retired)
		} else {
			for _, c := range retired.clips {
				s.markUnlinkedLocked(c)
			}
		}
		s.mu.Unlock()
	}
}

func (s *server) hasClipStorageLocked(size int64) bool {
	limit := s.storageLimit
	if limit == 0 {
		limit = defaultStorageLimit
	}
	return size <= limit-s.storageBytes
}

// Prevent further opens while unlink runs. Existing chunk requests retain
// their file references, and a successful playlist update follows unlink.
func (s *server) deleteClipLocked(r *room, m *member, id string) string {
	c := r.clip(id)
	if c == nil || c.removing {
		return "复盘片段已删除"
	}
	if c.Uploader != m.ID && r.host != m.ID {
		return "仅上传者或房主可以删除该片段"
	}
	c.removing = true
	s.publishLocked(nil, false)
	s.mu.Unlock()
	err := os.Remove(c.path)
	s.mu.Lock()
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		c.removing = false
		s.publishLocked(nil, false)
		return "无法删除临时片段文件"
	}
	s.markUnlinkedLocked(c)
	if s.rooms[r.id] != r {
		return ""
	}
	index := slices.Index(r.clips, c)
	r.clips = slices.Delete(r.clips, index, index+1)
	if r.activeClip == c.ID {
		r.activeClip = ""
		if len(r.clips) > 0 {
			r.activeClip = r.clips[min(index, len(r.clips)-1)].ID
		}
	}
	return ""
}
