package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"
)

type uploadState string

const (
	uploadPending  uploadState = "pending"
	uploadActive   uploadState = "active"
	uploadPaused   uploadState = "paused"
	uploadComplete uploadState = "complete"
)

type uploadHandoff struct {
	operation, ticket                   string
	generation                          uint64
	state                               uploadState
	claimUntil, expiresAt, receiptUntil time.Time
	hashes                              [][sha256.Size]byte
}

func (h *uploadHandoff) expired(now time.Time) bool {
	return !now.Before(h.expiresAt) || h.state == uploadPending && !now.Before(h.claimUntil)
}

func (c *clip) assisted() bool {
	return c.handoff != nil && (c.handoff.state == uploadActive || c.handoff.state == uploadPaused)
}

func (c *clip) revokeHandoff() bool {
	taken := c.assisted()
	c.handoff = nil
	if taken {
		c.HasSource = false
		c.Recoverable = true
	}
	return taken
}

func (c *clip) finishHandoff(now time.Time) {
	if c.assisted() {
		c.HasSource = false
		c.handoff.receiptUntil = now.Add(handoffTTL)
	}
	c.handoff.state = uploadComplete
	c.handoff.hashes = nil
}

var uploadOperation = regexp.MustCompile(`^[A-Za-z0-9_-]{1,80}$`)

func (s *server) issueUploadTicket(w http.ResponseWriter, req *http.Request) {
	var input struct{ OperationID, Fingerprint string }
	if json.NewDecoder(http.MaxBytesReader(w, req.Body, 4096)).Decode(&input) != nil ||
		!uploadOperation.MatchString(input.OperationID) || !validFingerprint(input.Fingerprint) {
		reject(w, 400, "交接信息格式错误")
		return
	}
	r, m := s.lockMediaSession(w, req)
	if r == nil {
		return
	}
	c := r.clip(req.PathValue("clip"))
	switch {
	case c == nil || c.removing:
		s.mu.Unlock()
		reject(w, 404, "复盘片段已删除")
		return
	case m.ingest || c.Uploader != m.ID || c.ingestOwner != "" || c.AutoCut == nil:
		s.mu.Unlock()
		reject(w, 403, "仅可交接本人分享的自动剪辑成片")
		return
	case !secretEqual(c.fingerprint, input.Fingerprint) || c.CloudPurged || c.committed || c.fullyUploaded() || c.file != nil && c.file.deleting || c.activeRestorer != "":
		s.mu.Unlock()
		reject(w, 409, "请核对原成片和当前上传状态")
		return
	}
	if c.handoff == nil || c.handoff.operation != input.OperationID {
		_, registration := m.operations[input.OperationID]
		if registration || c.assisted() || c.handoffOperations[input.OperationID] || len(c.handoffOperations) >= maxRoomClips {
			s.mu.Unlock()
			reject(w, 409, "该操作已结束或片段已交接")
			return
		}
		if c.handoffOperations == nil {
			c.handoffOperations = make(map[string]bool)
		}
		c.handoffOperations[input.OperationID] = true
		now := s.now()
		c.handoff = &uploadHandoff{
			operation: input.OperationID, ticket: "up_" + randomID(32), generation: c.CloudGen, state: uploadPending,
			claimUntil: now.Add(handoffTTL), expiresAt: now.Add(idleTimeout),
		}
	}
	h := c.handoff
	s.mu.Unlock()
	reply(w, 200, map[string]any{"ticket": h.ticket, "expiresAt": h.expiresAt.UnixMilli()})
}

func (s *server) lockUploadTicket(w http.ResponseWriter, req *http.Request) *clip {
	r := s.lockRoom(req.PathValue("id"))
	if r == nil {
		reject(w, 404, "房间已销毁或不存在")
		return nil
	}
	c := r.clip(req.PathValue("clip"))
	if c == nil || c.removing {
		s.mu.Unlock()
		reject(w, 404, "复盘片段已删除")
		return nil
	}
	token, bearer := strings.CutPrefix(req.Header.Get("Authorization"), "Bearer ")
	h := c.handoff
	if !bearer || h == nil || !secretEqual(h.ticket, token) || h.generation != c.CloudGen {
		s.mu.Unlock()
		reject(w, 401, "上传授权已失效")
		return nil
	}
	return c
}

type assistantStatus struct {
	State     uploadState `json:"state"`
	ChunkSize int64       `json:"chunkSize"`
	Ready     []bool      `json:"ready"`
	CanUpload bool        `json:"canUpload"`
	ExpiresAt int64       `json:"expiresAt"`
}

func (s *server) replyUploadStatusLocked(w http.ResponseWriter, c *clip) {
	h := c.handoff
	lane := c.room.uploadFocus.lane(c.ID)
	status := assistantStatus{
		State: h.state, ChunkSize: c.ChunkSize, Ready: slices.Clone(c.Ready),
		CanUpload: h.state == uploadActive && lane != nil && !lane.draining,
		ExpiresAt: h.expiresAt.UnixMilli(),
	}
	if h.state == uploadComplete && c.CloudPurged {
		for i := range status.Ready {
			status.Ready[i] = true
		}
	}
	s.mu.Unlock()
	reply(w, 200, status)
}

func (s *server) uploadStatus(w http.ResponseWriter, req *http.Request) {
	if c := s.lockUploadTicket(w, req); c != nil {
		s.replyUploadStatusLocked(w, c)
	}
}

type uploadClaim struct {
	Fingerprint string
	Size        int64
	Paused      bool
	ChunkHashes []string
}

