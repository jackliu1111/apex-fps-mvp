package main

import (
	"embed"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"
)

//go:embed web/*
var assets embed.FS

func (s *server) handler() http.Handler {
	mux := http.NewServeMux()
	s.serveBuild(mux)
	mux.HandleFunc("GET /api/config", func(w http.ResponseWriter, r *http.Request) {
		reply(w, http.StatusOK, map[string]bool{"keyRequired": s.key != ""})
	})
	mux.HandleFunc("POST /api/rooms", s.trackCreationOnActiveSlot(s.createRoom))
	mux.HandleFunc("POST /api/rooms/workspace", s.trackCreationOnActiveSlot(s.createWorkspaceRoom))
	mux.HandleFunc("POST /api/rooms/{id}/join", s.joinRoom)
	mux.HandleFunc("POST /api/rooms/{id}/ingest", s.joinWorkspaceIngest)
	mux.HandleFunc("POST /api/rooms/{id}/ingest/claim", s.claimIngest)
	mux.HandleFunc("POST /api/rooms/{id}/ingest/pulse", s.pulseIngest)
	mux.HandleFunc("POST /api/rooms/{id}/handoff", s.claimHostHandoff)
	mux.HandleFunc("POST /api/rooms/{id}/viewer-grant", s.viewerGrant)
	mux.HandleFunc("POST /api/rooms/{id}/viewer-check", s.viewerCheck)
	mux.HandleFunc("POST /api/rooms/{id}/viewer-status", s.viewerStatus)
	mux.HandleFunc("POST /api/rooms/{id}/remember", s.remember)
	mux.HandleFunc("GET /api/rooms/{id}/recover", s.recoverViewer)
	mux.HandleFunc("POST /api/rooms/{id}/recover", s.recoverViewer)
	mux.HandleFunc("GET /api/rooms/{id}/invitation", s.invitation)
	mux.HandleFunc("POST /api/rooms/{id}/refresh", s.refresh)
	mux.HandleFunc("POST /api/rooms/{id}/leave", s.leave)
	mux.HandleFunc("GET /api/rooms/{id}/socket", s.socket)
	mux.HandleFunc("POST /api/rooms/{id}/cancel-upload", s.cancelUpload)
	mux.HandleFunc("POST /api/rooms/{id}/clips", s.registerClip)
	mux.HandleFunc("POST /api/rooms/{id}/clips/{clip}/source", s.validateUploadSource)
	mux.HandleFunc("POST /api/rooms/{id}/clips/{clip}/verify", s.verifyCachedCopy)
	mux.HandleFunc("POST /api/rooms/{id}/clips/{clip}/restore", s.restoreClipSource)
	mux.HandleFunc("PUT /api/rooms/{id}/clips/{clip}/chunks/{index}", s.uploadChunk)
	mux.HandleFunc("GET /api/rooms/{id}/clips/{clip}/chunks/{index}", s.downloadChunk)
	const handoff = "/api/rooms/{id}/clips/{clip}/handoff"
	mux.HandleFunc("POST "+handoff, s.issueUploadTicket)
	mux.HandleFunc("POST "+handoff+"/claim", s.claimUpload)
	mux.HandleFunc("GET "+handoff, s.uploadStatus)
	mux.HandleFunc("PUT "+handoff+"/chunks/{index}", s.uploadAssistantChunk)
	mux.HandleFunc("POST "+handoff+"/pause", s.pauseUpload)
	mux.HandleFunc("DELETE "+handoff, s.cancelHandoff)
	return s.withCORS(mux)
}

