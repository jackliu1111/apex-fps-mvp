package helper

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"strconv"
	"time"
)

const (
	relayTimeout       = 2 * time.Minute
	relayDialTimeout   = 8 * time.Second
	relayHeaderTimeout = 12 * time.Second
)

var (
	errUploadGone     = errors.New("upload expired")
	errUploadRejected = errors.New("upload rejected")
	errUploadSource   = errors.New("output unavailable")
	errUploadWaiting  = errors.New("waiting for permission")
	errUploadOffline  = errors.New("room not reachable")
	errUploadQuota    = errors.New("room storage full")
)

type relayStatus struct {
	State     string `json:"state"`
	ChunkSize int64  `json:"chunkSize"`
	Ready     []bool `json:"ready"`
	CanUpload bool   `json:"canUpload"`
	ExpiresAt int64  `json:"expiresAt"`
}

func uploadHTTPClient() *http.Client {
	d := net.Dialer{Timeout: relayDialTimeout}
	transport := &http.Transport{
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, port, _ := net.SplitHostPort(addr)
			if host == "localhost" {
				addr = net.JoinHostPort("127.0.0.1", port)
			}
			return d.DialContext(ctx, network, addr)
		},
		TLSHandshakeTimeout:    10 * time.Second,
		ResponseHeaderTimeout:  relayHeaderTimeout,
		IdleConnTimeout:        30 * time.Second,
		MaxConnsPerHost:        6,
		MaxResponseHeaderBytes: 32 << 10,
	}
	return &http.Client{
		Transport:     transport,
		Timeout:       relayTimeout,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

func (q *uploadQueue) call(ctx context.Context, rec uploadRecord, method, suffix string, data io.Reader, length int64) (relayStatus, error) {
	var status relayStatus
	endpoint := rec.Origin + rec.BasePath + "/api/rooms/" + rec.Room + "/clips/" + rec.Clip + "/handoff" + suffix
	req, err := http.NewRequestWithContext(ctx, method, endpoint, data)
	if err != nil {
		return status, errUploadRejected
	}
	req.Header.Set("Authorization", "Bearer "+rec.Ticket)
	switch method {
	case http.MethodPost:
		req.Header.Set("Content-Type", "application/json")
	case http.MethodPut:
		req.Header.Set("Content-Type", "application/octet-stream")
		req.ContentLength = length
	}
	resp, err := q.client.Do(req)
	if err != nil {
		return status, errUploadOffline
	}
	defer resp.Body.Close()
	switch code := resp.StatusCode; {
	case code == 401 || code == 403 || code == 404 || code == 410:
		return status, errUploadGone
	case code == 409 || code == 429:
		return status, errUploadWaiting
	case code == http.StatusInsufficientStorage:
		return status, errUploadQuota
	case code >= 500 || code == 408:
		return status, errUploadOffline
	case method == http.MethodPut || method == http.MethodDelete:
		if code != 204 {
			return status, errUploadRejected
		}
		return status, nil
	case code != 200:
		return status, errUploadRejected
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 16<<10))
	if err != nil {
		return status, errUploadOffline
	}
	if json.Unmarshal(raw, &status) != nil || status.ChunkSize != uploadChunkSize || len(status.Ready) != int((rec.Size+uploadChunkSize-1)/uploadChunkSize) || status.ExpiresAt <= 0 {
		return status, errUploadRejected
	}
	if status.ExpiresAt <= time.Now().UnixMilli() {
		return status, errUploadGone
	}
	switch status.State {
	case "pending", "paused", "active":
	case "complete":
		for _, r := range status.Ready {
			if !r {
				return status, errUploadRejected
			}
		}
	default:
		return status, errUploadRejected
	}
	return status, nil
}

