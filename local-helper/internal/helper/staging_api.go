package helper

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"time"
)

func stageError(w http.ResponseWriter, err error) {
	writeStageError(w, err, false)
}

func writeStageError(w http.ResponseWriter, err error, closed bool) {
	var cleanup *stageCleanupError
	if errors.As(err, &cleanup) {
		err = cleanup.cause
	}
	status, code, msg := mapDeliveryError(err)
	if cleanup != nil {
		switch code {
		case "file_exists":
			msg = "同名成片已存在"
		case "dir_not_writable", "invalid_directory", "scope_read_only", "scope_not_configured":
			msg = "输出目录不可写"
		case "io_error":
			msg = "写入未完成"
		}
		if msg != "" {
			msg += "。"
		}
		status, code, msg = 500, "cleanup_failed", msg+cleanup.Error()
	}
	writeJSON(w, status, apiError{Code: code, Error: msg, WriteClosed: closed})
}

type stageAccess struct {
	area                  *stagingArea
	workerID, recordingID string
	revision              uint64
	valid                 func() bool
}

const stagingPath = "/local-api/staging"

func (s *Server) stagingHandler() http.Handler {
	h := stageAccess{area: s.staging, valid: func() bool { return true }}
	mux := h.routes()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch status := s.authorizeHeader(r, true); {
		case status == http.StatusUnauthorized:
			writeJSON(w, 401, apiError{Code: "unauthorized", Error: "请重新连接助手"})
		case status == http.StatusForbidden:
			writeJSON(w, 403, apiError{Code: "forbidden", Error: "网页无权访问"})
		case s.staging == nil:
			writeJSON(w, 503, apiError{Code: "unavailable", Error: "暂时无法保存选片"})
		default:
			mux.ServeHTTP(w, r)
		}
	})
}

// The outer offline session authenticates the browser on its private listener.
// Its inner API can write only the current recording, never export or deliver.
func (a *stagingArea) workerHandler(recordingID string, revision uint64, valid func() bool) http.Handler {
	id, err := randomWriteID()
	if err != nil || valid == nil || !uploadIDPattern.MatchString(recordingID) {
		return http.NotFoundHandler()
	}
	h := stageAccess{area: a, workerID: id, recordingID: recordingID, revision: revision, valid: valid}
	mux := h.routes()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !valid() {
			stageError(w, errStageUnavailable)
			return
		}
		mux.ServeHTTP(w, r)
	})
}

func (h stageAccess) routes() *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("POST "+stagingPath+"/lookup", h.lookup)
	mux.HandleFunc("POST "+stagingPath+"/writes", h.create)
	mux.HandleFunc("PUT "+stagingPath+"/writes/{id}", h.write)
	mux.HandleFunc("DELETE "+stagingPath+"/writes/{id}", h.write)
	mux.HandleFunc("POST "+stagingPath+"/writes/{id}/commit", h.write)
	mux.HandleFunc("GET "+stagingPath+"/files/{id}", h.file)
	if h.workerID == "" {
		mux.HandleFunc("POST "+stagingPath+"/files/{id}/save", h.file)
		mux.HandleFunc("POST "+stagingPath+"/deliveries", h.delivery)
		mux.HandleFunc("POST "+stagingPath+"/deliveries/{id}", h.delivery)
		mux.HandleFunc("GET "+stagingPath+"/deliveries", h.list)
		mux.HandleFunc("GET "+stagingPath+"/claims", func(w http.ResponseWriter, r *http.Request) {
			writeJSON(w, 200, map[string]any{"claimTokens": []string{}})
		})
		mux.HandleFunc("POST "+stagingPath+"/claims", h.claims)
		mux.HandleFunc("POST "+stagingPath+"/rooms/{id}/closed", h.closed)
	}
	return mux
}

func (h stageAccess) allowed(k stageKey) bool {
	return h.workerID == "" || h.recordingID == k.RecordingID && h.revision == k.WatchRevision
}

func (h stageAccess) owner(r *http.Request) string {
	if h.workerID != "" {
		return h.workerID
	}
	return r.Header.Get("Origin")
}

func (h stageAccess) lookup(w http.ResponseWriter, r *http.Request) {
	var key stageKey
	if !decodeUpload(w, r, &key) {
		stageError(w, errInvalidChunk)
		return
	}
	test := key
	if test.ExportMode == "auto" {
		test.ExportMode = "copy"
	}
	if !test.valid() || !h.allowed(key) {
		stageError(w, errInvalidChunk)
		return
	}
	hit, err := h.area.lookup(key)
	if err != nil {
		stageError(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"artifact": hit})
}

func (h stageAccess) create(w http.ResponseWriter, r *http.Request) {
	var req stageWriteRequest
	if !decodeUpload(w, r, &req) || !h.allowed(req.stageKey) {
		stageError(w, errInvalidChunk)
		return
	}
	if h.workerID != "" && req.Scope != stagePrivate {
		stageError(w, errScopeReadOnly)
		return
	}
	session, err := h.area.begin(req, h.owner(r))
	if err != nil {
		stageError(w, err)
		return
	}
	writeJSON(w, 201, map[string]string{"id": session.id})
}

