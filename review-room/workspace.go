package main

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"time"
)

const (
	handoffTTL        = 5 * time.Minute
	maxIngestsPerRoom = 6
	assistantLease    = 90 * time.Second
)

type hostHandoff struct {
	code      string
	name      string
	ownerID   string
	expiresAt time.Time
}

type workspaceAdmission struct {
	admission
	Handoff    string `json:"handoff,omitempty"`
	HandoffURL string `json:"handoffUrl,omitempty"`
}

type ingestAdmission struct {
	Owner string `json:"owner,omitempty"`
	admission
	ClaimToken string `json:"claimToken,omitempty"`
}

func (r *room) hasLiveHandoff(now time.Time) bool {
	return r.handoff != nil && now.Before(r.handoff.expiresAt)
}

func (r *room) shouldDestroy(now time.Time) bool {
	if len(r.members) != 0 || len(r.ingests) != 0 || r.hasLiveHandoff(now) {
		return false
	}
	for _, c := range r.clips {
		h := c.handoff
		if h == nil || h.expired(now) {
			continue
		}
		if c.assisted() && !(h.state == uploadPaused && c.staleEmptyReservation(now)) {
			return false
		}
		if now.Before(h.receiptUntil) {
			return false
		}
	}
	return true
}

func (r *room) extendHandoff(now time.Time) {
	if r.handoff == nil {
		return
	}
	next := now.Add(handoffTTL)
	if next.After(r.handoff.expiresAt) {
		r.handoff.expiresAt = next
	}
}

func (r *room) admitIngest(name string, now time.Time) *member {
	m := &member{
		publicMember: publicMember{ID: randomID(12), Name: name},
		token:        randomID(32),
		graceUntil:   now.Add(reconnectGrace),
		ingest:       true,
	}
	r.ingests = append(r.ingests, m)
	r.active = now
	return m
}

func (c *clip) ownedBy(m *member) bool {
	if m == nil {
		return false
	}
	return c.Uploader == m.ID || c.activeRestorer == m.ID || (m.ingest && c.ingestOwner == m.ID)
}

func (c *clip) isSourceOwner(m *member) bool {
	if m == nil || c.assisted() {
		return false
	}
	if c.activeRestorer != "" {
		return c.activeRestorer == m.ID
	}
	if m.ingest {
		return c.ingestOwner == m.ID
	}
	return c.Uploader == m.ID && c.ingestOwner == ""
}

func (c *clip) laneOwner() string {
	if c.assisted() {
		return "helper-" + c.Uploader
	}
	if c.activeRestorer != "" {
		return c.activeRestorer
	}
	if c.ingestOwner != "" {
		return c.ingestOwner
	}
	return c.Uploader
}

// Create a room from the local clipping workspace: returns a background ingest
// session (taking zero viewing seats) plus a one-time 5-minute host handoff code.
func (s *server) createWorkspaceRoom(w http.ResponseWriter, req *http.Request) {
	input, ok := decodeAdmission(w, req)
	if !ok {
		return
	}
	key := admissionKey{source: admissionSource(req)}
	s.mu.Lock()
	now := s.now()
	wait := s.admissionLimits.create.retryAfter(key, now)
	if wait == 0 {
		s.admissionLimits.create.record(key, now)
	}
	s.mu.Unlock()
	if wait > 0 {
		rejectLimitedAdmission(w, wait)
		return
	}
	if s.key != "" && !secretEqual(input.Key, s.key) {
		reject(w, http.StatusForbidden, "建房密钥错误")
		return
	}
	roomID := s.newRoomID()
	if err := os.Mkdir(filepath.Join(s.root, roomID), 0700); err != nil {
		reject(w, http.StatusInternalServerError, "无法创建房间临时目录")
		return
	}
	r := &room{
		server: s, id: roomID, pass: randomPass(8), stunURLs: s.stunURLs,
		playback: playbackState{State: playbackPaused, PlaybackRate: 1},
	}
	s.mu.Lock()
	now = s.now()
	s.rooms[r.id] = r
	ing := r.admitIngest(input.Name, now)
	code := randomID(24)
	r.handoff = &hostHandoff{
		code:      code,
		name:      input.Name,
		ownerID:   ing.ID,
		expiresAt: now.Add(handoffTTL),
	}
	res := workspaceAdmission{
		admission:  newAdmission(r, ing),
		Handoff:    code,
		HandoffURL: "/?room=" + r.id + "#handoff=" + code,
	}
	s.mu.Unlock()
	reply(w, http.StatusCreated, res)
}

