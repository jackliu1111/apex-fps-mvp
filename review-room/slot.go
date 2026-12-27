package main

import (
	"fmt"
	"net/http"
	"path/filepath"

	"github.com/jackliu1111/apex-fps-mvp/review-room/internal/rollout"
)

func validateSlot(slot, state, addr string) error {
	if slot == "" && state == "" {
		return nil
	}
	if !rollout.ValidSlot(slot) || !filepath.IsAbs(state) || !rollout.Loopback(addr) {
		return fmt.Errorf("expected REVIEW_ROOM_SLOT=a or b, absolute REVIEW_ROOM_STATE and a loopback REVIEW_ROOM_ADDR")
	}
	return nil
}

func (s *server) newRoomID() string {
	id := randomID(12)
	if s.slot != "" {
		return s.slot + id[1:]
	}
	return id
}

func (s *server) onlyActive(next http.HandlerFunc) http.HandlerFunc {
	if s.slot == "" {
		return next
	}
	return func(w http.ResponseWriter, r *http.Request) {
		// Count before reading the selector. A drain check after cutover
		// must see creates already routed here but still reading the body.
		s.mu.Lock()
		s.creating++
		s.mu.Unlock()
		defer func() {
			s.mu.Lock()
			s.creating--
			s.mu.Unlock()
		}()
		if active, err := rollout.Active(s.slotState); err != nil || active != s.slot {
			reject(w, http.StatusServiceUnavailable, "复盘服务正在切换，请稍后重试建房")
			return
		}
		next(w, r)
	}
}