func (h stageAccess) write(w http.ResponseWriter, r *http.Request) {
	h.area.mu.Lock()
	session := h.area.writes[r.PathValue("id")]
	h.area.mu.Unlock()
	if session == nil || session.owner != h.owner(r) || !h.allowed(session.stageKey) {
		stageError(w, errWriteNotFound)
		return
	}
	switch r.Method {
	case http.MethodDelete:
		if err := session.abort(); err != nil {
			writeStageError(w, err, true)
			return
		}
	case http.MethodPut:
		offset, err := strconv.ParseInt(r.URL.Query().Get("offset"), 10, 64)
		if err != nil {
			stageError(w, errInvalidChunk)
			return
		}
		if err = session.write(offset, r.ContentLength, r.Body); err != nil {
			session.mu.Lock()
			closed := session.done
			session.mu.Unlock()
			writeStageError(w, err, closed)
			return
		}
	case http.MethodPost:
		var media stageMedia
		if !decodeUpload(w, r, &media) {
			stageError(w, errInvalidChunk)
			return
		}
		result, err := session.commit(r.Context(), media, h.valid)
		if err != nil {
			writeStageError(w, err, true)
			return
		}
		writeJSON(w, 200, result)
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (h stageAccess) file(w http.ResponseWriter, r *http.Request) {
	e, err := h.area.acquire(r.PathValue("id"))
	if err != nil {
		stageError(w, err)
		return
	}
	defer h.area.release(e)
	if !h.allowed(e.stageKey) {
		stageError(w, errStageMissing)
		return
	}
	if r.Method == http.MethodPost {
		var req struct {
			Name string `json:"name"`
		}
		if !decodeUpload(w, r, &req) {
			stageError(w, errInvalidName)
			return
		}
		result, err := h.area.save(r.Context(), e, req.Name)
		if err != nil {
			stageError(w, err)
			return
		}
		writeJSON(w, 200, result)
		return
	}
	h.area.serve(w, r, e)
}

func (h stageAccess) delivery(w http.ResponseWriter, r *http.Request) {
	var view deliveryView
	var err error
	if id := r.PathValue("id"); id != "" {
		var req struct {
			Action  string `json:"action"`
			Control string
		}
		if !decodeUpload(w, r, &req) || req.Action != "cancel" && req.Action != "retry" {
			stageError(w, errUploadRejected)
			return
		}
		view, err = h.area.action(r.Context(), id, req.Action, r.Header.Get("Origin"), req.Control)
	} else {
		var req struct {
			deliveryRequest
			ViewerID string `json:"viewerId"`
		}
		if !decodeUpload(w, r, &req) || req.MemberToken != "" && req.Origin != r.Header.Get("Origin") {
			stageError(w, errUploadRejected)
			return
		}
		if req.BindingGeneration != 0 && (req.ViewerID != "" || req.Pass != "" || req.MemberToken != "") ||
			req.BindingGeneration == 0 && !h.area.server.authorizeTarget(r.Context(), r.Header.Get("Origin"), req.ViewerID, &req.ingestTarget) {
			stageError(w, errUploadGone)
			return
		}
		view, err = h.area.manualDelivery(r.Context(), req.deliveryRequest)
	}
	if err != nil {
		stageError(w, err)
		return
	}
	writeJSON(w, http.StatusAccepted, view)
}

func (h stageAccess) list(w http.ResponseWriter, r *http.Request) {
	jobs, saved := h.area.list(r.URL.Query().Get("recordingId"))
	writeJSON(w, 200, map[string]any{"jobs": jobs, "saved": saved})
}

func (h stageAccess) claims(w http.ResponseWriter, r *http.Request) {
	var req struct{ BasePath, RoomID, Member, Control string }
	if !decodeUpload(w, r, &req) {
		stageError(w, errUploadRejected)
		return
	}
	room := roomAddress{r.Header.Get("Origin"), req.BasePath, req.RoomID}
	v, ok := h.area.server.viewerByControl(r.Context(), room.Origin, req.Control)
	if !ok || v.roomAddress != room || v.Member != req.Member {
		stageError(w, errScopeReadOnly)
		return
	}
	writeJSON(w, 200, map[string]any{"claimTokens": h.area.claimsFor(room, req.Member)})
}

func (h stageAccess) closed(w http.ResponseWriter, r *http.Request) {
	var req struct {
		BasePath string `json:"basePath"`
	}
	if !decodeUpload(w, r, &req) {
		stageError(w, errUploadRejected)
		return
	}
	room := roomAddress{r.Header.Get("Origin"), req.BasePath, r.PathValue("id")}
	if !room.valid(h.area.server.cfg.ExtraOrigins) {
		stageError(w, errUploadRejected)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	session := ingestSession{roomAddress: room, area: h.area}
	if err := session.post(ctx, "/viewer-check", struct{}{}, nil, http.StatusOK); !errors.Is(err, errRoomDestroyed) {
		stageError(w, errScopeReadOnly)
		return
	}
	h.area.roomClosed(room)
	writeJSON(w, 200, map[string]bool{"ok": true})
}