func reply(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func reject(w http.ResponseWriter, status int, message string) {
	reply(w, status, map[string]string{"error": message})
}

type admission struct {
	Epoch  uint64 `json:"epoch"`
	Room   string `json:"room"`
	Invite string `json:"invite"`
	Pass   string `json:"pass"`
	Token  string `json:"token"`
	Member string `json:"member"`
}

func newAdmission(r *room, m *member) admission {
	var epoch uint64
	if v := r.identities[m.ID]; v != nil {
		epoch = v.epoch
	}
	return admission{Epoch: epoch,
		Room:   r.id,
		Invite: "/?room=" + r.id,
		Pass:   r.pass,
		Token:  m.token,
		Member: m.ID,
	}
}

type admissionInput struct {
	Attempt    string
	Manual     bool
	ClaimToken string
	Assistant  bool
	Name       string
	Key        string
	Pass       string
}

func decodeAdmission(w http.ResponseWriter, req *http.Request) (admissionInput, bool) {
	var input admissionInput
	if json.NewDecoder(http.MaxBytesReader(w, req.Body, 4096)).Decode(&input) != nil {
		reject(w, http.StatusBadRequest, "请求格式错误")
		return input, false
	}
	if input.Attempt != "" && (len(input.Attempt) < 16 || len(input.Attempt) > 80) {
		reject(w, 400, "无效的请求标识")
		return input, false
	}
	input.Name = strings.TrimSpace(input.Name)
	if input.Name == "" || utf8.RuneCountInString(input.Name) > 32 {
		reject(w, http.StatusBadRequest, "请输入 1 至 32 个字符的昵称")
		return input, false
	}
	return input, true
}

func (s *server) createRoom(w http.ResponseWriter, req *http.Request) {
	input, ok := decodeAdmission(w, req)
	if !ok {
		return
	}
	if input.Attempt != "" {
		s.createMu.Lock()
		defer s.createMu.Unlock()
	}
	key := admissionKey{source: admissionSource(req)}
	s.mu.Lock()
	now := s.now()
	if s.replayAdmission(w, req, input, now) {
		s.mu.Unlock()
		return
	}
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
	s.rooms[r.id] = r
	m := r.admit(input.Name, s.now())
	r.host = m.ID
	s.recordAdmission(w, req, input, r, m)
	res := newAdmission(r, m)
	s.mu.Unlock()
	reply(w, http.StatusCreated, res)
}

func (s *server) joinRoom(w http.ResponseWriter, req *http.Request) {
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
	if s.replayAdmission(w, req, input, now) {
		s.mu.Unlock()
		return
	}
	// An invitation-bound helper may redeem exactly its own running upload.
	var author *member
	if input.ClaimToken != "" {
		for _, ing := range r.ingests {
			if ing.assistantIngest() && secretEqual(ing.ingestClaim, input.ClaimToken) && ing.claimedBy == "" && ing.Name == input.Name {
				author = ing
				break
			}
		}
		if author == nil || r.pendingClaim(author.ID) {
			s.mu.Unlock()
			reject(w, http.StatusConflict, "上传身份已变化，请重新选择房间")
			return
		}
	}
	if len(r.identities) >= maxRoomIdentities {
		s.mu.Unlock()
		reject(w, 429, "本房间的成员记录已满")
		return
	}
	m := r.admit(input.Name, now)
	if m == nil {
		s.mu.Unlock()
		reject(w, http.StatusConflict, "房间已满")
		return
	}
	if author != nil {
		// Do not assign clips to an admission that may never reach the socket.
		m.pendingIngest = author.ID
	}
	for _, c := range r.clips {
		s.refreshAutoPurgeLocked(r, c, now)
	}
	s.recordAdmission(w, req, input, r, m)
	s.publishLocked(r, false)
	res := newAdmission(r, m)
	s.mu.Unlock()
	reply(w, http.StatusCreated, res)
}

// A browser reload is identifiable by the new document, which can arrive
// before the old socket closes. Only mark an existing disconnect.
func (s *server) refresh(w http.ResponseWriter, req *http.Request) {
	token, bearer := strings.CutPrefix(req.Header.Get("Authorization"), "Bearer ")
	r := s.lockRoom(req.PathValue("id"))
	if r == nil {
		reject(w, http.StatusNotFound, "房间已销毁或不存在")
		return
	}
	m := r.session(token)
	switch {
	case !bearer || m == nil:
		s.mu.Unlock()
		reject(w, http.StatusUnauthorized, "会话已失效")
		return
	case m.ingest || !m.everConnected:
		s.mu.Unlock()
		reject(w, http.StatusForbidden, "仅已进房的观看成员可刷新")
		return
	case m.peer != nil:
		s.mu.Unlock()
		reject(w, http.StatusConflict, "原页面仍在连接")
		return
	}
	if !m.updating {
		disconnectedAt := m.graceUntil.Add(-reconnectGrace)
		if !s.now().Before(disconnectedAt.Add(hostGrace)) {
			s.mu.Unlock()
			reject(w, http.StatusGone, "刷新通知已超时")
			return
		}
		m.updating = true
		if r.host == m.ID {
			r.hostUntil = m.graceUntil
		}
		r.broadcast(r.snapshot())
	}
	s.mu.Unlock()
	w.WriteHeader(http.StatusNoContent)
}

func (s *server) leave(w http.ResponseWriter, req *http.Request) {
	var offline returnRequest
	if req.Header.Get("X-Room-Recover") != "" {
		if !s.recoveryRequest(req) || json.NewDecoder(http.MaxBytesReader(w, req.Body, 4096)).Decode(&offline) != nil || offline.Member == "" {
			reject(w, 403, "无法验证退出请求")
			return
		}
	}
	token, bearer := strings.CutPrefix(req.Header.Get("Authorization"), "Bearer ")
	r := s.lockRoom(req.PathValue("id"))
	if r == nil {
		reject(w, http.StatusNotFound, "房间已销毁或不存在")
		return
	}
	m := r.session(token)
	if offline.Member != "" {
		var v *viewerIdentity
		if bearer && m != nil && !m.ingest && m.ID == offline.Member {
			v = r.identities[m.ID]
		} else {
			v = r.browserIdentity(req, offline.Member)
		}
		if v == nil {
			s.mu.Unlock()
			reject(w, 401, "会话已失效")
			return
		}
		if offline.Epoch == nil || v.epoch != *offline.Epoch {
			s.mu.Unlock()
			reject(w, 410, "已在其他页面恢复")
			return
		}
	} else if !bearer || m == nil {
		s.mu.Unlock()
		reject(w, 401, "会话已失效")
		return
	} else if m.ingest {
		r.remove(m)
	} else if v := r.identities[m.ID]; v != nil && v.versioned {
		s.mu.Unlock()
		reject(w, 410, "请核对当前连接版本")
		return
	} else {
		offline.Member = m.ID
	}
	if offline.Member != "" {
		r.revokeViewer(offline.Member)
		http.SetCookie(w, s.recoveryCookie(req, r.id, offline.Member, ""))
	}
	now := s.now()
	r.active = now
	if r.shouldDestroy(now) {
		s.destroyLocked(r)
		hasMedia := len(r.clips) > 0
		s.mu.Unlock()
		// Membership is already revoked. Slow media unlink must not delay
		// the response past the browser's leave deadline. Keep cleanup in
		// this handler and retain reservations until the final close.
		w.WriteHeader(http.StatusNoContent)
		if hasMedia {
			_ = http.NewResponseController(w).Flush()
		}
		s.cleanupStorage()
		return
	}
	for _, c := range r.clips {
		s.refreshAutoPurgeLocked(r, c, now)
	}
	s.publishLocked(r, false)
	s.mu.Unlock()
	w.WriteHeader(http.StatusNoContent)
}