// Authenticate a workspace ingest session against an existing room without
// occupying any of the 6 viewing seats or appearing in the room roster.
func (s *server) joinWorkspaceIngest(w http.ResponseWriter, req *http.Request) {
	input, ok := decodeAdmission(w, req)
	if !ok {
		return
	}
	pass := strings.TrimSpace(input.Pass)
	source := admissionSource(req)
	r := s.lockRoom(req.PathValue("id"))
	if r == nil {
		reject(w, http.StatusNotFound, "房间已销毁或不存在")
		return
	}
	key := admissionKey{source: source, room: r.id}
	now := s.now()
	var owner string
	var grantOnly bool
	if input.Assistant && req.Header.Get("Authorization") != "" {
		token, bearer := strings.CutPrefix(req.Header.Get("Authorization"), "Bearer ")
		m := r.session(token)
		if m == nil && bearer && token != "" {
			for _, seat := range r.members {
				if seat.viewerGrant != "" && secretEqual(seat.viewerGrant, token) {
					m = seat
					grantOnly = true
					break
				}
			}
		}
		if !bearer || m == nil || m.ingest || m.peer == nil {
			s.mu.Unlock()
			reject(w, http.StatusUnauthorized, "请重新连接复盘房")
			return
		}
		input.Name, owner = m.Name, m.ID
	} else {
		if wait := s.admissionLimits.passcode.retryAfter(key, now); wait > 0 {
			s.mu.Unlock()
			rejectLimitedAdmission(w, wait)
			return
		}
		if !secretEqual(pass, r.pass) {
			s.admissionLimits.passcode.record(key, now)
			s.mu.Unlock()
			reject(w, http.StatusForbidden, "房间口令错误")
			return
		}
	}
	if len(r.ingests) >= maxIngestsPerRoom {
		s.mu.Unlock()
		reject(w, http.StatusConflict, "当前房间工作区投递连接已满")
		return
	}
	ing := r.admitIngest(input.Name, now)
	if input.Assistant {
		ing.manual = input.Manual
		ing.ingestClaim = randomID(32)
		if v := r.identities[owner]; v != nil {
			ing.operations = v.uploads
		}
		ing.claimedBy = owner
		ing.pinned = owner != ""
		ing.graceUntil = now.Add(assistantLease)
	}
	res := ingestAdmission{admission: newAdmission(r, ing), ClaimToken: ing.ingestClaim, Owner: owner}
	if grantOnly {
		res.Pass = ""
	}
	s.mu.Unlock()
	reply(w, http.StatusCreated, res)
}

// Redeem a one-time host handoff code from the URL fragment to enter as host
// without replacing or interrupting the workspace's background ingest socket.
func (s *server) claimHostHandoff(w http.ResponseWriter, req *http.Request) {
	var input struct {
		Code    string `json:"code"`
		Attempt string
	}
	if json.NewDecoder(http.MaxBytesReader(w, req.Body, 4096)).Decode(&input) != nil || strings.TrimSpace(input.Code) == "" {
		reject(w, http.StatusBadRequest, "认领凭证格式错误")
		return
	}
	r := s.lockRoom(req.PathValue("id"))
	if r == nil {
		reject(w, http.StatusNotFound, "房间已销毁或不存在")
		return
	}
	now := s.now()
	if input.Attempt != "" {
		for _, holder := range r.members {
			if !holder.everConnected && now.Before(holder.claimUntil) && secretEqual(input.Attempt, holder.claimAttempt) && secretEqual(input.Code, holder.claimCode) {
				s.rememberSeat(w, req, r, holder)
				res := newAdmission(r, holder)
				s.mu.Unlock()
				reply(w, 201, res)
				return
			}
		}
	}
	if r.handoff == nil || !now.Before(r.handoff.expiresAt) || !secretEqual(r.handoff.code, strings.TrimSpace(input.Code)) {
		s.mu.Unlock()
		reject(w, http.StatusForbidden, "房主认领链接已失效或已使用")
		return
	}
	h := r.handoff
	if len(r.identities) >= maxRoomIdentities {
		s.mu.Unlock()
		reject(w, 429, "本房间的成员记录已满")
		return
	}
	m := r.admit(h.name, now)
	if m == nil {
		s.mu.Unlock()
		reject(w, http.StatusConflict, "房间已满")
		return
	}
	r.handoff = nil
	r.host, r.hostUntil = m.ID, time.Time{}
	if input.Attempt != "" {
		// A lost response may be replayed only for this reserved, never connected
		// seat, and only until the original handoff expires.
		m.claimCode, m.claimAttempt, m.claimUntil = h.code, input.Attempt, h.expiresAt
		m.graceUntil = h.expiresAt
	}
	r.assignIngest(h.ownerID, m.ID)
	s.publishLocked(r, false)
	s.rememberSeat(w, req, r, m)
	res := newAdmission(r, m)
	s.mu.Unlock()
	reply(w, http.StatusCreated, res)
}

