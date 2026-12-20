package main

import (
	"context"
	"net/http"
	"slices"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

// Authenticate in the first frame so the bearer credential stays out of URLs.
func (s *server) socket(w http.ResponseWriter, req *http.Request) {
	// withCORS checks the exact scheme, hostname and port before upgrade.
	if !s.requestOriginAllowed(req) {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	conn, err := websocket.Accept(w, req, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	defer conn.CloseNow()
	conn.SetReadLimit(64 * 1024)
	var auth struct {
		MediaDeltas    bool
		RetryP2P       bool
		P2P            *bool
		Token          string
		SourceClipIDs  []string
		ResumeCutTasks bool
	}
	ctx, cancel := context.WithTimeout(req.Context(), 5*time.Second)
	err = wsjson.Read(ctx, conn, &auth)
	cancel()
	if err != nil {
		return
	}
	r := s.lockRoom(req.PathValue("id"))
	if r == nil {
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
		r.clearLaser(m.ID)
		m.peer.end(socketReplaced)
	}
	p := &peer{mediaDeltas: auth.MediaDeltas, legacy: !m.ingest && auth.P2P == nil, updates: make(chan any, 32), ended: make(chan websocket.StatusCode, 1)}
	m.peer = p
	if !m.ingest {
		m.RetryP2P = auth.RetryP2P
		m.P2P = auth.P2P != nil && *auth.P2P
	}
	if !auth.ResumeCutTasks {
		r.stopCuts(m.ID)
	}
	m.everConnected = true
	m.claimCode, m.claimAttempt = "", ""
	r.resetTransfers(m)
	r.setUploadSources(m, auth.SourceClipIDs)
	s.publishLocked(r, false)
	for _, ing := range r.ingests {
		if ing.peer != nil && ing.claimedBy != "" && (ing.claimedBy == m.ID || ing == m && slices.ContainsFunc(r.members, func(v *member) bool { return v.ID == ing.claimedBy && v.everConnected })) {
			ing.peer.send(map[string]string{"type": "handoff_claimed"})
		}
	}
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.rooms[r.id] == r && r.session(auth.Token) == m && m.peer == p {
			m.peer = nil
			m.P2P = false
			r.clearLaser(m.ID)
			r.resetTransfers(m)
			m.graceUntil = s.now().Add(reconnectGrace)
			s.publishLocked(r, false)
		}
	}()
	readCtx, stopRead := context.WithCancel(req.Context())
	defer stopRead()
	go func() {
		defer stopRead()
		for {
			var command roomCommand
			if err := wsjson.Read(readCtx, conn, &command); err != nil {
				return
			}
			s.command(r, m, p, command)
		}
	}()
	ticker := time.NewTicker(10 * time.Second)
	defer ticker.Stop()
	heartbeat := time.NewTicker(3 * time.Second)
	defer heartbeat.Stop()
	for {
		select {
		case code := <-p.ended:
			conn.Close(code, "connection ended")
			return
		case <-readCtx.Done():
			return
		case state := <-p.updates:
			if batch, ok := state.(*progressUpdate); ok {
				s.mu.Lock()
				if p.pendingProgress == batch {
					p.pendingProgress = nil
				}
				s.mu.Unlock()
			}
			ctx, cancel := context.WithTimeout(readCtx, 5*time.Second)
			err := wsjson.Write(ctx, conn, state)
			cancel()
			if err != nil {
				return
			}
		case <-heartbeat.C:
			if !m.ingest {
				s.sendPlaybackHeartbeat(r, m, p)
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
