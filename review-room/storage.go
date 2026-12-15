package main

import (
	"errors"
	"fmt"
	"log"
	"net/netip"
	"os"
	"slices"
	"strconv"
)

const defaultStorageLimit = 30_000_000_000

func storageLimitFromEnv(key string, fallback int64) (int64, error) {
	value := os.Getenv(key)
	if value == "" {
		return fallback, nil
	}
	limit, err := strconv.ParseInt(value, 10, 64)
	if err != nil || limit <= 0 {
		return 0, fmt.Errorf("%s must be a positive integer", key)
	}
	return limit, nil
}

type storageLimits struct {
	global, room, source int64
}

// Leave space for three rooms and at least two upload sources by default.
// A reduced global budget should still accept one maximum-size clip if it fits.
func newStorageLimits(global int64) (storageLimits, error) {
	if global == 0 {
		global = defaultStorageLimit
	}
	room, err := storageLimitFromEnv("REVIEW_ROOM_PER_ROOM_LIMIT_BYTES", min(global, max(maxClipBytes, global/3)))
	if err != nil {
		return storageLimits{}, err
	}
	source, err := storageLimitFromEnv("REVIEW_ROOM_PER_SOURCE_LIMIT_BYTES", max(room, global-global/3))
	return storageLimits{global: global, room: room, source: source}, err
}

func (s *server) storageRefusalLocked(r *room, source netip.Addr, size int64) string {
	switch {
	case size > s.limits.global-s.storageBytes:
		return "服务器临时存储已满，请删除已看完的片段再上传"
	case size > s.limits.room-r.storageBytes || len(r.clips) >= maxRoomClips:
		return "本房间存储或片段数量已达上限，请删除已看完的片段再上传"
	case size > s.limits.source-s.sourceBytes[source]:
		return "当前网络地址的跨房间存储已达上限，请删除已看完的片段再上传"
	}
	return ""
}

func (s *server) reserveClipStorageLocked(c *clip) {
	if s.sourceBytes == nil {
		s.sourceBytes = make(map[netip.Addr]int64)
	}
	s.storageBytes += c.Size
	c.room.storageBytes += c.Size
	s.sourceBytes[c.source] += c.Size
}

// A clip reserves its full logical size. An unlinked file can still use that
// space until the last in-flight chunk request closes its file descriptor.
func (s *server) releaseClipStorageLocked(c *clip) {
	if c.unlinked && c.openFiles == 0 {
		s.storageBytes -= c.Size
		c.room.storageBytes -= c.Size
		s.sourceBytes[c.source] -= c.Size
		if s.sourceBytes[c.source] == 0 {
			delete(s.sourceBytes, c.source)
		}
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

// The reservation and commit are separate critical sections. No caller
// holds the room lock across filesystem I/O or assumes the room survives it.
func (s *server) deleteClip(r *room, m *member, p *peer, id string) {
	s.mu.Lock()
	if s.rooms[r.id] != r || m.peer != p || r.session(m.token) != m {
		s.mu.Unlock()
		return
	}
	c := r.clip(id)
	if c == nil || c.removing {
		p.send(commandError{Type: "error", Error: "复盘片段已删除"})
		s.mu.Unlock()
		return
	}
	if c.Uploader != m.ID && r.host != m.ID {
		p.send(commandError{Type: "error", Error: "仅上传者或房主可以删除该片段"})
		s.mu.Unlock()
		return
	}
	c.removing = true
	s.publishLocked(nil, false)
	s.mu.Unlock()

	err := os.Remove(c.path)

	s.mu.Lock()
	defer s.mu.Unlock()
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		c.removing = false
		if s.rooms[r.id] == r {
			s.publishLocked(r, false)
			p.send(commandError{Type: "error", Error: "无法删除临时片段文件"})
		}
		return
	}
	s.markUnlinkedLocked(c)
	if s.rooms[r.id] != r || r.clip(id) != c {
		return
	}
	index := slices.Index(r.clips, c)
	r.clips = slices.Delete(r.clips, index, index+1)
	r.arrangementVersion++
	r.active = s.now()
	r.rejectedPairs = slices.DeleteFunc(r.rejectedPairs, func(pair [2]string) bool {
		return pair[0] == id || pair[1] == id
	})
	if r.nextClip == id {
		r.nextClip = ""
	}
	if r.activeClip == c.ID {
		r.clearAllLasers()
		r.activeClip, r.nextClip = r.nextClip, ""
		if r.activeClip == "" && len(r.clips) > 0 {
			r.activeClip = r.clips[min(index, len(r.clips)-1)].ID
		}
		r.resetPlaybackForSelection(r.active)
		r.noteAction(m, "delete_clip")
	}
	s.publishLocked(r, false)
}
