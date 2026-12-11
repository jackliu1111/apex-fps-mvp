package main

import (
	"context"
	"net/http"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

// Authenticate in the first frame so the bearer credential stays out of URLs.
func (s *server) socket(w http.ResponseWriter, req *http.Request) {
	conn, err := websocket.Accept(w, req, nil)
	if err != nil {
		return
	}
	defer conn.CloseNow()
	conn.SetReadLimit(2048)
	var auth struct{ Token string }
	ctx, cancel := context.WithTimeout(req.Context(), 5*time.Second)
	err = wsjson.Read(ctx, conn, &auth)
	cancel()
	if err != nil {
		return
	}
	s.mu.Lock()
	r, dead := s.lookupLocked(req.PathValue("id"))
	if r == nil {
		s.mu.Unlock()
		dead.cleanup()
		conn.Close(roomExpired, "room expired")
		return
	}
	m := r.session(auth.Token)
	if m == nil {
		s.mu.Unlock()
		conn.Close(sessionEnded, "session expired")
		return
	}
	if m.peer != nil {
		m.peer.end(socketReplaced)
	}
	p := &peer{updates: make(chan snapshot, 1), ended: make(chan websocket.StatusCode, 1)}
	m.peer = p
	m.connected = true
	r.publish()
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.rooms[r.id] == r && r.session(auth.Token) == m && m.peer == p {
			m.peer = nil
			m.graceUntil = s.now().Add(reconnectGrace)
			r.publish()
		}
	}()
	readCtx := conn.CloseRead(req.Context())
	ticker := time.NewTicker(10 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case code := <-p.ended:
			conn.Close(code, "connection ended")
			return
		case <-readCtx.Done():
			return
		case state := <-p.updates:
			ctx, cancel := context.WithTimeout(readCtx, 5*time.Second)
			err := wsjson.Write(ctx, conn, state)
			cancel()
			if err != nil {
				return
			}
		case <-ticker.C:
			ctx, cancel := context.WithTimeout(readCtx, 5*time.Second)
			err := conn.Ping(ctx)
			cancel()
			if err != nil {
				return
			}
		}
	}
}
