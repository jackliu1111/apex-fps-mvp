package main

import (
	"encoding/json"
	"net/http"
)

func (s *server) pulseIngest(w http.ResponseWriter, req *http.Request) {
	r, m := s.lockMediaSession(w, req)
	if r == nil {
		return
	}
	if !m.assistantIngest() {
		s.mu.Unlock()
		reject(w, http.StatusForbidden, "仅助手可续期投递会话")
		return
	}
	m.graceUntil = s.now().Add(assistantLease)
	s.mu.Unlock()
	w.WriteHeader(http.StatusNoContent)
}

func (r *room) pendingClaim(ingest string) bool {
	for _, m := range r.members {
		if m.pendingIngest == ingest {
			return true
		}
	}
	return false
}

func (r *room) assignIngest(ingest, viewer string) {
	r.claimRecordings(ingest, viewer)
	for _, m := range r.ingests {
		if m.ID == ingest {
			m.claimedBy = viewer
			m.pinned = true
			if v := r.identities[viewer]; v != nil && m.assistantIngest() {
				if m.operations != nil && len(v.uploads) == 0 {
					v.uploads = m.operations
				}
				m.operations = v.uploads
			}
		}
	}
	for _, c := range r.clips {
		if c.ingestOwner == ingest || c.Uploader == ingest {
			c.Uploader = viewer
			c.pinnedAuthor = true
		}
	}
}

// A closed delivery remains claimable exactly as long as one of its clips.
func (r *room) ingestAuthor(token string) (ingest, claimedBy string, pinned bool) {
	for _, m := range r.ingests {
		if secretEqual(m.ingestClaim, token) {
			return m.ID, m.claimedBy, m.pinned
		}
	}
	for _, c := range r.clips {
		if !c.removing && secretEqual(c.ingestClaim, token) {
			return c.ingestOwner, c.Uploader, c.pinnedAuthor
		}
	}
	return "", "", false
}

func (s *server) claimIngest(w http.ResponseWriter, req *http.Request) {
	var input struct{ ClaimToken string }
	if json.NewDecoder(http.MaxBytesReader(w, req.Body, 4096)).Decode(&input) != nil || input.ClaimToken == "" {
		reject(w, http.StatusBadRequest, "缺少投递认领凭证")
		return
	}
	r, m := s.lockMediaSession(w, req)
	if r == nil {
		return
	}
	if m.ingest {
		s.mu.Unlock()
		reject(w, http.StatusForbidden, "仅在线观看成员可认领投递")
		return
	}
	ingest, owner, pinned := r.ingestAuthor(input.ClaimToken)
	if ingest == "" {
		s.mu.Unlock()
		reject(w, http.StatusForbidden, "投递认领凭证无效")
		return
	}
	if owner != m.ID {
		if pinned || r.pendingClaim(ingest) {
			s.mu.Unlock()
			reject(w, http.StatusConflict, "上传已属于其他成员")
			return
		}
		r.assignIngest(ingest, m.ID)
		s.publishLocked(r, false)
	}
	res := map[string]string{"room": r.id, "member": m.ID, "name": m.Name}
	s.mu.Unlock()
	reply(w, http.StatusOK, res)
}
