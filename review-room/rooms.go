package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"log"
	"os"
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
	ID     string `json:"id"`
	Name   string `json:"name"`
	Color  string `json:"color"`
	Online bool   `json:"online"`
	// Pending marks an admitted seat that has not connected yet. It still
	// counts toward maxMembers, so it is published to keep the seat count honest.
	Pending bool `json:"pending"`
}

type room struct {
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

type destroyedRoom struct {
	dir   string
	peers []*peer
}

type server struct {
	mu            sync.Mutex // Serializes admission, presence changes and publication order.
	rooms         map[string]*room
	root, key     string
	now           func() time.Time
	sweepInterval time.Duration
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
	for _, clip := range r.clips {
		delete(clip.Progress, m.ID)
		delete(clip.deferred, m.ID)
	}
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
	r.refreshTransferFocus()
	if r.host == "" {
		for _, m := range r.members {
			if m.peer != nil {
				r.host = m.ID
				break
			}
		}
	}
	state := snapshot{
		Host: r.host, Members: make([]publicMember, 0, len(r.members)),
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

func (s *server) destroyLocked(r *room) destroyedRoom {
	r.uploadFocus.assign("")
	r.downloadFocus.assign("")
	delete(s.rooms, r.id)
	dead := destroyedRoom{dir: filepath.Join(s.root, r.id)}
	for _, m := range r.members {
		if m.peer != nil {
			dead.peers = append(dead.peers, m.peer)
		}
	}
	return dead
}

func cleanupDestroyed(items ...destroyedRoom) {
	for _, item := range items {
		if item.dir == "" {
			continue
		}
		if err := os.RemoveAll(item.dir); err != nil {
			log.Printf("remove room dir %s: %v", item.dir, err)
		}
		for _, p := range item.peers {
			p.end(roomExpired)
		}
	}
}

// Called under s.mu both by the sweeper and on access.
func (s *server) expireLocked(r *room, now time.Time) *destroyedRoom {
	if !now.Before(r.active.Add(idleTimeout)) {
		dead := s.destroyLocked(r)
		return &dead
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
		dead := s.destroyLocked(r)
		return &dead
	}
	if changed {
		r.publish()
	}
	return nil
}

// lockRoom acquires s.mu and returns the live room with the lock held.
// If the room is missing or expires on this access, it releases the lock,
// cleans up whatever expired, and returns nil.
func (s *server) lockRoom(id string) *room {
	s.mu.Lock()
	r := s.rooms[id]
	if r == nil {
		s.mu.Unlock()
		return nil
	}
	if dead := s.expireLocked(r, s.now()); dead != nil {
		s.mu.Unlock()
		cleanupDestroyed(*dead)
		return nil
	}
	return r
}

func (s *server) sweep() {
	var dead []destroyedRoom
	s.mu.Lock()
	now := s.now()
	for _, r := range s.rooms {
		if d := s.expireLocked(r, now); d != nil {
			dead = append(dead, *d)
		}
	}
	s.mu.Unlock()
	cleanupDestroyed(dead...)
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
