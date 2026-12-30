package helper

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strconv"
	"time"
)

func (s *Server) sameRoomFolder() bool {
	root, err := s.scopes.Get(ScopeRoomAutoCut)
	return err == nil && s.cutRootID != "" && recordingDirectoryID(root) == s.cutRootID
}

func (s *Server) requestScope(r *http.Request, scope string) (string, error) {
	if s.offline != nil && (scope == ScopeWatch || scope == ScopeRoomAutoCut) {
		if scope != ScopeRoomAutoCut || !isSavedClipRead(r) && !(r.Method == http.MethodGet && r.URL.Path == "/local-api/room-auto-cut/exists") {
			return "", errScopeReadOnly
		}
		s.cutMu.Lock()
		defer s.cutMu.Unlock()
		if !s.sameRoomFolder() {
			return "", errRoomFolderChanged
		}
	}
	return s.scopes.Get(scope)
}

func isSavedClipRead(r *http.Request) bool {
	if r.Method != http.MethodGet || r.PathValue("token") == "" || r.URL.Query().Has("cutRevision") {
		return false
	}
	rel, err := DecodeRelPathToken(r.PathValue("token"))
	if err != nil || !isRoomVideo(rel) {
		return false
	}
	_, err = ValidateRoomAutoCutOutputPath(rel)
	return err == nil
}

func (s *Server) requestSnapshot(r *http.Request, scope string, broker *watchBroker) (WatchSnapshot, error) {
	if _, err := s.requestScope(r, scope); err != nil {
		return WatchSnapshot{}, err
	}
	return broker.Snapshot(), nil
}

type recordingView struct {
	offlineStatus
	Available bool `json:"available"`
}

func (s *Server) authorizeHeader(r *http.Request, strictOrigin bool) int {
	if len(r.Header.Values("X-Helper-Token")) != 1 || !TokensEqual(r.Header.Get("X-Helper-Token"), s.cfg.Token) {
		return http.StatusUnauthorized
	}
	origin := r.Header.Get("Origin")
	allowed := AllowedOrigin(origin, s.cfg.ExtraOrigins)
	if strictOrigin {
		allowed = validUploadOrigin(origin, s.cfg.ExtraOrigins)
	}
	if len(r.Header.Values("Origin")) != 1 || !allowed {
		return http.StatusForbidden
	}
	return 0
}

func (s *Server) authorizeRecordings(w http.ResponseWriter, r *http.Request) bool {
	if status := s.authorizeHeader(r, false); status != 0 {
		w.WriteHeader(status)
		return false
	}
	if s.offline == nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		return false
	}
	return true
}

func (s *Server) recordingSnapshot() (recordingView, <-chan struct{}) {
	q := s.offline
	q.mu.Lock()
	status, changed := q.statusLocked(), q.changed
	if q.closed {
		changed = nil
	}
	q.mu.Unlock()
	slices.Reverse(status.Jobs)
	return recordingView{offlineStatus: status, Available: offlineBrowser() != ""}, changed
}

func (s *Server) handleRecordings(w http.ResponseWriter, r *http.Request) {
	if !s.authorizeRecordings(w, r) {
		return
	}
	if r.Method == http.MethodPost {
		var input struct {
			Action        string `json:"action"`
			ID            string `json:"id,omitempty"`
			WatchRevision uint64 `json:"watchRevision"`
		}
		if !decodeUpload(w, r, &input) || input.WatchRevision == 0 {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		var err error
		switch input.Action {
		case "pause", "resume":
			err = s.offline.setPaused(input.Action == "pause", input.WatchRevision)
		case "analyze", "retry":
			if input.ID == "" {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			err = s.offline.enqueue(input.ID, input.WatchRevision, input.Action == "retry")
		default:
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if err != nil {
			writeJSON(w, http.StatusConflict, map[string]string{"error": err.Error()})
			return
		}
	}
	view, _ := s.recordingSnapshot()
	writeJSON(w, http.StatusOK, view)
}

func (s *Server) handleRecordingEvents(w http.ResponseWriter, r *http.Request) {
	if !s.authorizeRecordings(w, r) {
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache, no-store")
	w.Header().Set("X-Accel-Buffering", "no")
	keepalive := time.NewTicker(20 * time.Second)
	defer keepalive.Stop()
	rooms := s.viewers.subscribe()
	for {
		view, changed := s.recordingSnapshot()
		if changed == nil {
			return
		}
		data, err := json.Marshal(view)
		if err != nil {
			return
		}
		if _, err := fmt.Fprintf(w, "event: snapshot\ndata: %s\n\n", data); err != nil {
			return
		}
		flusher.Flush()
	wait:
		for {
			select {
			case <-r.Context().Done():
				return
			case <-keepalive.C:
				break wait
			case <-changed:
				break wait
			case <-rooms:
				rooms = s.viewers.subscribe()
				if _, err := io.WriteString(w, "event: room-change\ndata: {}\n\n"); err != nil {
					return
				}
				flusher.Flush()
			}
		}
	}
}

func (s *Server) requestRecording(w http.ResponseWriter, r *http.Request) (offlineInput, bool) {
	if !s.authorizeRecordings(w, r) {
		return offlineInput{}, false
	}
	query, err := url.ParseQuery(r.URL.RawQuery)
	revision, parseErr := strconv.ParseUint(query.Get("watchRevision"), 10, 64)
	if err != nil || parseErr != nil || revision == 0 || len(query["watchRevision"]) != 1 {
		w.WriteHeader(http.StatusBadRequest)
		return offlineInput{}, false
	}
	in, err := s.offline.Recording(r.PathValue("id"), revision)
	if err != nil {
		writeJSON(w, http.StatusConflict, map[string]string{"error": err.Error()})
		return offlineInput{}, false
	}
	return in, true
}

func (s *Server) handleRecordingSource(w http.ResponseWriter, r *http.Request) {
	in, ok := s.requestRecording(w, r)
	if !ok {
		return
	}
	file, err := in.openRecording()
	if err != nil {
		s.offline.unavailable(in)
		writeJSON(w, http.StatusConflict, map[string]string{"error": errRecordingUnavailable.Error()})
		return
	}
	defer file.Close()
	reader := &recordingReader{file: file, in: in}
	http.ServeContent(w, r, in.Name, time.UnixMilli(in.ModTimeMs), reader)
}

type recordingReader struct {
	file       *os.File
	in         offlineInput
	sinceCheck int
}

func (r *recordingReader) Seek(off int64, whence int) (int64, error) { return r.file.Seek(off, whence) }

func (r *recordingReader) Read(buf []byte) (int, error) {
	if !r.in.authorized() {
		return 0, errRecordingUnavailable
	}
	if r.sinceCheck >= 4<<20 {
		if !r.in.Valid() {
			return 0, errRecordingUnavailable
		}
		r.sinceCheck = 0
	}
	n, err := r.file.Read(buf)
	r.sinceCheck += n
	return n, err
}
