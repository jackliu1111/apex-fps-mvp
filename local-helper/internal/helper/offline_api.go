package helper

import (
	"errors"
	"net/http"
	"net/url"
	"path/filepath"
	"strconv"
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

// A watch lasts through SSE disconnect. Other requests release the same
// directory barrier as soon as they have copied the path or file listing.
func (s *Server) useRoomFolder(r *http.Request, watch bool) (func(), error) {
	values, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return nil, errRoomFolderChanged
	}
	revisions, versioned := values["cutRevision"]
	if !watch && !versioned {
		return nil, nil
	}
	if !s.beginRoomWatch() {
		if versioned {
			return nil, errRoomFolderPrivate
		}
		return nil, errOfflineWatching
	}
	// No new folder can be selected while roomWatches is non-zero.
	if versioned {
		revision, err := strconv.ParseUint(revisions[0], 10, 64)
		if len(revisions) != 1 || err != nil || revision != s.cutRevision {
			s.endRoomWatch()
			return nil, errRoomFolderChanged
		}
	}
	return s.endRoomWatch, nil
}

func (s *Server) requestScope(r *http.Request, scope string) (string, error) {
	if scope == ScopeRoomAutoCut {
		release, err := s.useRoomFolder(r, false)
		if err != nil {
			return "", err
		}
		if release != nil {
			defer release()
		}
	}
	return s.scopes.Get(scope)
}

func (s *Server) requestSnapshot(r *http.Request, scope string, broker *watchBroker) (WatchSnapshot, error) {
	if scope == ScopeRoomAutoCut {
		release, err := s.useRoomFolder(r, true)
		if err != nil {
			return WatchSnapshot{}, err
		}
		defer release()
	}
	if _, err := s.scopes.Get(scope); err != nil {
		return WatchSnapshot{}, err
	}
	return broker.Snapshot(), nil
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
