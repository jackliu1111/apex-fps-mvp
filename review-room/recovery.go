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
		if c.Uploader == m.ID {
			source := slices.Contains(ids, c.ID)
			if c.HasSource != source {
				c.HasSource = source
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
	s.mu.Unlock()

	switch {
	case c == nil:
		reject(w, http.StatusNotFound, "复盘片段已删除")
	case c.Uploader != m.ID:
		reject(w, http.StatusForbidden, "仅上传者可以重选原文件")
	case !secretEqual(c.fingerprint, input.Fingerprint):
		reject(w, http.StatusConflict, "所选文件与原文件不一致，请重新选择")
	default:
		w.WriteHeader(http.StatusNoContent)
	}
}
