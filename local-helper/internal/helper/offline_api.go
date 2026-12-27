package helper

import (
	"errors"
	"net/http"
	"path/filepath"
)

var (
	errRoomWatching    = errors.New("复盘房正在监听，请先在房间停止监听")
	errOfflineWatching = errors.New("本机剪辑正在运行，请先在桌面助手中停止")
)

func (q *offlineQueue) enabled() bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.state.Enabled || q.diskEnabled
}

func (s *Server) beginRoomWatch() bool {
	s.cutMu.Lock()
	defer s.cutMu.Unlock()
	if s.offline != nil && s.offline.enabled() {
		return false
	}
	s.roomWatches++
	return true
}

func (s *Server) endRoomWatch() {
	s.cutMu.Lock()
	defer s.cutMu.Unlock()
	s.roomWatches--
}

func (s *Server) startOffline(origin string, revision uint64) error {
	s.cutMu.Lock()
	defer s.cutMu.Unlock()
	if s.roomWatches > 0 {
		return errRoomWatching
	}
	if s.cutRevision != revision {
		return errors.New("录像监听目录刚刚变更，请确认目录后再开启")
	}
	return s.offline.Start(origin)
}

type offlineView struct {
	offlineStatus
	Available    bool   `json:"available"`
	RoomWatching bool   `json:"roomWatching"`
	Revision     uint64 `json:"revision"`
}

func (s *Server) handleOfflineCuts(w http.ResponseWriter, r *http.Request) {
	if !TokensEqual(r.Header.Get("X-Helper-Token"), s.cfg.Token) {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	origin := r.Header.Get("Origin")
	if len(r.Header.Values("Origin")) != 1 || !AllowedOrigin(origin, s.cfg.ExtraOrigins) {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	if s.offline == nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	available := offlineBrowser() != ""
	if r.Method == http.MethodPost {
		var input struct {
			Action   string `json:"action"`
			ID       string `json:"id,omitempty"`
			Revision uint64 `json:"revision,omitempty"`
		}
		if !decodeUpload(w, r, &input) {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		var err error
		switch input.Action {
		case "stop":
			err = s.offline.Stop(origin)
		case "retry", "start":
			if !available {
				err = errors.New("需要在电脑上安装 Chrome 或 Edge")
			} else if input.Action == "retry" {
				err = s.offline.Retry(origin, input.ID)
			} else {
				err = s.startOffline(origin, input.Revision)
			}
		default:
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if err != nil {
			writeJSON(w, http.StatusConflict, map[string]string{"error": err.Error()})
			return
		}
	}
	s.cutMu.Lock()
	view := offlineView{offlineStatus: s.offline.Status(origin), Available: available,
		RoomWatching: s.roomWatches > 0, Revision: s.cutRevision}
	if !view.Enabled && !view.Locked {
		view.Folder = ""
		if root, err := s.scopes.Get(ScopeRoomAutoCut); err == nil {
			view.Folder = filepath.Base(root)
		}
	}
	s.cutMu.Unlock()
	writeJSON(w, http.StatusOK, view)
}
