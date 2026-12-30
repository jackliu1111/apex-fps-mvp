package main

import (
	"net/http"
	"strings"
)

// A refreshed tab can request the invitation while its viewer seat is live.
// The passphrase never needs to be part of browser storage or an invite URL.
func (s *server) invitation(w http.ResponseWriter, req *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	r, m := s.lockMediaSession(w, req)
	if r == nil {
		return
	}
	if m.ingest {
		s.mu.Unlock()
		reject(w, http.StatusForbidden, "仅观看成员可获取邀请")
		return
	}
	result := struct {
		Invite string `json:"invite"`
		Pass   string `json:"pass"`
	}{"/?room=" + r.id, r.pass}
	s.mu.Unlock()
	reply(w, http.StatusOK, result)
}

// The paired helper can start an ingest for this online viewer. It never
// receives the token that controls the viewer's seat or the host's controls.
func (s *server) viewerGrant(w http.ResponseWriter, req *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	r, m := s.lockMediaSession(w, req)
	if r == nil {
		return
	}
	if m.ingest || m.peer == nil {
		s.mu.Unlock()
		reject(w, http.StatusForbidden, "请先连接复盘房")
		return
	}
	if m.viewerGrant == "" {
		m.viewerGrant = randomID(32)
	}
	state := r.viewerInfo(m)
	state.Grant = m.viewerGrant
	s.mu.Unlock()
	reply(w, http.StatusOK, state)
}

type viewerInfo struct {
	Grant  string `json:"grant,omitempty"`
	Member string `json:"member"`
	Name   string `json:"name"`
	Epoch  uint64 `json:"epoch"`
}

func (r *room) viewerInfo(m *member) viewerInfo {
	return viewerInfo{Member: m.ID, Name: m.Name, Epoch: r.identities[m.ID].epoch}
}

func (s *server) viewerCheck(w http.ResponseWriter, req *http.Request) {
	r := s.lockRoom(req.PathValue("id"))
	if r == nil {
		reject(w, 404, "房间已结束")
		return
	}
	defer s.mu.Unlock()
	if grant, ok := strings.CutPrefix(req.Header.Get("Authorization"), "Bearer "); ok && grant != "" {
		for _, m := range r.members {
			if m.peer != nil && secretEqual(m.viewerGrant, grant) {
				reply(w, 200, r.viewerInfo(m))
				return
			}
		}
	}
	reject(w, 401, "请重新连接复盘房")
}
