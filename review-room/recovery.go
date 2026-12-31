package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"slices"
	"time"
)

func validFingerprint(value string) bool {
	if len(value) != 2*sha256.Size {
		return false
	}
	_, err := hex.DecodeString(value)
	return err == nil
}

// A live update may predate another clip's HTTP restore. Only reconnects
// and legacy clients reconcile the entire source list.
func (r *room) setUploadSources(m *member, ids []string, changedID string) bool {
	changed := false
	for _, c := range r.clips {
		if changedID != "" && c.ID != changedID {
			continue
		}
		if !c.CloudPurged && c.isSourceOwner(m) && (!c.Recoverable || c.activeRestorer != "") {
			source := slices.Contains(ids, c.ID)
			if source {
				c.announceUntil = time.Time{}
				c.awaitingManualSource = false
			}
			if c.HasSource != source {
				c.HasSource = source
				if !source {
					c.activeRestorer = ""
				}
				c.announceUntil = time.Time{}
				changed = true
			}
		}
	}
	return changed
}

func (s *server) validateUploadSource(w http.ResponseWriter, req *http.Request) {
	s.checkFingerprint(w, req, true)
}

func (s *server) verifyCachedCopy(w http.ResponseWriter, req *http.Request) {
	s.checkFingerprint(w, req, false)
}

func (s *server) checkFingerprint(w http.ResponseWriter, req *http.Request, requireOwner bool) {
	var input struct{ Fingerprint string }
	if json.NewDecoder(http.MaxBytesReader(w, req.Body, 4096)).Decode(&input) != nil || !validFingerprint(input.Fingerprint) {
		reject(w, http.StatusBadRequest, "原文件校验信息无效")
		return
	}
	r, m := s.lockMediaSession(w, req)
	if r == nil {
		return
	}
	c := r.clip(req.PathValue("clip"))
	missing := c == nil || c.removing
	allowed := !missing && (!requireOwner || c.ownedBy(m) || c.CloudPurged)
	verifiable := allowed && c.fingerprint != ""
	matches := verifiable && secretEqual(c.fingerprint, input.Fingerprint)
	s.mu.Unlock()

	switch {
	case missing:
		reject(w, http.StatusNotFound, "复盘片段已删除")
	case !allowed:
		reject(w, http.StatusForbidden, "仅上传者可以重选原文件")
	case !verifiable:
		reject(w, http.StatusConflict, "片段缺少原文件校验信息，无法确认本机副本")
	case !matches && !requireOwner:
		reject(w, http.StatusUnprocessableEntity, "本机副本与原文件不一致")
	case !matches:
		reject(w, http.StatusConflict, "所选文件与原文件不一致，请重新选择")
	default:
		w.WriteHeader(http.StatusNoContent)
	}
}

func (r *room) canRestore(c *clip, m *member) bool {
	if slices.Contains(c.writing, true) {
		return false
	}
	if c.activeRestorer != "" {
		return c.activeRestorer == m.ID
	}
	return c.CloudPurged || r.interrupted(c)
}

func (s *server) restoreClipSource(w http.ResponseWriter, req *http.Request) {
	var input struct{ Fingerprint string }
	if json.NewDecoder(http.MaxBytesReader(w, req.Body, 4096)).Decode(&input) != nil || !validFingerprint(input.Fingerprint) {
		reject(w, http.StatusBadRequest, "原文件校验信息无效")
		return
	}
	r, m := s.lockMediaSession(w, req)
	if r == nil {
		return
	}
	c := r.clip(req.PathValue("clip"))
	if c == nil || c.removing {
		s.mu.Unlock()
		reject(w, http.StatusNotFound, "复盘片段已删除")
		return
	}
	if c.fingerprint == "" || !secretEqual(c.fingerprint, input.Fingerprint) {
		s.mu.Unlock()
		reject(w, http.StatusConflict, "所选文件与原文件不一致，请重新选择")
		return
	}
	if c.file != nil && c.file.deleting {
		s.mu.Unlock()
		reject(w, 409, "缓存清理中，请稍后重试")
		return
	}
	if !c.CloudPurged && c.file != nil && !c.file.unlinked && c.fullyUploaded() {
		view := r.clipView(c)
		s.mu.Unlock()
		reply(w, http.StatusOK, view)
		return
	}
	if !r.canRestore(c, m) {
		s.mu.Unlock()
		reject(w, 409, "已有上传正在进行，请稍后重试")
		return
	}
	src := admissionSource(req)
	if c.file == nil || c.file.unlinked {
		gen := c.CloudGen
		if !s.ensureStorageForLocked(r, m, c, src, c.Size) || m.draining {
			s.mu.Unlock()
			reject(w, http.StatusConflict, "请等待房间重新连接")
			return
		}
		if c.removing || r.clip(c.ID) != c {
			s.mu.Unlock()
			reject(w, http.StatusNotFound, "复盘片段已删除")
			return
		}
		if c.file != nil || gen != c.CloudGen || !r.canRestore(c, m) {
			s.mu.Unlock()
			reject(w, 409, "缓存状态已变化，请重试")
			return
		}
		if reason := s.storageRefusalLocked(r, src, c.Size, false); reason != "" {
			s.mu.Unlock()
			reject(w, http.StatusInsufficientStorage, reason)
			return
		}
		if err := s.allocateClipFileLocked(c, src); err != nil {
			s.mu.Unlock()
			reject(w, http.StatusInternalServerError, "无法创建临时片段文件")
			return
		}
	}
	c.handoff = nil
	c.CloudPurged = false
	c.PurgeReason = ""
	c.PreferDirect = false
	c.Recoverable = true
	if c.activeRestorer == "" {
		c.activeRestorer = m.ID
		// Only a browser announces sources over WebSocket. Assistant
		// restores can wait behind another upload while their lease is live.
		if m.assistantIngest() {
			c.announceUntil = time.Time{}
		} else {
			c.announceUntil = s.now().Add(reconnectGrace)
		}
	}
	c.HasSource = true
	c.awaitingManualSource = false
	c.purgeAt = time.Time{}
	clear(c.RelayNeeded)
	r.active = s.now()
	s.publishLocked(r, false)
	view := r.clipView(c)
	s.mu.Unlock()
	reply(w, http.StatusOK, view)
}
