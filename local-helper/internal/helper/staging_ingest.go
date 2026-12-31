package helper

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const ingestLease = 90 * time.Second

// An ingest session never consumes a viewer seat. Neither the admission
// credentials nor the claim token are part of an artifact or a delivery receipt.
type roomAddress struct {
	Origin   string `json:"origin"`
	BasePath string `json:"basePath"`
	RoomID   string `json:"roomId"`
}

func (r roomAddress) valid(extra []string) bool {
	return validUploadOrigin(r.Origin, extra) && (r.BasePath == "" || r.BasePath == "/review") && uploadIDPattern.MatchString(r.RoomID)
}

type ingestTarget struct {
	Origin      string `json:"origin"`
	BasePath    string `json:"basePath"`
	RoomID      string `json:"roomId"`
	Name        string `json:"name"`
	Pass        string `json:"pass"`
	MemberToken string `json:"memberToken"`
	Control     string `json:"control,omitempty"`
	member      string
}

func (t ingestTarget) address() roomAddress { return roomAddress{t.Origin, t.BasePath, t.RoomID} }

func (t ingestTarget) valid(extra []string) bool {
	return t.address().valid(extra) && strings.TrimSpace(t.Name) != "" && utf8.RuneCountInString(t.Name) <= 32 &&
		(t.Pass != "" && len(t.Pass) <= 512 && t.MemberToken == "" || t.Pass == "" && uploadIDPattern.MatchString(t.MemberToken))
}

type ingestSession struct {
	roomAddress
	area         *stagingArea
	token        string
	manualTarget ingestTarget
	owner        string
	claim        string
	expire       context.CancelFunc
	mu           sync.Mutex
	active       map[string]context.CancelFunc
	closing      bool
	drained      chan struct{}
}

func (a *stagingArea) joinIngest(ctx context.Context, t ingestTarget) (*ingestSession, error) {
	return a.joinTarget(ctx, t, false)
}

func (a *stagingArea) joinTarget(ctx context.Context, t ingestTarget, manual bool) (*ingestSession, error) {
	if !t.valid(a.server.cfg.ExtraOrigins) {
		return nil, errUploadRejected
	}
	s := &ingestSession{roomAddress: t.address(), area: a, token: t.MemberToken, active: make(map[string]context.CancelFunc), drained: make(chan struct{})}
	var admission struct{ Room, Token, ClaimToken, Pass, Owner string }
	err := s.post(ctx, "/ingest", map[string]any{"name": t.Name, "pass": t.Pass, "assistant": true, "manual": manual}, &admission, http.StatusCreated)
	if err != nil {
		return nil, err
	}
	if t.member != admission.Owner || admission.Room != t.RoomID || !uploadIDPattern.MatchString(admission.Token) || !uploadIDPattern.MatchString(admission.ClaimToken) || admission.Token == admission.ClaimToken {
		return nil, errUploadRejected
	}
	s.token = admission.Token
	s.manualTarget = t
	s.owner = admission.Owner
	s.claim = admission.ClaimToken
	if admission.Pass != "" && (s.owner == "" || t.MemberToken == "") {
		s.manualTarget.Pass = admission.Pass
		s.manualTarget.MemberToken = ""
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if s.owner == "" {
		a.deliveries.rememberClaim(s.roomAddress, admission.ClaimToken)
	}
	return s, nil
}

func (s *ingestSession) start(id string, cancel context.CancelFunc) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closing {
		return false
	}
	s.active[id] = cancel
	return true
}

func (s *ingestSession) finish(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.active, id)
	if s.closing && len(s.active) == 0 {
		close(s.drained)
	}
}

func (s *ingestSession) pulse(ctx context.Context) error {
	return s.post(ctx, "/ingest/pulse", nil, nil, http.StatusNoContent)
}

func (s *ingestSession) leave(ctx context.Context) error {
	// Keep the token live until cancelled uploads have withdrawn their
	// incomplete registrations. No further jobs can start on this binding.
	s.mu.Lock()
	if !s.closing {
		s.closing = true
		for _, cancel := range s.active {
			cancel()
		}
		if len(s.active) == 0 {
			close(s.drained)
		}
	}
	s.mu.Unlock()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-s.drained:
	}
	return s.post(ctx, "/leave", nil, nil, http.StatusNoContent)
}

func (s *ingestSession) post(ctx context.Context, path string, body, out any, statuses ...int) error {
	var input io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return errUploadRejected
		}
		input = bytes.NewReader(data)
	}
	return s.send(ctx, http.MethodPost, path, input, 0, out, statuses...)
}