// Authenticated assistant sessions share their author’s operations. Keep tombstones so a
// late registration cannot undo a cancellation or an explicit playlist deletion.
func (s *server) replayRegistration(w http.ResponseWriter, r *room, m *member, op, fingerprint string, metadata clipMetadata, cut *cutRange) bool {
	id, ok := m.operations[op]
	if !ok {
		if len(m.operations) < 4096 {
			return false
		}
		s.mu.Unlock()
		reject(w, 409, "请重新建立投递会话")
		return true
	}
	c := r.clip(id)
	sameAuthor := m.pinned && m.claimedBy != "" && c != nil && c.Uploader == m.claimedBy && c.pinnedAuthor
	if c == nil || c.removing || (m.ingest && c.ingestOwner != m.ID && !sameAuthor) || (!m.ingest && c.Uploader != m.ID) {
		s.mu.Unlock()
		reject(w, 404, "原片段已删除")
		return true
	}
	if c.fingerprint != fingerprint || (m.assistantIngest() && (metadata != c.clipMetadata || !reflect.DeepEqual(cut, c.AutoCut))) {
		s.mu.Unlock()
		reject(w, 409, "原片段指纹不匹配")
		return true
	}
	if sameAuthor && c.ingestOwner != m.ID && !c.committed && !c.fullyUploaded() {
		for _, other := range r.ingests {
			if other.ID == c.ingestOwner {
				s.mu.Unlock()
				reject(w, 409, "原投递仍在进行")
				return true
			}
		}
		if c.activeRestorer != "" || c.CloudPurged {
			s.mu.Unlock()
			reject(w, 409, "请等待原投递恢复")
			return true
		}
		c.ingestOwner = m.ID
		c.ingestClaim = m.ingestClaim
		c.HasSource = true
		s.publishLocked(r, false)
	}
	view := r.clipView(c)
	s.mu.Unlock()
	reply(w, http.StatusOK, view)
	return true
}

func (s *server) cancelUpload(w http.ResponseWriter, req *http.Request) {
	var input struct {
		OperationID string
		ManualCut   bool
	}
	if json.NewDecoder(http.MaxBytesReader(w, req.Body, 4096)).Decode(&input) != nil || input.OperationID == "" || len(input.OperationID) > 80 {
		reject(w, 400, "无效操作")
		return
	}
	r, m := s.lockMediaSession(w, req)
	if r == nil {
		return
	}
	if !m.ingest && !input.ManualCut {
		s.mu.Unlock()
		reject(w, 403, "仅可撤回本席位的手动选片")
		return
	}
	if m.operations == nil {
		m.operations = make(map[string]string)
	}
	id, known := m.operations[input.OperationID]
	if !known && len(m.operations) >= 4096 {
		s.mu.Unlock()
		reject(w, 409, "请重新建立投递会话")
		return
	}
	if !known {
		m.operations[input.OperationID] = ""
	}
	c := r.clip(id)
	if c != nil && !m.ingest {
		if c.Uploader != m.ID || c.ingestOwner != "" || c.AutoCut != nil {
			s.mu.Unlock()
			reject(w, 403, "仅可撤回本席位的手动选片")
			return
		}
		if !c.awaitingManualSource || c.HasSource || c.CloudPurged {
			s.mu.Unlock()
			reject(w, 409, "片段已开始传输，请在复盘清单中查看")
			return
		}
	}
	if c != nil && !c.committed && !c.fullyUploaded() {
		s.deleteClipsAndUnlock(r, m, m.peer, roomCommand{Type: "delete_clip", ClipID: id})
		s.mu.Lock()
		c = r.clip(id)
	}
	completed := c != nil && (c.committed || c.fullyUploaded())
	s.mu.Unlock()
	if c != nil && !completed {
		reject(w, 409, "撤销未完成")
		return
	}
	reply(w, 200, map[string]any{"id": id, "completed": completed})
}
