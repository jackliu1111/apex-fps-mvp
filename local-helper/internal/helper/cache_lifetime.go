package helper

import (
	"fmt"
	"net/http"
	"path/filepath"
	"strings"
	"time"
)

const (
	roomDisconnectGrace = 10 * time.Minute
	roomCacheMaxIdle    = 24 * time.Hour
)

// The browser keeps one local connection open per viewing tab. A disconnected
// tab can rejoin during the grace period, even after a helper restart. A legacy
// client without presence only gets the longer idle timeout.
func (rc *RoomCache) watchRoom(room, viewer string) (func(), error) {
	if !validateCacheID(room) || !validateCacheID(viewer) {
		return nil, errInvalidCacheID
	}
	rc.mu.Lock()
	defer rc.mu.Unlock()
	if rc.closed {
		return nil, errScopeUnset
	}
	tabs := rc.viewers[room]
	if tabs == nil {
		tabs = make(map[string]int)
		rc.viewers[room] = tabs
		rc.setDisconnectedLocked(room, false)
	}
	tabs[viewer]++
	return func() {
		rc.mu.Lock()
		defer rc.mu.Unlock()
		if tabs[viewer] == 0 {
			return
		}
		tabs[viewer]--
		if tabs[viewer] == 0 {
			delete(tabs, viewer)
		}
		if len(tabs) == 0 {
			delete(rc.viewers, room)
			rc.setDisconnectedLocked(room, true)
		}
	}, nil
}

// Persist transitions, not individual keep-alives or Range requests.
func (rc *RoomCache) setDisconnectedLocked(room string, disconnected bool) {
	now := time.Now()
	for _, e := range rc.entries {
		if e.roomID != room {
			continue
		}
		e.lastAccess = now
		e.disconnected = disconnected
		if e.complete {
			_ = rc.writeMetaFile(e)
		}
	}
}

func (rc *RoomCache) busyRoomsLocked() map[string]bool {
	busy := make(map[string]bool, len(rc.viewers))
	for room := range rc.viewers {
		busy[room] = true
	}
	for _, e := range rc.entries {
		if e.activeWrites != 0 || e.inFlightReads != 0 {
			busy[e.roomID] = true
		}
	}
	return busy
}

// Account for what each sweep actually selected. Concurrent uploads can
// change the total during cleanup, so subtracting two snapshots is unsafe.
type cacheCleanup struct {
	removed   int
	bytes     int64
	protected int64
	pending   int
	failed    bool
}

func cacheBytes(n int64) string {
	switch {
	case n >= 1_000_000_000:
		return fmt.Sprintf("%.2f GB", float64(n)/1e9)
	case n >= 1_000_000:
		return fmt.Sprintf("%.1f MB", float64(n)/1e6)
	case n >= 1_000:
		return fmt.Sprintf("%.1f KB", float64(n)/1e3)
	default:
		return fmt.Sprintf("%d B", n)
	}
}

func (c cacheCleanup) message() string {
	var lines []string
	if c.pending > 0 {
		lines = append(lines, fmt.Sprintf("%d 个缓存文件暂时无法删除，助手将自动重试。", c.pending))
	} else if c.removed > 0 {
		lines = append(lines, "已清理 "+cacheBytes(c.bytes)+" 缓存。")
	}
	if c.protected > 0 {
		lines = append(lines, cacheBytes(c.protected)+" 正在使用。请等上传完成并关闭相关复盘房页面后重试。")
	}
	if c.failed {
		lines = append(lines, "部分文件无法清理，请检查缓存目录、磁盘权限或文件占用。")
	}
	if len(lines) == 0 {
		return "暂无可清理的缓存。"
	}
	return strings.Join(lines, "\n")
}

// Manual cleanup and time-based expiry only touch registered entries in the
// current cache. A reader or writer protects the entire room, including other
// angles that may be needed for the next playback switch.
func (rc *RoomCache) clearIdleLocked(now time.Time, force bool) cacheCleanup {
	if !rc.valid() {
		return cacheCleanup{failed: rc.root != ""}
	}
	busy := rc.busyRoomsLocked()
	var result cacheCleanup
	for key, e := range rc.entries {
		if busy[e.roomID] {
			result.protected += e.size
			continue
		}
		limit := roomCacheMaxIdle
		if e.disconnected {
			limit = roomDisconnectGrace
		}
		if !force && now.Sub(e.lastAccess) < limit {
			continue
		}
		delete(rc.entries, key)
		rc.scheduleEntryFilesDeleteLocked(e)
		result.removed++
		result.bytes += e.size
	}
	return result
}

func (rc *RoomCache) expire(now time.Time) {
	rc.mu.Lock()
	rc.clearIdleLocked(now, false)
	rc.mu.Unlock()
	rc.FlushPendingDeletes()
}

func (rc *RoomCache) ClearIdle() int {
	return rc.clearIdle().removed
}

func (rc *RoomCache) clearIdle() cacheCleanup {
	rc.mu.Lock()
	defer rc.mu.Unlock()
	result := rc.clearIdleLocked(time.Now(), true)
	result.pending = rc.flushPendingDeletesLocked()
	return result
}

func (s *Server) handleCachePresence(w http.ResponseWriter, r *http.Request) {
	// OPFS receivers still need the helper to retain staged clips for restore.
	// Presence grants no write access to the receive cache.
	if s.staging == nil && !s.cache.Stats().Configured {
		writeMappedError(w, errScopeUnset)
		return
	}
	room := r.PathValue("room")
	detach, err := s.cache.watchRoom(room, r.PathValue("viewer"))
	if err != nil {
		writeMappedError(w, err)
		return
	}
	if s.staging != nil {
		defer s.staging.disconnected(room, detach)
	} else {
		defer detach()
	}
	w.Header().Set("Content-Type", "text/event-stream")
	controller := http.NewResponseController(w)
	tick := time.NewTicker(30 * time.Second)
	defer tick.Stop()
	for {
		if _, err := fmt.Fprint(w, ": connected\n\n"); err != nil || controller.Flush() != nil {
			return
		}
		select {
		case <-r.Context().Done():
			return
		case <-s.cache.stopCh:
			return
		case <-tick.C:
		}
	}
}

func (s *Server) handleClearIdleCache(w http.ResponseWriter, r *http.Request) {
	result := s.clearIdleCache()
	writeJSON(w, http.StatusOK, struct {
		CacheStats
		Removed        int    `json:"removed"`
		CleanupMessage string `json:"cleanupMessage,omitempty"`
		CleanupFailed  bool   `json:"cleanupFailed,omitempty"`
	}{s.cache.Stats(), result.removed, result.message(), result.failed || result.pending > 0})
}

// The full path is only used by the native tray. Only a local drive letter
// (never a UNC host, username or absolute path) is returned to the web UI.
func cacheDrive(path string) string {
	if v := filepath.VolumeName(path); len(v) == 2 && v[1] == ':' {
		return v
	}
	return ""
}
