package helper

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"os"
	"slices"
	"time"
)

type recentRoom struct {
	roomAddress
	Member   string `json:"member"`
	Name     string `json:"name"`
	LastSeen int64  `json:"lastSeen"`
}

func (s *Server) loadRecentRooms(config string) {
	if config == "" {
		return
	}
	v := &s.viewers
	v.historyPath = config + ".rooms"
	info, err := os.Lstat(v.historyPath)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 256<<10 {
		return
	}
	b, err := os.ReadFile(v.historyPath)
	var rooms []recentRoom
	if err != nil || json.Unmarshal(b, &rooms) != nil || len(rooms) > 128 {
		return
	}
	for _, r := range rooms {
		if r.valid(s.cfg.ExtraOrigins) && s.cfg.Pages.viewerWorkspace(r.roomAddress) != "" && uploadIDPattern.MatchString(r.Member) && r.Name != "" {
			v.history = append(v.history, r)
		}
	}
}

func (v *viewerRegistry) saveRecentLocked() {
	if v.historyPath == "" {
		return
	}
	data, err := json.Marshal(v.history)
	if err != nil {
		return
	}
	tmp := v.historyPath + ".tmp"
	if err = os.WriteFile(tmp, data, 0600); err != nil {
		return
	}
	if err = atomicReplace(tmp, v.historyPath); err != nil {
		_ = os.Remove(tmp)
	}
}

func (v *viewerRegistry) removeRecentLocked(room roomAddress, member string) {
	n := len(v.history)
	v.history = slices.DeleteFunc(v.history, func(r recentRoom) bool { return r.roomAddress == room && (member == "" || member == r.Member) })
	if n != len(v.history) {
		v.saveRecentLocked()
	}
}

func (v *viewerRegistry) rememberLocked(view roomViewer) {
	v.history = slices.DeleteFunc(v.history, func(r recentRoom) bool { return r.roomAddress == view.roomAddress && r.Member == view.Member })
	v.history = append(v.history, recentRoom{view.roomAddress, view.Member, view.Name, time.Now().UnixMilli()})
	if len(v.history) > 128 {
		v.history = slices.Delete(v.history, 0, len(v.history)-128)
	}
	v.saveRecentLocked()
}

func (s *Server) recentRooms(origin string) []recentRoom {
	v := &s.viewers
	v.mu.Lock()
	defer v.mu.Unlock()
	v.prune(time.Now())
	result := []recentRoom{}
	for _, room := range slices.Backward(v.history) {
		if origin != "" && s.cfg.Pages.viewerWorkspace(room.roomAddress) != origin+"/" {
			continue
		}
		if !slices.ContainsFunc(v.seats, func(seat viewerLease) bool { return room.roomAddress == seat.roomAddress && room.Member == seat.Member }) {
			result = append(result, room)
		}
	}
	return result
}

func (v *viewerRegistry) roomClosed(room roomAddress) {
	v.mu.Lock()
	defer v.mu.Unlock()
	v.seats = slices.DeleteFunc(v.seats, func(seat viewerLease) bool { return room == seat.roomAddress })
	v.removeRecentLocked(room, "")
	v.scheduleExpiryLocked()
	v.notifyLocked()
}

func (v *viewerRegistry) trayControl(room roomViewer) string {
	v.mu.Lock()
	defer v.mu.Unlock()
	for _, seat := range v.seats {
		if seat.roomViewer == room {
			return seat.control
		}
	}
	return ""
}

// Probe recent, disconnected identities only. A busy history rotates through
// small batches, with at most one request in flight. Reads of the menu or
// /auto-upload never initiate network traffic.
const historyBatch = 8

func (s *Server) startHistoryChecks() {
	ctx, cancel := context.WithCancel(s.staging.ctx)
	s.viewers.stopHistory = cancel
	restored := len(s.viewers.history) != 0
	s.staging.wg.Add(1)
	go func() {
		defer s.staging.wg.Done()
		tick := time.NewTicker(2 * time.Minute)
		defer tick.Stop()
		cursor := 0
		if restored {
			cursor = s.checkRecent(ctx, cursor)
		}
		for {
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
				cursor = s.checkRecent(ctx, cursor)
			}
		}
	}()
}

func (v *viewerRegistry) stillOfflineLocked(r recentRoom) bool {
	return !v.closed && slices.Contains(v.history, r) && !slices.ContainsFunc(v.seats, func(seat viewerLease) bool {
		return seat.roomAddress == r.roomAddress && seat.Member == r.Member
	})
}

func (s *Server) checkRecent(ctx context.Context, cursor int) int {
	rooms := s.recentRooms("")
	v := &s.viewers
	for i := 0; i < min(len(rooms), historyBatch) && ctx.Err() == nil; i++ {
		r := rooms[cursor%len(rooms)]
		cursor = (cursor + 1) % len(rooms)
		v.mu.Lock()
		offline := v.stillOfflineLocked(r)
		v.mu.Unlock()
		if !offline || !s.historyRevoked(ctx, r) {
			continue
		}

		// A delayed result cannot drop a reconnected seat, another member's
		// entry, or a binding. History checks never close a room locally.
		v.mu.Lock()
		if ctx.Err() == nil && v.stillOfflineLocked(r) {
			v.removeRecentLocked(r.roomAddress, r.Member)
			v.notifyLocked()
		}
		v.mu.Unlock()
	}
	return cursor
}

func (s *Server) historyRevoked(ctx context.Context, r recentRoom) bool {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	body, _ := json.Marshal(map[string]string{"member": r.Member})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, r.Origin+r.BasePath+"/api/rooms/"+r.RoomID+"/viewer-status", bytes.NewReader(body))
	if err != nil {
		return false
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := s.uploads.client.Do(req)
	if err != nil {
		return false
	}
	defer res.Body.Close()
	return res.Header.Get("X-Room-Status") == "1" && (res.StatusCode == http.StatusNotFound || res.StatusCode == http.StatusGone)
}
