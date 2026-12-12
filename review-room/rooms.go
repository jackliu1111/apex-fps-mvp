package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"path/filepath"
	"slices"
	"sync"
	"time"

	"github.com/coder/websocket"
)

const (
	maxMembers     = 6
	reconnectGrace = 30 * time.Second
	idleTimeout    = time.Hour

	socketReplaced websocket.StatusCode = 4000
	sessionEnded   websocket.StatusCode = 4001
	roomExpired    websocket.StatusCode = 4004

	passAlphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
)

var colors = []string{"#f47e65", "#6ec8dd", "#e8bd58", "#90cf81", "#b59bf2", "#f29ec4"}

type member struct {
	publicMember
	token         string
	everConnected bool      // False while an admitted seat has not opened its first socket.
	graceUntil    time.Time // Admission or reconnect deadline while there is no socket.
	peer          *peer
}

type peer struct {
	legacy  bool // Did not declare support for relay_need in the authentication frame.
	signals signalLimit
	updates chan any
	ended   chan websocket.StatusCode
}

func (p *peer) end(code websocket.StatusCode) {
	select {
	case p.ended <- code:
	default:
	}
}

func (p *peer) send(update any) {
	select {
	case p.updates <- update:
	default:
		// Reconnect with a fresh snapshot if a peer falls too far behind.
		p.end(websocket.StatusTryAgainLater)
	}
}

type snapshot struct {
	StunURLs      []string       `json:"stunUrls"`
	Strokes       []brushStroke  `json:"strokes"`
	UploadFocus   string         `json:"uploadFocus"`
	DownloadFocus string         `json:"downloadFocus"`
	Clips         []publicClip   `json:"clips"`
	ActiveClip    string         `json:"activeClip"`
	Playback      playbackState  `json:"playback"`
	Host          string         `json:"host"`
	Members       []publicMember `json:"members"`
}

type publicMember struct {
	RetryP2P bool   `json:"retryP2P,omitempty"`
	P2P      bool   `json:"p2p"`
	ID       string `json:"id"`
	Name     string `json:"name"`
	Color    string `json:"color"`
	Online   bool   `json:"online"`
	// Pending marks an admitted seat that has not connected yet. It still
	// counts toward maxMembers, so it is published to keep the seat count honest.
	Pending bool `json:"pending"`
}

type room struct {
	stunURLs                   []string
	id, pass, host             string
	members                    []*member // Admission order determines host succession.
	active                     time.Time
	clips                      []*clip
	activeClip                 string
	uploadFocus, downloadFocus transferFocus
	playback                   playbackState
	brushFrame                 uint64
	strokes                    []brushStroke
}

type server struct {
	stunURLs                 []string
	mu                       sync.Mutex // Serializes admission, presence changes and publication order.
	rooms                    map[string]*room
	root, key                string
	now                      func() time.Time
	sweepInterval            time.Duration
	storageLimit             int64
	storageBytes             int64
	retiredStorage           []retiredStorage
	cleanupMu                sync.Mutex
	uploadRoom, downloadRoom *room
}

func secretEqual(a, b string) bool {
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

func randomID(size int) string {
	b := make([]byte, size)
	rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}

func randomPass(length int) string {
	const limit = 256 - (256 % len(passAlphabet))
	out := make([]byte, 0, length)
	buf := make([]byte, length*2)
	for len(out) < length {
		rand.Read(buf)
		for _, v := range buf {
			if int(v) >= limit {
				continue
			}
			out = append(out, passAlphabet[int(v)%len(passAlphabet)])
			if len(out) == length {
				break
			}
		}
	}
	return string(out)
}

func (r *room) admit(name string, now time.Time) *member {
	used := map[string]bool{}
	for _, m := range r.members {
		used[m.Color] = true
	}
	m := &member{
		publicMember: publicMember{ID: randomID(12), Name: name},
		token:        randomID(32),
		graceUntil:   now.Add(reconnectGrace),
	}
	for _, color := range colors {
		if !used[color] {
			m.Color = color
			break
		}
	}
	r.members = append(r.members, m)
	r.active = now
	return m
}

func (r *room) session(token string) *member {
	for _, m := range r.members {
		if secretEqual(m.token, token) {
			return m
		}
	}
	return nil
}

func (r *room) remove(m *member) {
	r.resetTransfers(m)
	if m.peer != nil {
		m.peer.end(sessionEnded)
	}
	if index := slices.Index(r.members, m); index >= 0 {
		r.members = slices.Delete(r.members, index, index+1)
	}
	if r.host == m.ID {
		r.host = ""
	}
}

func (r *room) publish() {
	if r.host == "" {
		for _, m := range r.members {
			if m.peer != nil {
				r.host = m.ID
				break
			}
		}
	}
	state := snapshot{
		StunURLs: append([]string{}, r.stunURLs...),
		Host:     r.host, Members: make([]publicMember, 0, len(r.members)),
		Clips: r.snapshotClips(), ActiveClip: r.activeClip, Playback: r.playback,
		UploadFocus: r.uploadFocus.id, DownloadFocus: r.downloadFocus.id,
		Strokes: r.snapshotStrokes(),
	}
	for _, m := range r.members {
		pm := m.publicMember
		pm.Online = m.peer != nil
		pm.Pending = !m.everConnected
		state.Members = append(state.Members, pm)
	}
	r.broadcast(state)
}

func (r *room) broadcast(update any) {
	for _, m := range r.members {
		if m.peer != nil {
			m.peer.send(update)
		}
	}
}

func (s *server) destroyLocked(r *room) {
	delete(s.rooms, r.id)
	r.uploadFocus.assign("")
	r.downloadFocus.assign("")
	s.publishLocked(nil, false)
	retired := retiredStorage{dir: filepath.Join(s.root, r.id), clips: r.clips}
	for _, m := range r.members {
		if m.peer != nil {
			retired.peers = append(retired.peers, m.peer)
		}
	}
	s.retiredStorage = append(s.retiredStorage, retired)
}

// Called under s.mu both by the sweeper and on access.
func (s *server) expireLocked(r *room, now time.Time) bool {
	if !now.Before(r.active.Add(idleTimeout)) {
		s.destroyLocked(r)
		return true
	}
	changed := false
	for i := len(r.members) - 1; i >= 0; i-- {
		m := r.members[i]
		if m.peer == nil && !now.Before(m.graceUntil) {
			r.remove(m)
			changed = true
		}
	}
	if len(r.members) == 0 {
		s.destroyLocked(r)
		return true
	}
	if changed {
		s.publishLocked(r, false)
	}
	return false
}

// lockRoom acquires s.mu and returns the live room with the lock held.
// If the room is missing or expires on this access, it releases the lock and returns nil.
func (s *server) lockRoom(id string) *room {
	s.mu.Lock()
	r := s.rooms[id]
	if r == nil {
		s.mu.Unlock()
		return nil
	}
	if s.expireLocked(r, s.now()) {
		s.mu.Unlock()
		s.cleanupStorage()
		return nil
	}
	return r
}

func (s *server) sweepLocked() {
	now := s.now()
	for _, r := range s.rooms {
		s.expireLocked(r, now)
	}
}

func (s *server) sweep() {
	s.mu.Lock()
	s.sweepLocked()
	s.mu.Unlock()
	s.cleanupStorage()
}

func (s *server) reap(ctx context.Context) {
	interval := s.sweepInterval
	if interval <= 0 {
		interval = time.Second
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ticker.C:
			s.sweep()
		case <-ctx.Done():
			return
		}
	}
}