func (q *uploadQueue) status(ctx context.Context, rec uploadRecord, hashes []string) (relayStatus, error) {
	status, err := q.call(ctx, rec, http.MethodGet, "", nil, 0)
	if err != nil {
		return status, err
	}
	if status.State == "pending" {
		if rec.State != preparing {
			return status, errUploadRejected
		}
		raw, _ := json.Marshal(map[string]any{
			"fingerprint": rec.Fingerprint, "size": rec.Size, "paused": rec.Paused, "chunkHashes": hashes,
		})
		status, err = q.call(ctx, rec, http.MethodPost, "/claim", bytes.NewReader(raw), 0)
		if err != nil {
			return status, err
		}
		if status.State == "pending" {
			return status, errUploadWaiting
		}
	}
	if status.State != "complete" && rec.Paused != (status.State == "paused") {
		raw, _ := json.Marshal(map[string]bool{"paused": rec.Paused})
		status, err = q.call(ctx, rec, http.MethodPost, "/pause", bytes.NewReader(raw), 0)
		if err != nil {
			return status, err
		}
		if status.State == "pending" || status.State != "complete" && rec.Paused != (status.State == "paused") {
			return status, errUploadWaiting
		}
	}
	return status, nil
}

func (q *uploadQueue) revoke(ctx context.Context, rec uploadRecord) bool {
	_, err := q.call(ctx, rec, http.MethodDelete, "", nil, 0)
	return err == nil || err == errUploadGone || err == errUploadRejected || err == errUploadQuota
}

func (q *uploadQueue) checkFile(ctx context.Context, rec uploadRecord) ([]string, error) {
	f, err := q.openFile(rec)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	digest, hashes, err := q.fileFingerprint(ctx, f, rec.Size)
	if err != nil {
		return nil, err
	}
	if digest != rec.Fingerprint {
		return nil, errUploadSource
	}
	return hashes, nil
}

func (q *uploadQueue) fileFingerprint(ctx context.Context, f io.Reader, size int64) (string, []string, error) {
	select {
	case <-ctx.Done():
		return "", nil, ctx.Err()
	case q.check <- struct{}{}:
	}
	defer func() { <-q.check }()
	combined := sha256.New()
	var hashes []string
	buf := make([]byte, min(uploadChunkSize, size))
	for offset := int64(0); offset < size; offset += uploadChunkSize {
		if ctx.Err() != nil {
			return "", nil, ctx.Err()
		}
		data := buf[:min(uploadChunkSize, size-offset)]
		if _, err := io.ReadFull(f, data); err != nil {
			return "", nil, err
		}
		sum := sha256.Sum256(data)
		hashes = append(hashes, hex.EncodeToString(sum[:]))
		combined.Write(sum[:])
	}
	return hex.EncodeToString(combined.Sum(nil)), hashes, nil
}

func (q *uploadQueue) sendChunk(ctx context.Context, rec uploadRecord, index int, hash string) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case q.send <- struct{}{}:
	}
	defer func() { <-q.send }()
	f, err := q.openFile(rec)
	if err != nil {
		return errUploadSource
	}
	offset := int64(index) * uploadChunkSize
	data := make([]byte, min(uploadChunkSize, rec.Size-offset))
	_, err = f.ReadAt(data, offset)
	f.Close()
	if err != nil {
		return errUploadSource
	}
	sum := sha256.Sum256(data)
	if hex.EncodeToString(sum[:]) != hash {
		return errUploadSource
	}
	body := &uploadReader{ctx: ctx, data: bytes.NewReader(data), rate: rec.BytesPerSec}
	_, err = q.call(ctx, rec, http.MethodPut, "/chunks/"+strconv.Itoa(index), body, int64(len(data)))
	return err
}

type uploadReader struct {
	ctx  context.Context
	data *bytes.Reader
	rate int64
}

func (r *uploadReader) Read(buf []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	if r.rate > 0 && r.data.Len() > 0 {
		n := min(int64(len(buf)), int64(r.data.Len()), 32<<10, max(1, r.rate/20))
		buf = buf[:n]
		select {
		case <-r.ctx.Done():
			return 0, r.ctx.Err()
		case <-time.After(time.Duration(n * int64(time.Second) / r.rate)):
		}
	}
	return r.data.Read(buf)
}
