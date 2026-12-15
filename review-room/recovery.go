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

func (r *room) setUploadSources(m *member, ids []string) bool {
	changed := false
	for _, c := range r.clips {
		if !c.CloudPurged && c.isSourceOwner(m) && (!c.Recoverable || c.activeRestorer != "") {
			source := slices.Contains(ids, c.ID)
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
	allowed := c != nil && (c.ownedBy(m) || c.CloudPurged)
	matches := c != nil && secretEqual(c.fingerprint, input.Fingerprint)
	s.mu.Unlock()

	switch {
	case c == nil:
		reject(w, http.StatusNotFound, "复盘片段已删除")
	case !allowed:
		reject(w, http.StatusForbidden, "仅上传者可以重选原文件")
	case !matches:
		reject(w, http.StatusConflict, "所选文件与原文件不一致，请重新选择")
	default:
		w.WriteHeader(http.StatusNoContent)
	}
}

// Allow any authenticated member (or workspace ingest session) holding a file
// with the exact original SHA-256 fingerprint to restore a purged server cache.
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
	if !c.CloudPurged && (!c.Recoverable || c.activeRestorer != "" && c.activeRestorer != m.ID) || slices.Contains(c.writing, true) {
		s.mu.Unlock()
		reject(w, 409, "已有上传正在进行，请稍后重试")
		return
	}
	src := admissionSource(req)
	if c.file == nil || c.file.unlinked {
		gen := c.CloudGen
		if !s.ensureStorageForLocked(r, m, c, src, c.Size) {
			s.mu.Unlock()
			reject(w, http.StatusConflict, "请等待房间重新连接")
			return
		}
		if c.removing || r.clip(c.ID) != c {
			s.mu.Unlock()
			reject(w, http.StatusNotFound, "复盘片段已删除")
			return
		}
		if c.file != nil || gen != c.CloudGen || !c.CloudPurged || c.activeRestorer != "" || slices.Contains(c.writing, true) {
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
	c.CloudPurged = false
	c.PurgeReason = ""
	c.PreferDirect = false
	c.Recoverable = true
	c.activeRestorer = m.ID
	c.HasSource = true
	c.announceUntil = time.Time{}
	c.purgeAt = time.Time{}
	clear(c.RelayNeeded)
	r.active = s.now()
	s.publishLocked(r, false)
	view := r.clipView(c)
	s.mu.Unlock()
	reply(w, http.StatusOK, view)
}
