package helper

import (
	"fmt"
	"net/http"
	"path/filepath"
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

// Manual cleanup and time-based expiry only touch registered entries in the
// current cache. A reader or writer protects the entire room, including other
// angles that may be needed for the next playback switch.
func (rc *RoomCache) clearIdleLocked(now time.Time, force bool) int {
	if !rc.valid() {
		return 0
	}
	busy := rc.busyRoomsLocked()
	removed := 0
	for key, e := range rc.entries {
		if busy[e.roomID] {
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
		removed++
	}
	return removed
}

func (rc *RoomCache) expire(now time.Time) {
	rc.mu.Lock()
	rc.clearIdleLocked(now, false)
	rc.mu.Unlock()
	rc.FlushPendingDeletes()
}

func (rc *RoomCache) ClearIdle() int {
	rc.mu.Lock()
	removed := rc.clearIdleLocked(time.Now(), true)
	rc.mu.Unlock()
	rc.FlushPendingDeletes()
	return removed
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
	removed := s.ClearIdleCache()
	writeJSON(w, http.StatusOK, struct {
		CacheStats
		Removed int `json:"removed"`
	}{s.cache.Stats(), removed})
}

// The full path is only used by the native tray. Only a local drive letter
// (never a UNC host, username or absolute path) is returned to the web UI.
func cacheDrive(path string) string {
	if v := filepath.VolumeName(path); len(v) == 2 && v[1] == ':' {
		return v
	}
	return ""
}
