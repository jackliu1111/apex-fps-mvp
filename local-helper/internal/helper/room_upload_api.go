package helper

import (
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const (
	uploadChunkSize = 4 << 20
	maxUploadSize   = 2_000_000_000
)

var (
	uploadIDPattern          = regexp.MustCompile(`^[A-Za-z0-9_-]{1,80}$`)
	uploadTicketPattern      = regexp.MustCompile(`^up_[A-Za-z0-9_-]{43}$`)
	uploadFingerprintPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)
)

type uploadMeta struct {
	Room        string `json:"room"`
	Clip        string `json:"clip"`
	OperationID string `json:"operationId"`
	Name        string `json:"name"`
	Size        int64  `json:"size"`
}

type uploadRequest struct {
	uploadMeta
	BasePath    string `json:"basePath"`
	Ticket      string `json:"ticket"`
	ExpiresAt   int64  `json:"expiresAt"`
	FileToken   string `json:"fileToken"`
	Fingerprint string `json:"fingerprint"`
	Paused      bool   `json:"paused"`
	BytesPerSec int64  `json:"bytesPerSec"`
}

type uploadView struct {
	uploadMeta
	ExpiresAt int64       `json:"expiresAt"`
	ID        string      `json:"id"`
	Sent      int64       `json:"sent"`
	State     uploadState `json:"state"`
	Error     string      `json:"error,omitempty"`
}

func validUploadOrigin(origin string) bool {
	if !AllowedOrigin(origin, nil) || origin != strings.ToLower(origin) {
		return false
	}
	u, err := url.Parse(origin)
	return err == nil && origin == u.Scheme+"://"+u.Host && !strings.HasSuffix(origin, ":")
}

func (req uploadRequest) valid() bool {
	if !uploadIDPattern.MatchString(req.Room) || !uploadIDPattern.MatchString(req.Clip) || !uploadIDPattern.MatchString(req.OperationID) ||
		!uploadFingerprintPattern.MatchString(req.Fingerprint) || (req.BasePath != "" && req.BasePath != "/review") ||
		req.Size <= 0 || req.Size > maxUploadSize || req.BytesPerSec < 0 || req.ExpiresAt <= 0 || req.ExpiresAt > time.Now().Add(6*time.Hour+5*time.Minute).UnixMilli() {
		return false
	}
	rel, err := DecodeRelPathToken(req.FileToken)
	if err != nil || EncodeRelPathToken(rel) != req.FileToken || filepath.Base(rel) != req.Name || !isRoomVideo(req.Name) {
		return false
	}
	_, err = ValidateRoomAutoCutOutputPath(rel)
	return err == nil
}

func (req uploadRequest) rateFitsDeadline() bool {
	const seconds = int64((relayTimeout - relayDialTimeout - relayHeaderTimeout) / time.Second)
	largest := min(req.Size, int64(uploadChunkSize))
	return req.BytesPerSec == 0 || req.BytesPerSec >= (largest+seconds-1)/seconds
}

func isRoomVideo(name string) bool {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".mp4", ".webm":
		return true
	default:
		return false
	}
}

func decodeUpload(w http.ResponseWriter, r *http.Request, v any) bool {
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10))
	dec.DisallowUnknownFields()
	return dec.Decode(v) == nil && dec.Decode(new(any)) == io.EOF
}

func (s *Server) handleRoomUploads(w http.ResponseWriter, r *http.Request) {
	origin := r.Header.Get("Origin")
	switch {
	case !TokensEqual(r.Header.Get("X-Helper-Token"), s.cfg.Token):
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
		return
	case len(r.Header.Values("Origin")) != 1 || !validUploadOrigin(origin):
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "origin not allowed"})
		return
	case s.uploads == nil:
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "本机上传队列不可用，请留在网页继续上传"})
		return
	case r.Method == http.MethodGet || r.Method == http.MethodHead:
		writeJSON(w, http.StatusOK, map[string]any{"jobs": s.uploads.list(origin)})
		return
	}
	var result uploadView
	var code int
	if id := r.PathValue("id"); id != "" {
		var action struct {
			Action string `json:"action"`
		}
		if !decodeUpload(w, r, &action) {
			code = http.StatusBadRequest
		} else {
			result, code = s.uploads.action(origin, id, action.Action)
		}
	} else {
		var req uploadRequest
		if !decodeUpload(w, r, &req) || !req.valid() || !uploadTicketPattern.MatchString(req.Ticket) {
			code = http.StatusBadRequest
		} else if !req.rateFitsDeadline() {
			code = http.StatusUnprocessableEntity
		} else {
			result, code = s.uploads.enqueue(origin, req)
		}
	}
	if code < 400 {
		writeJSON(w, code, result)
		return
	}
	reason := "交接信息无效，请留在网页继续上传"
	switch code {
	case http.StatusUnprocessableEntity:
		reason = "当前限速无法在房间时限内传完一片，请调高限速后重新交接"
	case http.StatusForbidden:
		reason = uploadFileChanged
	case http.StatusNotFound:
		reason = "未找到上传任务"
	case http.StatusConflict:
		reason = "该片段已有交接任务，请查看上传进度"
	case http.StatusGone:
		reason = uploadExpired
	case http.StatusInsufficientStorage:
		reason = uploadDiskError
	case http.StatusTooManyRequests:
		reason = "本机上传任务已满，请稍后再试"
	}
	writeJSON(w, code, map[string]string{"error": reason})
}
