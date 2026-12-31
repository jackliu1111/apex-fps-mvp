package main

import (
	"encoding/json"
	"net"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"
)

const maxRoomIdentities = 2 * maxRoomClips

// The room retains identity after detaching or pruning a short-lived seat.
// These records never occupy a seat or keep a room alive.
type viewerIdentity struct {
	name, secret        string
	epoch               uint64
	connected           bool
	versioned           bool
	recoveryAttempt     string
	recoveryEpoch       uint64
	operations, uploads map[string]string
}

// The helper can discard a stale, opaque member reference without being
// told who it belongs to, whether it is online, or how to resume it.
func (s *server) viewerStatus(w http.ResponseWriter, req *http.Request) {
	w.Header().Set("X-Room-Status", "1")
	w.Header().Set("Cache-Control", "no-store")
	var in struct{ Member string }
	if json.NewDecoder(http.MaxBytesReader(w, req.Body, 4096)).Decode(&in) != nil || in.Member == "" {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	r := s.lockRoom(req.PathValue("id"))
	if r == nil {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	exists := r.identities[in.Member] != nil
	s.mu.Unlock()
	if !exists {
		w.WriteHeader(http.StatusGone)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (r *room) seat(id string) *member {
	for _, m := range r.members {
		if m.ID == id {
			return m
		}
	}
	return nil
}

func (r *room) issueIdentity(m *member) {
	if r.identities == nil {
		r.identities = make(map[string]*viewerIdentity)
	}
	v := &viewerIdentity{name: m.Name, secret: randomID(32), operations: make(map[string]string), uploads: make(map[string]string)}
	r.identities[m.ID] = v
	m.operations = v.operations
}

func (s *server) browserHTTPS(req *http.Request) bool {
	hostname, _, err := net.SplitHostPort(req.Host)
	if err != nil {
		hostname = req.Host
	}
	ip := net.ParseIP(strings.Trim(hostname, "[]"))
	return s.requestIsHTTPS(req) ||
		strings.HasPrefix(req.Header.Get("Origin"), "https://") || (!ip.IsLoopback() && hostname != "localhost")
}

func (s *server) recoveryCookie(req *http.Request, roomID, memberID, secret string) *http.Cookie {
	maxAge := 30 * 24 * 60 * 60
	if secret == "" {
		maxAge = -1
	}
	return &http.Cookie{Name: "apex-seat-" + memberID, Value: secret, Path: "/api/rooms/" + roomID + "/", MaxAge: maxAge, HttpOnly: true, Secure: s.browserHTTPS(req), SameSite: http.SameSiteStrictMode}
}

func (s *server) rememberSeat(w http.ResponseWriter, req *http.Request, r *room, m *member) {
	v := r.identities[m.ID]
	http.SetCookie(w, s.recoveryCookie(req, r.id, m.ID, v.secret))
	w.Header().Set("X-Room-Epoch", strconv.FormatUint(v.epoch, 10))
	w.Header().Set("Cache-Control", "no-store")
}

func (s *server) recoveryRequest(req *http.Request) bool {
	if req.Header.Get("X-Room-Recover") != "1" {
		return false
	}
	if site := req.Header.Get("Sec-Fetch-Site"); site != "" && site != "same-origin" {
		return false
	}
	origin := req.Header.Get("Origin")
	if origin == "" {
		return true
	}
	scheme := "http"
	if s.browserHTTPS(req) {
		scheme = "https"
	}
	return strings.EqualFold(origin, scheme+"://"+req.Host)
}

func (s *server) remember(w http.ResponseWriter, req *http.Request) {
	if !s.recoveryRequest(req) {
		reject(w, 403, "请从复盘房页面操作")
		return
	}
	r, m := s.lockMediaSession(w, req)
	if r == nil {
		return
	}
	defer s.mu.Unlock()
	if m.ingest || m.peer == nil {
		reject(w, 403, "需要在线成员")
		return
	}
	s.rememberSeat(w, req, r, m)
	w.WriteHeader(http.StatusNoContent)
}

func (r *room) browserIdentity(req *http.Request, id string) *viewerIdentity {
	v := r.identities[id]
	if v == nil || !v.connected {
		return nil
	}
	cookie, err := req.Cookie("apex-seat-" + id)
	if err != nil || !secretEqual(cookie.Value, v.secret) {
		return nil
	}
	return v
}

type returnRequest struct {
	Member, Attempt string
	Epoch           *uint64
}

type returnCandidate struct {
	Member string `json:"member"`
	Name   string `json:"name"`
	Host   bool   `json:"host"`
	Online bool   `json:"online"`
	Epoch  uint64 `json:"epoch"`
}

func (s *server) recoverViewer(w http.ResponseWriter, req *http.Request) {
	if !s.recoveryRequest(req) {
		reject(w, 403, "请从复盘房页面操作")
		return
	}
	var in returnRequest
	if req.Method == http.MethodPost && (json.NewDecoder(http.MaxBytesReader(w, req.Body, 4096)).Decode(&in) != nil || len(in.Attempt) < 16 || len(in.Attempt) > 80) {
		reject(w, 400, "无效的恢复请求")
		return
	}
	r := s.lockRoom(req.PathValue("id"))
	if r == nil {
		reject(w, 404, "房间已结束")
		return
	}
	defer s.mu.Unlock()
	if req.Method == http.MethodGet {
		candidates := []returnCandidate{}
		for _, cookie := range req.Cookies() {
			id, ok := strings.CutPrefix(cookie.Name, "apex-seat-")
			if !ok {
				continue
			}
			if v := r.identities[id]; v != nil && v.connected && secretEqual(cookie.Value, v.secret) {
				active := r.seat(id)
				candidates = append(candidates, returnCandidate{id, v.name, r.host == id, active != nil && active.peer != nil, v.epoch})
			}
		}
		reply(w, 200, map[string]any{"members": candidates})
		return
	}
	v := r.browserIdentity(req, in.Member)
	if v == nil {
		reject(w, 401, "原身份已失效")
		return
	}
	m := r.seat(in.Member)
	if v.recoveryAttempt == in.Attempt {
		if m == nil || m.peer != nil || v.epoch != v.recoveryEpoch {
			reject(w, 410, "此恢复请求已失效")
			return
		}
		reply(w, 201, newAdmission(r, m))
		return
	}
	if in.Epoch == nil || *in.Epoch != v.epoch {
		reject(w, 410, "已在其他页面恢复")
		return
	}
	now := s.now()
	if m != nil && m.peer != nil {
		m.peer.end(socketReplaced)
		r.detachPeer(m, m.peer, now, false)
	}
	// Retire the old object as well as its token. In-flight media handlers
	// revalidate the original session pointer after unlocking for disk I/O.
	next := &member{publicMember: publicMember{ID: in.Member, Name: v.name},
		everConnected: true, operations: v.operations, token: randomID(32), graceUntil: now.Add(reconnectGrace)}
	if index := slices.Index(r.members, m); index >= 0 {
		next.Color, next.updating, next.admissionKey = m.Color, m.updating, m.admissionKey
		r.members[index] = next
	} else {
		r.members = append(r.members, next)
	}
	v.epoch++
	v.recoveryAttempt = in.Attempt
	v.recoveryEpoch = v.epoch
	r.trimDisconnected()
	s.publishLocked(r, false)
	reply(w, 201, newAdmission(r, next))
}

// A leave revokes all future work. A previously accepted manual clip may
// drain using only its existing session, for at most its remaining lease.
func (r *room) revokeViewer(id string) {
	departed := r.identities[id]
	delete(r.identities, id)
	if m := r.seat(id); m != nil {
		r.remove(m)
	}
	// Pending invitations have not established a viewing identity yet.
	last := departed != nil && departed.connected
	for _, v := range r.identities {
		if v.connected {
			last = false
			break
		}
	}
	if last || len(r.identities) == 0 && len(r.members) == 0 {
		for _, pending := range slices.Clone(r.members) {
			r.remove(pending)
		}
		r.ended = true
		r.handoff = nil
	}
	// Single-clip tickets are issued only for automatic cuts. Revoke them
	// even if the owner's short-lived seat has already been pruned.
	for _, c := range r.clips {
		if c.handoff != nil && (r.ended || c.Uploader == id) {
			c.revokeHandoff()
		}
	}
	for _, ing := range slices.Clone(r.ingests) {
		if !r.ended && ing.claimedBy != id {
			continue
		}
		if ing.manual && slices.ContainsFunc(r.clips, func(c *clip) bool { return c.ingestOwner == ing.ID && !c.committed && !c.fullyUploaded() }) {
			ing.draining = true
			if ing.peer != nil {
				ing.peer.end(sessionEnded)
				ing.peer = nil
			}
		} else {
			r.remove(ing)
		}
	}
}

// Attempts are private random nonces. Only the original pending, never-used
// admission can be replayed, bounded by the same deadline as first connect.
type admissionAttempt struct{ room, nonce string }
type pendingAdmission struct {
	room, id string
	expires  time.Time
	payload  admissionInput
}

func (s *server) forgetAdmissionLocked(m *member) {
	if m != nil && m.admissionKey.nonce != "" {
		delete(s.admissions, m.admissionKey)
		m.admissionKey = admissionAttempt{}
	}
}

func (s *server) pruneAdmissionsLocked(now time.Time) {
	for key, pending := range s.admissions {
		r := s.rooms[pending.room]
		if !now.Before(pending.expires) || r == nil || r.ended || r.seat(pending.id) == nil {
			delete(s.admissions, key)
		}
	}
}

func (s *server) recordAdmission(w http.ResponseWriter, req *http.Request, in admissionInput, r *room, m *member) {
	s.rememberSeat(w, req, r, m)
	if in.Attempt == "" {
		return
	}
	if s.admissions == nil {
		s.admissions = make(map[admissionAttempt]pendingAdmission)
	}
	r.server = s
	key := admissionAttempt{req.PathValue("id"), in.Attempt}
	m.admissionKey = key
	s.admissions[key] = pendingAdmission{r.id, m.ID, m.graceUntil, in}
}

func (s *server) replayAdmission(w http.ResponseWriter, req *http.Request, in admissionInput, now time.Time) bool {
	if in.Attempt == "" {
		return false
	}
	prev, ok := s.admissions[admissionAttempt{req.PathValue("id"), in.Attempt}]
	if !ok {
		if len(s.admissions) >= maxAdmissionWindows {
			s.pruneAdmissionsLocked(now)
			if len(s.admissions) >= maxAdmissionWindows {
				reject(w, 429, "稍后再试")
				return true
			}
		}
		return false
	}
	if r := s.rooms[prev.room]; r != nil && !r.ended && prev.payload == in && now.Before(prev.expires) {
		if m := r.seat(prev.id); m != nil && !m.everConnected {
			s.rememberSeat(w, req, r, m)
			reply(w, 201, newAdmission(r, m))
			return true
		}
	}
	reject(w, 409, "此进房请求已处理，请返回原房间")
	return true
}