func (input *uploadClaim) verifiedHashes() [][sha256.Size]byte {
	if input.Size <= 0 || input.Size > maxClipBytes || int64(len(input.ChunkHashes)) != (input.Size+chunkBytes-1)/chunkBytes {
		return nil
	}
	hashes := make([][sha256.Size]byte, len(input.ChunkHashes))
	combined := sha256.New()
	for i, raw := range input.ChunkHashes {
		if len(raw) != sha256.Size*2 || strings.ToLower(raw) != raw {
			return nil
		}
		if _, err := hex.Decode(hashes[i][:], []byte(raw)); err != nil {
			return nil
		}
		combined.Write(hashes[i][:])
	}
	if !secretEqual(input.Fingerprint, hex.EncodeToString(combined.Sum(nil))) {
		return nil
	}
	return hashes
}

func (s *server) claimUpload(w http.ResponseWriter, req *http.Request) {
	var input uploadClaim
	if json.NewDecoder(http.MaxBytesReader(w, req.Body, 64*1024)).Decode(&input) != nil {
		reject(w, 400, "认领信息格式错误")
		return
	}
	hashes := input.verifiedHashes()
	c := s.lockUploadTicket(w, req)
	if c == nil {
		return
	}
	if hashes == nil || c.Size != input.Size || !secretEqual(input.Fingerprint, c.fingerprint) {
		s.mu.Unlock()
		reject(w, 422, "成片与房间登记信息不符")
		return
	}
	h := c.handoff
	r := c.room
	if h.state == uploadPending && c.file == nil {
		source := admissionSource(req)
		if !s.ensureStorageForLocked(r, nil, c, source, c.Size) || r.clip(c.ID) != c || c.removing || h != c.handoff ||
			h.generation != c.CloudGen || h.expired(s.now()) {
			s.mu.Unlock()
			reject(w, 410, "上传授权已失效")
			return
		}
		if c.file == nil && h.state == uploadPending {
			if reason := s.storageRefusalLocked(r, source, c.Size, false); reason != "" {
				s.mu.Unlock()
				reject(w, 507, reason)
				return
			}
			if err := s.allocateClipFileLocked(c, source); err != nil {
				s.mu.Unlock()
				reject(w, 500, "无法创建临时片段文件")
				return
			}
		}
	}
	if h.state == uploadPending {
		if c.file.deleting {
			s.mu.Unlock()
			reject(w, 409, "缓存清理中，请稍后重试")
			return
		}
		if lane := r.uploadFocus.lane(c.ID); lane != nil {
			lane.replaceWriter()
		}
		h.hashes = hashes
		h.state = uploadActive
		if input.Paused {
			h.state = uploadPaused
		}
		c.PreferDirect = false
		c.HasSource = true
		c.Recoverable = false
		c.announceUntil = time.Time{}
		clear(c.RelayNeeded)
		clear(c.requests)
		clear(c.Routes)
		r.active = s.now()
		s.publishLocked(r, false)
	}
	s.replyUploadStatusLocked(w, c)
}

func (s *server) pauseUpload(w http.ResponseWriter, req *http.Request) {
	var input struct{ Paused *bool }
	if json.NewDecoder(http.MaxBytesReader(w, req.Body, 4096)).Decode(&input) != nil || input.Paused == nil {
		reject(w, 400, "请指定暂停或继续上传")
		return
	}
	c := s.lockUploadTicket(w, req)
	if c == nil {
		return
	}
	h := c.handoff
	if h.state == uploadPending {
		s.mu.Unlock()
		reject(w, 409, "请先认领上传任务")
		return
	}
	if c.assisted() && *input.Paused != (h.state == uploadPaused) {
		h.state = uploadActive
		if *input.Paused {
			h.state = uploadPaused
		}
		s.publishLocked(c.room, false)
	}
	s.replyUploadStatusLocked(w, c)
}

func (s *server) cancelHandoff(w http.ResponseWriter, req *http.Request) {
	r := s.lockRoom(req.PathValue("id"))
	if r == nil {
		reject(w, 404, "房间已销毁或不存在")
		return
	}
	c := r.clip(req.PathValue("clip"))
	if c == nil || c.removing {
		s.mu.Unlock()
		reject(w, 404, "复盘片段已删除")
		return
	}
	token, bearer := strings.CutPrefix(req.Header.Get("Authorization"), "Bearer ")
	if !bearer || c.handoff == nil || !secretEqual(c.handoff.ticket, token) {
		m := r.session(token)
		if !bearer || m == nil {
			s.mu.Unlock()
			reject(w, 401, "上传授权已失效")
			return
		}
		if m.ingest || c.Uploader != m.ID {
			s.mu.Unlock()
			reject(w, 403, "仅可取消本人的交接")
			return
		}
	}
	changed := c.revokeHandoff()
	destroy := r.shouldDestroy(s.now())
	if destroy {
		s.destroyLocked(r)
	} else if changed {
		s.publishLocked(r, false)
	}
	s.mu.Unlock()
	w.WriteHeader(http.StatusNoContent)
	if destroy {
		s.cleanupStorage()
	}
}

func (s *server) uploadAssistantChunk(w http.ResponseWriter, req *http.Request) {
	c := s.lockUploadTicket(w, req)
	if c == nil {
		return
	}
	index, ok := c.chunkIndex(req.PathValue("index"))
	if !ok {
		s.mu.Unlock()
		reject(w, 404, "分片不存在")
		return
	}
	s.acceptChunkLocked(w, req, c, index, chunkSender{ticket: c.handoff})
}
