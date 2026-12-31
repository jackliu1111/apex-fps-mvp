package main

import (
	"context"
	"net/http"
	"slices"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

func (r *room) bindPeer(m *member, p *peer, attempt string, replay bool) bool {
	if !m.ingest && !r.reserveSeat(m) {
		return false
	}
	if m.peer != nil {
		r.clearLaser(m.ID)
		m.peer.end(socketReplaced)
	}
	if r.host == m.ID {
		r.hostUntil = time.Time{}
	}
	if v := r.identities[m.ID]; v != nil {
		v.connected = true
		if !replay {
			v.epoch++
		}
		m.socketAttempt = attempt
		m.viewerGrant = ""
	}
	m.peer = p
	m.updating = false
	m.everConnected = true
	if m.pendingIngest != "" {
		r.assignIngest(m.pendingIngest, m.ID)
		m.pendingIngest = ""
	}
	m.claimCode, m.claimAttempt = "", ""
	r.resetTransfers(m)
	return true
}

func (r *room) detachPeer(m *member, p *peer, now time.Time, updating bool) bool {
	if m.peer != p || r.session(m.token) != m {
		return false
	}
	m.peer = nil
	m.P2P = false
	r.clearLaser(m.ID)
	r.resetTransfers(m)
	m.graceUntil = now.Add(reconnectGrace)
	m.updating = updating && !m.ingest
	if r.host == m.ID {
		r.hostUntil = now.Add(hostGrace)
		if m.updating {
			r.hostUntil = m.graceUntil
		}
	}
	if !m.ingest {
		r.trimDisconnected()
	}
	return true
}

func (r *room) trimDisconnected() {
	var oldest *member
	count := 0
	for _, m := range r.members {
		if m.occupiesSeat() {
			continue
		}
		count++
		if m.ID != r.host && (oldest == nil || m.graceUntil.Before(oldest.graceUntil)) {
			oldest = m
		}
	}
	if count > maxDisconnected {
		r.remove(oldest)
	}
}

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
		Epoch          *uint64
		Attempt        string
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
	if m == nil || m.draining {
		s.mu.Unlock()
		conn.Close(sessionEnded, "session expired")
		return
	}
	// A copied session may have the right token but an obsolete connection.
	// Only an unacknowledged attempt can replay its own transition, and only
	// after the original transport has actually gone away.
	if auth.Epoch == nil || len(auth.Attempt) < 16 || len(auth.Attempt) > 80 {
		auth.Attempt = ""
	}
	replay := false
	v := r.identities[m.ID]
	if v != nil && v.versioned && auth.Epoch == nil {
		s.mu.Unlock()
		conn.Close(socketReplaced, "connection version required")
		return
	}
	if v != nil && auth.Epoch != nil && *auth.Epoch != v.epoch {
		if auth.Attempt == "" || !secretEqual(auth.Attempt, m.socketAttempt) || v.epoch == 0 || *auth.Epoch != v.epoch-1 {
			s.mu.Unlock()
			conn.Close(socketReplaced, "connection superseded")
			return
		}
		if m.peer != nil {
			s.mu.Unlock()
			conn.Close(websocket.StatusTryAgainLater, "connection still active")
			return
		}
		replay = true
	}
	p := &peer{mediaDeltas: auth.MediaDeltas, legacy: !m.ingest && auth.P2P == nil, updates: make(chan any, 32), ended: make(chan websocket.StatusCode, 1)}
	if !r.bindPeer(m, p, auth.Attempt, replay) {
		if m.updating && m.ID == r.host {
			m.updating = false
			r.host, r.hostUntil = "", time.Time{}
			s.publishLocked(r, false)
		}
		s.mu.Unlock()
		conn.Close(roomFull, "room full")
		return
	}
	if v != nil && auth.Epoch != nil {
		v.versioned = true
	}
	if !m.ingest {
		m.RetryP2P = auth.RetryP2P
		m.P2P = auth.P2P != nil && *auth.P2P
	}
	if !auth.ResumeCutTasks {
		r.stopCuts(m.ID)
	}
	r.setUploadSources(m, auth.SourceClipIDs, "")
	s.publishLocked(r, false)
	for _, ing := range r.ingests {
		if ing.peer != nil && ing.claimedBy != "" && (ing.claimedBy == m.ID || ing == m && slices.ContainsFunc(r.members, func(v *member) bool { return v.ID == ing.claimedBy && v.everConnected })) {
			ing.peer.send(map[string]string{"type": "handoff_claimed"})
		}
	}
	s.mu.Unlock()
	readCtx, stopRead := context.WithCancelCause(req.Context())
	defer func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		updating := websocket.CloseStatus(context.Cause(readCtx)) == webUpdate
		if s.rooms[r.id] == r && r.detachPeer(m, p, s.now(), updating) {
			s.publishLocked(r, false)
		}
	}()
	defer stopRead(nil)
	go func() {
		for {
			var command roomCommand
			if err := wsjson.Read(readCtx, conn, &command); err != nil {
				stopRead(err)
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