func (s *ingestSession) send(ctx context.Context, method, path string, input io.Reader, size int64, out any, statuses ...int) error {
	if !s.roomAddress.valid(s.area.server.cfg.ExtraOrigins) {
		return errUploadRejected
	}
	endpoint := s.Origin + s.BasePath + "/api/rooms/" + s.RoomID + path
	req, err := http.NewRequestWithContext(ctx, method, endpoint, input)
	if err != nil {
		return errUploadRejected
	}
	if s.token != "" {
		req.Header.Set("Authorization", "Bearer "+s.token)
	}
	if method == http.MethodPut {
		req.ContentLength = size
		req.Header.Set("Content-Type", "application/octet-stream")
	} else {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := s.area.server.uploads.client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return errUploadOffline
	}
	defer resp.Body.Close()
	for _, status := range statuses {
		if resp.StatusCode == status {
			if out == nil {
				return nil
			}
			b, err := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
			if err != nil {
				return errUploadOffline
			}
			if json.Unmarshal(b, out) != nil {
				return errUploadRejected
			}
			return nil
		}
	}
	switch code := resp.StatusCode; {
	case code == http.StatusNotFound && (path == "/clips" || strings.HasPrefix(path, "/clips/")):
		// A host can delete one clip while its chunks are in flight. Only the
		// room endpoint can tell us whether this invalidates the whole lease.
		if !strings.HasSuffix(path, "/verify") {
			// Release this connection before a second request on the bounded pool.
			resp.Body.Close()
			if err := s.pulse(ctx); err != nil {
				return err
			}
		}
		return errReceiptMissing
	case code == 404 && path == "/viewer-check":
		return errRoomDestroyed
	case code == 401 || code == 403 || code == 404 || code == 410:
		if s.expire != nil {
			s.expire()
		}
		if (code == 404 || code == 410) && (path == "/ingest/pulse" || path == "/ingest") {
			s.area.roomClosed(s.roomAddress)
		}
		return errUploadGone
	case code == 409 || code == 429:
		return errUploadWaiting
	case code == 413 || code == 507:
		return errUploadQuota
	case code >= 500 || code == 408:
		return errUploadOffline
	default:
		return errUploadRejected
	}
}

var errRoomDestroyed = errors.New("房间已结束")
var errReceiptMissing = errors.New("房间片段已删除")

func (s *ingestSession) verifyReceipt(ctx context.Context, d deliveryView) error {
	return s.post(ctx, "/clips/"+d.ClipID+"/verify", map[string]string{"fingerprint": d.Fingerprint}, nil, http.StatusNoContent)
}

type ingestClip struct {
	ID              string
	ChunkSize, Size int64
	Ready           []bool
}

func (s *ingestSession) register(ctx context.Context, e *stageEntry, operation, restoreID string) (ingestClip, error) {
	var clip ingestClip
	var err error
	if restoreID != "" {
		err = s.post(ctx, "/clips/"+restoreID+"/restore", map[string]string{"fingerprint": e.Fingerprint}, &clip, http.StatusOK)
	} else {
		millis := func(seconds float64) int64 { return int64(math.Round(seconds * 1000)) }
		_, zone := time.Now().Zone()
		start, end := millis(e.ActualRange.Start), millis(e.ActualRange.End)
		requested := e.RequestedRange
		request := map[string]any{
			"name": e.Name, "size": e.Size, "duration": e.ActualRange.End - e.ActualRange.Start,
			"width": e.Width, "height": e.Height, "frameRate": e.FrameRate, "preferDirect": false,
			"operationId": operation, "fingerprint": e.Fingerprint,
			"autoCut": map[string]any{"taskId": e.RecordingID, "startMs": start, "endMs": end,
				"requestedStartMs": max(start, millis(requested.Start)), "requestedEndMs": min(end, millis(requested.End)),
				"offsetMinutes": zone / 60},
		}
		if taskInfo := s.area.taskInfo; taskInfo != nil {
			job := taskInfo(e.RecordingID, e.WatchRevision)
			if job.Name != "" {
				request["recordingName"] = filepath.Base(job.Name)
				// One invitation selection can span several short-lived ingests.
				// The room gets a per-recording grouping key, never the control.
				if target := s.manualTarget; target.member == "" && validControl(target.Control) {
					batch := sha256.Sum256([]byte("recording-batch\x00" + s.RoomID + "\x00" + e.RecordingID + "\x00" + target.Control))
					request["recordingBatch"] = hex.EncodeToString(batch[:])
				}
			}
			completed, duration, discovered := job.ModTimeMs, int64(math.Round(job.Duration*1000)), job.CompletedAt
			if completed > 0 && duration > 0 && discovered > 0 {
				request["task"] = map[string]any{"id": e.RecordingID, "completedAt": completed, "durationMs": duration,
					"stage": "done", "percent": 100, "discoveryAgeMs": time.Now().UnixMilli() - discovered}
			}
		}
		err = s.post(ctx, "/clips", request, &clip, http.StatusCreated, http.StatusOK)
	}
	if err == nil && (!uploadIDPattern.MatchString(clip.ID) || restoreID != "" && clip.ID != restoreID ||
		clip.Size != e.Size || clip.ChunkSize != uploadChunkSize || len(clip.Ready) != int((e.Size+uploadChunkSize-1)/uploadChunkSize)) {
		err = errUploadRejected
	}
	return clip, err
}

func (s *ingestSession) put(ctx context.Context, clip string, index int, body io.Reader, length int64) error {
	return s.send(ctx, http.MethodPut, "/clips/"+clip+"/chunks/"+strconv.Itoa(index), body, length, nil, http.StatusNoContent)
}

func (s *ingestSession) withdraw(operationID string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var result struct {
		ID        string
		Completed bool
	}
	for {
		err := s.post(ctx, "/cancel-upload", map[string]string{"operationId": operationID}, &result, http.StatusOK)
		if err == nil && result.Completed && uploadIDPattern.MatchString(result.ID) {
			return result.ID, nil
		}
		if !errors.Is(err, errUploadWaiting) && !errors.Is(err, errUploadOffline) {
			return "", err
		}
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-time.After(300 * time.Millisecond):
		}
	}
}
